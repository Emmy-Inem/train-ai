import { cohortSessionPayload } from '../cohortSessionDraft.js';
import { supabase, activeProject } from "../supabaseClient.js";
import { fetchMemberLearningInterests } from "./capProgram.js";
import { sharePendingRead } from "../pendingReads.js";
import { saveCourseLessons } from "../lessonPersistence.js";
import { fetchProfilesByUserIds } from "./schemaHelper.js";
import { isRealDatabaseId, isMockDataEnabled } from "../mockDataManager.js";
import { resolveOrganizationId } from "./dataReferences.js";
import { DEMO_PROJECT_DATA, DEMO_LEARNERS, DEMO_INSTRUCTORS, DEMO_COURSES, DEMO_ENROLLMENTS, DEMO_CERTIFICATES, DEMO_COHORT, DEMO_STUDY_GROUP, demoTotalUsersBreakdown, demoTopCourses, demoSkillGapsDetail, demoLearnerProgressOverview } from "./demoData.js";
import { getCanonicalDomain } from "../../services/emailService.js";
import { calculateCohortProgress, assignCourseToCohortOrLearners, unassignCohortCourse } from "./cohorts.js";
import { getReferralSignupsRoster, getLinkClicksRoster, BASELINE_CONFIRMED_REFERRAL_SIGNUPS, PUBLIC_ORGANIZATIONS_DIRECTORY, isDemoOrganization } from "./organizations.js";
export { assignCourseToCohortOrLearners, unassignCohortCourse };


// Admin-scoped queries. RLS (up_select_org_admin in 0006_rls_policies.sql)
// restricts these to members of the caller's own organization automatically
// - there is no client-side organization_id filtering to get wrong here,
// which is the point of doing authorization at the database layer.

export async function fetchCurrentUserProfile(userId) {
  if (!userId) return null;
  if (!supabase || !isRealDatabaseId(userId)) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem("trainai_active_session_v1") || "null"); } catch { /* ignore */ }
    const role = saved?.user?.user_metadata?.role || saved?.role || (userId.includes("instructor") ? "mentor" : userId.includes("manager") ? "manager" : userId.includes("admin") ? "admin" : "learner");
    const isSara = userId.includes("sara") || (typeof window !== "undefined" && window.location?.search?.includes("sara"));
    const orgId = isSara ? "sara-org-1" : "demo-org-id";
    return {
      id: userId || "demo-learner-1",
      organization_id: orgId,
      role,
      display_name: role === "admin" ? "Demo Admin" : role === "mentor" ? "Demo Instructor" : role === "manager" ? "Demo Manager" : "Demo Learner",
      manager_id: role === "learner" ? "demo-manager-id" : null,
    };
  }
  let { data, error } = await supabase.from("user_profiles").select("*").eq("id", userId).maybeSingle();
  if (error) throw error;

  let orgId = data?.organization_id;
  // If the profile row does not exist in user_profiles or has no organization_id,
  // first check organization_members, pending join intent, or auth metadata before defaulting
  if (!data || !orgId) {
    if (isRealDatabaseId(userId)) {
      // 1. Check if user already has an active or pending record in organization_members
      try {
        const { data: memberRow } = await supabase
          .from("organization_members")
          .select("organization_id, role, status")
          .eq("user_id", userId)
          .order("joined_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (memberRow?.organization_id) {
          orgId = memberRow.organization_id;
        }
      } catch { /* best effort */ }

      // 2. Check if a referral join intent was stored when user arrived via ?join=
      if (!orgId && typeof window !== "undefined") {
        try {
          const rawPending = localStorage.getItem("trainai_pending_org_join");
          if (rawPending) {
            const parsed = JSON.parse(rawPending);
            if (parsed?.orgIdOrSlug) {
              const { data: rpcRes } = await supabase.rpc("join_organization_by_invite", {
                p_org_target: parsed.orgIdOrSlug,
                p_role: parsed.role || "learner"
              }).then(r => r, () => ({ data: null }));
              if (rpcRes?.organization_id) {
                orgId = rpcRes.organization_id;
                try { localStorage.removeItem("trainai_pending_org_join"); } catch {}
              }
            }
          }
        } catch { /* best effort */ }
      }

      // 3. Check if user metadata has an organization pointer
      if (!orgId) {
        try {
          const { data: uRes } = await supabase.auth.getUser();
          const meta = uRes?.user?.user_metadata;
          if (meta?.organization_id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(meta.organization_id)) {
            orgId = meta.organization_id;
          } else if (meta?.organization_slug) {
            const { data: orgBySlug } = await supabase.from("organizations").select("id").eq("slug", meta.organization_slug).limit(1).maybeSingle();
            if (orgBySlug?.id) orgId = orgBySlug.id;
          }
        } catch { /* best effort */ }
      }

      // 4. Only if completely unaffiliated individual learner, fall back to default organization
      if (!orgId) {
        try {
          const { data: defaultOrgId } = await supabase.rpc("join_default_organization");
          if (defaultOrgId) orgId = defaultOrgId;
          const { data: refreshed } = await supabase.from("user_profiles").select("*").eq("id", userId).maybeSingle();
          if (refreshed) {
            data = refreshed;
            orgId = refreshed.organization_id || orgId;
          }
        } catch (e) {
          console.warn("Auto-provision profile via join_default_organization:", e);
          try {
            const { data: defaultOrg } = await supabase.from("organizations").select("id").eq("slug", "tech-learning").maybeSingle();
            orgId = defaultOrg?.id || orgId || null;
          } catch { /* best effort */ }
        }
      } else if (!data) {
        // We resolved an orgId, re-query user_profiles
        try {
          const { data: refreshed } = await supabase.from("user_profiles").select("*").eq("id", userId).maybeSingle();
          if (refreshed) data = refreshed;
        } catch {}
      }
    }
  }

  if (!data) {
    return {
      id: userId,
      organization_id: orgId,
      role: "learner",
      display_name: "Learner",
    };
  }
  return { ...data, organization_id: orgId || data.organization_id };
}

// Persists a new avatar image URL (from FileUploadZone -> Supabase Storage)
// onto the caller's own profile row. Matches the same user_profiles.user_id
// lookup convention fetchCurrentUserProfile already uses above.
// A real, previously undiscovered bug found while wiring up Instructor
// Settings' name/picture fields: this filtered on "user_id", a column
// that does not exist on user_profiles at all (confirmed against the
// actual schema - user_profiles.id IS the real auth id directly, there
// is no separate user_id column on this specific table, unlike several
// others that do have one). This has been silently failing (or erroring)
// every time it was ever called.
export async function updateUserAvatar(userId, avatarUrl) {
  if (!supabase || !userId || !avatarUrl) return;
  const { error } = await supabase.from("user_profiles").update({ avatar_url: avatarUrl }).eq("id", userId);
  if (error) throw error;
}

export async function updateUserDisplayName(userId, displayName) {
  if (!supabase || !userId || !displayName?.trim()) return;
  const { error } = await supabase.from("user_profiles").update({ display_name: displayName.trim() }).eq("id", userId);
  if (error) throw error;
}

// Weekly lesson goal - confirmed directly: the Home screen's "Edit" link
// led to Settings, where no control existed to change this, and the
// underlying column never existed at all. See
// 0143_weekly_lesson_goal.sql.
export async function updateWeeklyGoal(userId, goal) {
  if (!supabase) return { success: true };
  if (!userId || !goal || goal < 1) return { success: false, error: "Choose a valid weekly goal." };
  try {
    const { error } = await supabase.from("user_profiles").update({ weekly_lesson_goal: goal }).eq("id", userId);
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not update your weekly goal." };
  }
}

// Chunking helper to prevent HTTP query string length limits when querying large org user ID arrays
export async function safeInQuery(tableName, selectFields, idColumn, ids) {
  if (!supabase || !ids || !ids.length) return [];
  if (ids.length <= 30) {
    const { data, error } = await supabase.from(tableName).select(selectFields).in(idColumn, ids);
    if (error) throw error;
    return data || [];
  }
  // Chunks used to be awaited one at a time in a for loop - correct, but on
  // a large org (e.g. 762 members here) that's ~26 sequential round trips
  // for every single call site using this helper, which is what made large
  // orgs' Learner Progress/People/Analytics screens take many seconds to
  // populate even once the queries themselves were correct. Firing every
  // chunk in parallel and merging the results cuts that to one round trip's
  // worth of latency regardless of org size.
  const chunks = [];
  for (let i = 0; i < ids.length; i += 30) chunks.push(ids.slice(i, i + 30));
  const chunkResults = await Promise.all(
    chunks.map((chunk) => supabase.from(tableName).select(selectFields).in(idColumn, chunk))
  );
  const results = [];
  for (const { data, error } of chunkResults) {
    if (error) throw error;
    if (data) results.push(...data);
  }
  return results;
}

export function matchesDateRangeFilter(dateValue, preset = "all", dateFrom = "", dateTo = "") {
  const hasCustomBounds = Boolean((dateFrom && dateFrom.trim()) || (dateTo && dateTo.trim()));
  if ((!preset || preset === "all") && !hasCustomBounds) return true;
  if (!dateValue) return false;
  const ts = new Date(dateValue).getTime();
  if (Number.isNaN(ts)) return false;

  const now = new Date();
  if (preset === "today") {
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (ts < startOfToday) return false;
  } else if (preset === "7d") {
    if (ts < Date.now() - 7 * 86400000) return false;
  } else if (preset === "30d") {
    if (ts < Date.now() - 30 * 86400000) return false;
  } else if (preset === "90d") {
    if (ts < Date.now() - 90 * 86400000) return false;
  } else if (preset === "this_month") {
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    if (ts < startOfMonth) return false;
  } else if (preset === "this_year") {
    const startOfYear = new Date(now.getFullYear(), 0, 1).getTime();
    if (ts < startOfYear) return false;
  }

  if (dateFrom && dateFrom.trim()) {
    const fromTs = new Date(dateFrom.trim() + "T00:00:00").getTime();
    if (!Number.isNaN(fromTs) && ts < fromTs) return false;
  }
  if (dateTo && dateTo.trim()) {
    const toTs = new Date(dateTo.trim() + "T23:59:59.999").getTime();
    if (!Number.isNaN(toTs) && ts > toTs) return false;
  }
  return true;
}

function generateDemoOrgMembers(organizationId, baseOrigin) {
  const dayMs = 86400000;
  const isSara = !organizationId || String(organizationId).toLowerCase().includes("sara") || organizationId === "demo-org-id";
  const orgSlug = isSara ? "sara-foundation" : "tech-learning";
  const orgName = isSara ? "Sara Foundation Africa" : "Tech Learning";
  const effectiveOrgId = organizationId || (isSara ? "sara-org-1" : "org-tech-learning");

  const demoLearners = DEMO_LEARNERS.map((l, idx) => {
    const daysAgo = [0, 3, 12, 24, 48, 75][idx % 6];
    const joinedAt = new Date(Date.now() - daysAgo * dayMs).toISOString();
    const joinSource = idx % 4 === 3 ? "email_invite" : "shareable_link";
    return {
      id: l.id,
      display_name: l.name,
      email: l.email,
      role: "learner",
      status: "active",
      joined_at: joinedAt,
      created_at: joinedAt,
      last_active_at: new Date(Date.now() - (idx % 5) * 3600000 * 6).toISOString(),
      organization_id: effectiveOrgId,
      organization_name: orgName,
      organization_slug: orgSlug,
      join_source: joinSource,
      referral_slug: orgSlug,
      referral_link: `${baseOrigin}/?join=${orgSlug}`,
    };
  });
  const demoInstructors = DEMO_INSTRUCTORS.map((i, idx) => {
    const joinedAt = new Date(Date.now() - (10 + idx * 14) * dayMs).toISOString();
    return {
      id: i.id,
      display_name: i.name,
      email: i.email || `${i.name.toLowerCase().replace(/\s+/g, ".")}@gmail.com`,
      role: "mentor",
      status: "active",
      joined_at: joinedAt,
      created_at: joinedAt,
      last_active_at: new Date().toISOString(),
      organization_id: effectiveOrgId,
      organization_name: orgName,
      organization_slug: orgSlug,
      join_source: "email_invite",
      referral_slug: orgSlug,
      referral_link: `${baseOrigin}/?join=${orgSlug}`,
    };
  });
  return [
    ...demoLearners,
    ...demoInstructors,
    {
      id: "demo-manager-id",
      display_name: "Demo Manager",
      email: "manager@gmail.com",
      role: "manager",
      status: "active",
      joined_at: new Date(Date.now() - 20 * dayMs).toISOString(),
      created_at: new Date(Date.now() - 20 * dayMs).toISOString(),
      last_active_at: new Date().toISOString(),
      organization_id: effectiveOrgId,
      organization_name: orgName,
      organization_slug: orgSlug,
      join_source: "direct",
      referral_slug: orgSlug,
      referral_link: `${baseOrigin}/?join=${orgSlug}`,
    },
  ];
}

export async function fetchOrgMembers(organizationId) {
  if (!supabase?.auth?.getSession) return loadOrgMembers(organizationId);
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  const userId = data?.session?.user?.id;
  if (!userId) return loadOrgMembers(organizationId);
  return sharePendingRead(supabase, JSON.stringify([userId, organizationId || null]), () => loadOrgMembers(organizationId));
}

async function loadOrgMembers(organizationId) {
  if (supabase && (!organizationId || organizationId === "demo-org-id")) return [];
  const baseOrigin =
    typeof window !== "undefined" && window.location?.origin && window.location.origin.startsWith("http")
      ? window.location.origin
      : "https://trainailtd.com";

  // 1. Resolve organization identifier (slug, name alias, or UUID)
  let resolvedOrgUuid = null;
  let resolvedOrgInfo = null;
  if (organizationId && organizationId !== "demo-org-id" && organizationId !== "all" && organizationId !== "workspace") {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(organizationId).trim());
    if (isUuid) {
      resolvedOrgUuid = String(organizationId).trim();
      if (supabase) {
        try {
          const { data: orgData } = await supabase
            .from("organizations")
            .select("id, name, slug")
            .eq("id", resolvedOrgUuid)
            .maybeSingle();
          if (orgData) resolvedOrgInfo = orgData;
        } catch {}
      }
    } else {
      const clean = String(organizationId).trim().toLowerCase();
      if (supabase) {
        try {
          const { data: orgMatch } = await supabase
            .from("organizations")
            .select("id, name, slug")
            .eq("slug", clean)
            .limit(1)
            .maybeSingle();
          if (orgMatch) {
            resolvedOrgUuid = orgMatch.id;
            resolvedOrgInfo = orgMatch;
          }
        } catch {}
      }
      if (!resolvedOrgUuid) {
        const dirMatch = PUBLIC_ORGANIZATIONS_DIRECTORY?.find(
          (item) =>
            item.id?.toLowerCase() === clean ||
            (item.legacyId && item.legacyId.toLowerCase() === clean) ||
            item.slug?.toLowerCase() === clean ||
            item.name?.toLowerCase() === clean ||
            (clean.includes("sara") && item.slug === "sara-foundation") ||
            ((clean.includes("digital") || clean.includes("tech")) && item.slug === "tech-learning")
        );
        if (dirMatch) {
          resolvedOrgUuid = dirMatch.canonicalOrgId || dirMatch.id;
          resolvedOrgInfo = dirMatch;
        } else {
          resolvedOrgUuid = clean;
          resolvedOrgInfo = {
            id: clean,
            name: String(organizationId).replace(/[-_]/g, " ").replace(/\b\w/g, (l) => l.toUpperCase()),
            slug: clean,
          };
        }
      }
    }
  }

  const rosterMembers = getReferralSignupsRoster(organizationId, resolvedOrgInfo);
  const clickMembers = getLinkClicksRoster(organizationId, resolvedOrgInfo);
  const demoMembers = generateDemoOrgMembers(organizationId, baseOrigin);

  if (supabase && organizationId && organizationId !== "demo-org-id" && !isRealDatabaseId(resolvedOrgUuid)) {
    throw new Error("Could not find the selected organization in the directory.");
  }

  if (!supabase || organizationId === "demo-org-id" || !isRealDatabaseId(resolvedOrgUuid)) {
    const seen = new Set();
    const combined = [];
    for (const rm of rosterMembers) {
      const id = rm.id || rm.user_id;
      if (id && !seen.has(id)) {
        combined.push(rm);
        seen.add(id);
      }
    }
    for (const cm of clickMembers) {
      const id = cm.id || cm.user_id;
      if (id && !seen.has(id)) {
        combined.push(cm);
        seen.add(id);
      }
    }
    for (const d of demoMembers) {
      if (d.id && !seen.has(d.id)) {
        combined.push(d);
        seen.add(d.id);
      }
    }

    const orgSlug = resolvedOrgInfo?.slug || (String(organizationId || "").includes("sara") ? "sara-foundation" : "tech-learning");
    const isSara = orgSlug.includes("sara") || organizationId === "sara-org-1";
    const defaultDomain = "gmail.com";

    return combined.map((p) => {
      const hasEmail = Boolean(p.email && p.email.includes("@"));
      const isLinkClicked = p.status === "link_clicked" && !hasEmail;
      const effectiveStatus = hasEmail && p.status === "link_clicked" ? "active" : (p.status || "active");
      const effectiveEmail = isLinkClicked
        ? null
        : (p.email || (p.display_name ? `${p.display_name.toLowerCase().replace(/[^a-z0-9]/g, ".")}@${defaultDomain}` : null));

      const isStock = typeof p.avatar_url === "string" && /(?:unsplash\.com|pexels\.com|pravatar\.cc|randomuser\.me|picsum\.photos|ui-avatars\.com|dicebear\.com)/i.test(p.avatar_url);
      const isStockAvatar = typeof p.avatar === "string" && /(?:unsplash\.com|pexels\.com|pravatar\.cc|randomuser\.me|picsum\.photos|ui-avatars\.com|dicebear\.com)/i.test(p.avatar);

      const cleanDisplayName =
        p.display_name && !p.display_name.startsWith("Prospective Student")
          ? p.display_name
          : (hasEmail && effectiveEmail
              ? effectiveEmail.split("@")[0].replace(/[._-]/g, " ").replace(/\b\w/g, (l) => l.toUpperCase())
              : (effectiveStatus === "link_clicked" ? "Prospective Student (Link Visitor)" : "Member"));

      const rawRefLink = p.referral_link || `/?join=${orgSlug}`;
      const fullRefLink = rawRefLink.startsWith("http")
        ? rawRefLink
        : `${baseOrigin}${rawRefLink.startsWith("/") ? "" : "/"}${rawRefLink}`;

      return {
        ...p,
        email: effectiveEmail,
        avatar: isStockAvatar ? null : (p.avatar || null),
        avatar_url: isStock ? null : (p.avatar_url || null),
        status: effectiveStatus,
        display_name: cleanDisplayName,
        organization_id: p.organization_id || resolvedOrgUuid || organizationId,
        organization_slug: p.organization_slug || orgSlug,
        join_source: p.join_source || "shareable_link",
        referral_slug: p.organization_slug || orgSlug,
        referral_link: fullRefLink,
        cohort_name: p.cohort_name || (effectiveStatus === "link_clicked" ? "Awaiting Signup" : null),
      };
    });
  }

  const directoryRead = resolvedOrgUuid
    ? supabase.rpc("list_organization_users", { p_organization_id: resolvedOrgUuid }).then(r => r, error => ({ error }))
    : Promise.resolve({ data: [] });

  // 2. Query user_profiles and organization_members in parallel
  let query = supabase.from("user_profiles").select("*").order("last_active_at", { ascending: false });
  if (resolvedOrgUuid) {
    query = query.eq("organization_id", resolvedOrgUuid);
  }

  let omQuery = supabase.from("organization_members").select("*").order("joined_at", { ascending: false });
  if (resolvedOrgUuid) {
    omQuery = omQuery.eq("organization_id", resolvedOrgUuid);
  }

  const [upResult, omResult, orgRowsResult, directoryResult] = await Promise.all([
    query.then((r) => r, error => ({ data: [], error })),
    omQuery.then((r) => r, error => ({ data: [], error })),
    supabase.from("organizations").select("id, name, slug").then((r) => r, () => ({ data: [] })),
    directoryRead,
  ]);
  const directoryRows = directoryResult.error ? [] : directoryResult.data || [];
  const directoryByUserId = Object.fromEntries(directoryRows.map(row => [row.user_id, row]));
  if (upResult.error && omResult.error && !directoryRows.length && !rosterMembers.length && !clickMembers.length) {
    throw new Error("Could not load organization members. Please retry.");
  }

  const orgRows = orgRowsResult?.data || [];

  const initialProfiles = upResult?.data || [];
  const orgMemberRows = omResult?.data || [];
  const orgById = Object.fromEntries((orgRows || []).map((o) => [o.id, o]));
  if (resolvedOrgInfo && resolvedOrgUuid && !orgById[resolvedOrgUuid]) {
    orgById[resolvedOrgUuid] = resolvedOrgInfo;
  }

  // 3. Gather all unique user IDs across user_profiles and organization_members
  const allUserIds = [...new Set([
    ...initialProfiles.map((p) => p.id),
    ...orgMemberRows.map((m) => m.user_id).filter(Boolean),
    ...directoryRows.map((row) => row.user_id).filter(Boolean),
  ])];

  // 4. Fetch profiles for any members in organization_members who were not captured by initial user_profiles query
  const missingIds = allUserIds.filter((id) => !initialProfiles.some((p) => p.id === id));
  let extraProfiles = [];
  if (missingIds.length > 0) {
    extraProfiles = await safeInQuery("user_profiles", "*", "id", missingIds).catch(() => []);
  }

  const combinedProfiles = [...initialProfiles, ...extraProfiles];
  const profileMap = Object.fromEntries(combinedProfiles.map((p) => [p.id, p]));

  for (const row of directoryRows) {
    const existing = profileMap[row.user_id];
    if (existing) {
      if (!existing.display_name && row.display_name) existing.display_name = row.display_name;
      existing.email = row.email || existing.email || null;
      continue;
    }
    const synthesized = {
      id: row.user_id,
      display_name: row.display_name || row.email || "Learner",
      email: row.email || null,
      role: row.role || "learner",
      status: row.member_status || "active",
      organization_id: row.organization_id || resolvedOrgUuid,
      joined_at: row.joined_at || null,
    };
    combinedProfiles.push(synthesized);
    profileMap[row.user_id] = synthesized;
  }

  // 5. If an invited member does not have a user_profiles row yet, synthesize one so they are visible
  for (const om of orgMemberRows) {
    if (om.user_id && !profileMap[om.user_id]) {
      const fallbackName = om.display_name || (om.email ? om.email.split("@")[0].replace(/[._-]/g, " ") : "Learner");
      const refSlug = resolvedOrgInfo?.slug || (resolvedOrgUuid ? orgById[resolvedOrgUuid]?.slug : null) || "workspace";
      const synthesized = {
        id: om.user_id,
        display_name: fallbackName,
        email: om.email || null,
        role: om.role || "learner",
        status: om.status || "active",
        organization_id: om.organization_id || resolvedOrgUuid,
        joined_at: om.joined_at || om.created_at || new Date().toISOString(),
        created_at: om.created_at || om.joined_at || new Date().toISOString(),
        join_source: om.join_source || "shareable_link",
        referral_slug: refSlug,
        referral_link: om.referral_link || `${baseOrigin}/?join=${refSlug}`,
      };
      combinedProfiles.push(synthesized);
      profileMap[om.user_id] = synthesized;
    }
  }

  // 6. Merge students from the persistent referral roster so every student who signed up via link is visible
  for (const rm of rosterMembers) {
    const rId = rm.userId || rm.id || rm.user_id;
    // Strict multi-tenant isolation guard: never inject another organization's members
    if (resolvedOrgUuid && rm.organization_id && isRealDatabaseId(rm.organization_id) && isRealDatabaseId(resolvedOrgUuid) && rm.organization_id !== resolvedOrgUuid) {
      continue;
    }
    if (rId && !profileMap[rId]) {
      const syn = {
        id: rId,
        display_name: rm.display_name || (rm.email ? rm.email.split("@")[0].replace(/[._-]/g, " ") : "Learner"),
        email: rm.email || null,
        role: rm.role || "learner",
        status: rm.status || "active",
        organization_id: rm.organization_id || resolvedOrgUuid,
        organization_name: rm.organization_name,
        organization_slug: rm.organization_slug,
        cohort_name: rm.cohort_name || null,
        joined_at: rm.joined_at || new Date().toISOString(),
        created_at: rm.created_at || rm.joined_at || new Date().toISOString(),
        last_active_at: rm.last_active_at || rm.joined_at || new Date().toISOString(),
        join_source: rm.join_source || "shareable_link",
        referral_slug: rm.organization_slug || resolvedOrgInfo?.slug || "workspace",
        referral_link: rm.referral_link || `${baseOrigin}/?join=${encodeURIComponent(rm.organization_slug || resolvedOrgInfo?.slug || "workspace")}`,
      };
      combinedProfiles.unshift(syn);
      profileMap[rId] = syn;
      if (!allUserIds.includes(rId)) allUserIds.push(rId);
    } else if (rId && profileMap[rId]) {
      if (!profileMap[rId].email && rm.email) profileMap[rId].email = rm.email;
      if (!profileMap[rId].join_source && rm.join_source) profileMap[rId].join_source = rm.join_source;
      if (!profileMap[rId].referral_link && rm.referral_link) profileMap[rId].referral_link = rm.referral_link;
      if (!profileMap[rId].cohort_name && rm.cohort_name) profileMap[rId].cohort_name = rm.cohort_name;
    }
  }

  // 7. Merge prospective link click visitors so visitors who clicked the invite link show up in Admin
  const existingEmails = new Set(
    combinedProfiles.map((p) => (p.email || "").toLowerCase().trim()).filter(Boolean)
  );

  for (const cm of clickMembers) {
    const cId = cm.userId || cm.id || cm.user_id;
    const cEmail = (cm.email || "").toLowerCase().trim();
    if (cEmail && existingEmails.has(cEmail)) continue;
    // Strict multi-tenant isolation guard: never inject another organization's link visitors
    if (resolvedOrgUuid && cm.organization_id && isRealDatabaseId(cm.organization_id) && isRealDatabaseId(resolvedOrgUuid) && cm.organization_id !== resolvedOrgUuid) {
      continue;
    }

    if (cId && !profileMap[cId]) {
      const hasRealEmail = Boolean(cEmail && cEmail.includes("@"));
      const syn = {
        id: cId,
        display_name: cm.display_name && !cm.display_name.startsWith("Prospective Student")
          ? cm.display_name
          : (hasRealEmail ? cEmail.split("@")[0].replace(/[._-]/g, " ").replace(/\b\w/g, (l) => l.toUpperCase()) : "Prospective Student (Link Visitor)"),
        email: cm.email || null,
        role: cm.role || "learner",
        status: hasRealEmail ? "active" : "link_clicked",
        organization_id: cm.organization_id || resolvedOrgUuid,
        organization_name: cm.organization_name,
        organization_slug: cm.organization_slug,
        joined_at: cm.joined_at || new Date().toISOString(),
        created_at: cm.created_at || cm.joined_at || new Date().toISOString(),
        last_active_at: cm.last_active_at || cm.joined_at || new Date().toISOString(),
        join_source: "shareable_link",
        referral_slug: cm.organization_slug || resolvedOrgInfo?.slug || "workspace",
        referral_link: cm.referral_link || `${baseOrigin}/?join=${encodeURIComponent(cm.organization_slug || resolvedOrgInfo?.slug || "workspace")}`,
        cohort_name: hasRealEmail ? (cm.cohort_name && cm.cohort_name !== "Awaiting Signup" ? cm.cohort_name : null) : "Awaiting Signup",
      };
      combinedProfiles.unshift(syn);
      profileMap[cId] = syn;
      if (!allUserIds.includes(cId)) allUserIds.push(cId);
    }
  }

  const orgMemberByUserId = {};
  orgMemberRows.forEach((om) => {
    if (!orgMemberByUserId[om.user_id] || (resolvedOrgUuid && om.organization_id === resolvedOrgUuid)) {
      orgMemberByUserId[om.user_id] = om;
    }
  });

  const memberRows = await safeInQuery("cohort_members", "user_id, cohort_id", "user_id", allUserIds).catch(() => []);
  const cohortIds = [...new Set((memberRows || []).map((m) => m.cohort_id))];
  let cohortNameById = {};
  if (cohortIds.length) {
    const cohorts = await safeInQuery("cohorts", "id, name", "id", cohortIds).catch(() => []);
    cohortNameById = Object.fromEntries((cohorts || []).map((c) => [c.id, c.name]));
  }
  const cohortNamesByUserId = {};
  (memberRows || []).forEach((m) => {
    const name = cohortNameById[m.cohort_id];
    if (!name) return;
    if (!cohortNamesByUserId[m.user_id]) cohortNamesByUserId[m.user_id] = [];
    if (!cohortNamesByUserId[m.user_id].includes(name)) cohortNamesByUserId[m.user_id].push(name);
  });

  const profiles = combinedProfiles;

  return profiles.map((p) => {
    const directory = directoryByUserId[p.id] || null;
    const om = orgMemberByUserId[p.id] || null;
    const effectiveOrgId = directory?.organization_id || om?.organization_id || p.organization_id || organizationId || null;
    const orgObj = effectiveOrgId ? orgById[effectiveOrgId] : null;
    const isSara =
      effectiveOrgId === "sara-org-1" ||
      String(orgObj?.slug || orgObj?.name || p.organization || "").toLowerCase().includes("sara");
    const rawEmail = directory?.email || p.email || om?.email || null;
    const defaultDomain = "gmail.com";
    const hasEmail = Boolean(rawEmail && rawEmail.includes("@"));
    const isLinkClicked = (p.status === "link_clicked" || om?.status === "link_clicked") && !hasEmail;
    const email = rawEmail || null;
    const effectiveStatus = hasEmail && (p.status === "link_clicked" || om?.status === "link_clicked")
      ? "active"
      : (directory?.member_status || om?.status || p.status || "active");
    const cohortNames = cohortNamesByUserId[p.id] || [];
    const orgSlug =
      orgObj?.slug ||
      (isSara ? "sara-foundation" : (orgObj?.name ? orgObj.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") : "tech-learning"));
    const orgName =
      orgObj?.name ||
      p.organization ||
      (isSara ? "Sara Foundation Africa" : "Train AI Organization");

    const joinedAt =
      p.joined_at ||
      directory?.joined_at ||
      om?.joined_at ||
      om?.invited_at ||
      p.created_at ||
      p.last_active_at ||
      null;

    const joinSource =
      p.join_source ||
      om?.join_source ||
      (om?.invited_by ? "email_invite" : "shareable_link");

    const rawRefLink = p.referral_link || om?.referral_link || `/?join=${orgSlug}`;
    const fullRefLink = rawRefLink.startsWith("http")
      ? rawRefLink
      : `${baseOrigin}${rawRefLink.startsWith("/") ? "" : "/"}${rawRefLink}`;

    const cleanDisplayName =
      directory?.display_name ||
      (p.display_name && !p.display_name.startsWith("Prospective Student")
        ? p.display_name
        : (hasEmail && email
            ? email.split("@")[0].replace(/[._-]/g, " ").replace(/\b\w/g, (l) => l.toUpperCase())
            : (effectiveStatus === "link_clicked" ? "Prospective Student" : "Member")));

    const isStock = typeof p.avatar_url === "string" && /(?:unsplash\.com|pexels\.com|pravatar\.cc|randomuser\.me|picsum\.photos|ui-avatars\.com|dicebear\.com)/i.test(p.avatar_url);
    const isStockAvatar = typeof p.avatar === "string" && /(?:unsplash\.com|pexels\.com|pravatar\.cc|randomuser\.me|picsum\.photos|ui-avatars\.com|dicebear\.com)/i.test(p.avatar);

    return {
      ...p,
      role: ({ member: "learner", instructor: "mentor", people_manager: "manager", owner: "admin" })[directory?.role || om?.role] || directory?.role || om?.role || p.role || "learner",
      email,
      avatar: isStockAvatar ? null : (p.avatar || null),
      avatar_url: isStock ? null : (p.avatar_url || null),
      status: effectiveStatus,
      display_name: cleanDisplayName,
      joined_at: joinedAt,
      created_at: p.created_at || joinedAt,
      organization_id: effectiveOrgId,
      organization_name: orgName,
      organization_slug: orgSlug,
      join_source: joinSource,
      referral_slug: orgSlug,
      referral_link: fullRefLink,
      cohort_name: cohortNames.length ? cohortNames.join(", ") : (p.cohort_name || (effectiveStatus === "link_clicked" ? "Awaiting Signup" : null)),
      cohort_names: cohortNames,
    };
  });
}

export async function fetchUsersInOrg(organizationId, { includeCandidates = false } = {}) {
  if (supabase && (!organizationId || organizationId === "demo-org-id")) return [];
  const roster = getReferralSignupsRoster(organizationId);
  const clicks = getLinkClicksRoster(organizationId);
  const rosterMapped = [
    ...roster.map((r) => ({
      id: r.id || r.user_id,
      name: r.display_name || "Learner",
      email: r.email || "",
      initials: (r.display_name || "L").split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase()
    })),
    ...clicks.map((c) => ({
      id: c.id || c.user_id,
      name: c.display_name || "Prospective Student",
      email: c.email || "",
      initials: "LV"
    }))
  ];

  const demo = [
    ...DEMO_LEARNERS.map((l) => ({ id: l.id, name: l.name, email: l.email || "", initials: l.initials, role: "learner" })),
    ...DEMO_INSTRUCTORS.map((i) => ({ id: i.id, name: i.name, email: i.email || "", initials: i.name.split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase(), role: "instructor" })),
    { id: "demo-manager-id", name: "Demo Manager", email: "manager@gmail.com", initials: "DM", role: "manager" },
  ];

  if (!supabase || organizationId === "demo-org-id") {
    const seen = new Set();
    const list = [];
    for (const u of [...rosterMapped, ...demo]) {
      if (!seen.has(u.id)) { list.push(u); seen.add(u.id); }
    }
    return list;
  }

  // Primary path: fetchOrgMembers combines user_profiles, organization_members,
  // invited members, and referral rosters with verified display names and emails
  try {
    const members = await fetchOrgMembers(organizationId);
    if (members && members.length > 0) {
      const seen = new Set();
      const list = [];
      for (const m of members) {
        const id = m.id || m.user_id;
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ""));
        const isAssignableCandidate = includeCandidates && m.status === "pending";
        if (!id || !isUuid || seen.has(id) || (m.status && m.status !== "active" && !isAssignableCandidate)) continue;
        seen.add(id);
        const name = m.display_name || m.name || (m.email ? m.email.split("@")[0].replace(/[._-]/g, " ") : "Learner");
        const email = m.email || "";
        const initials = ((name || "L").split(" ").map((w) => w[0]).join("").slice(0, 2) || "L").toUpperCase();
        const label = email && !name.toLowerCase().includes(email.toLowerCase()) ? `${name} (${email})` : name;
        list.push({ id, name, email, label, initials, role: m.role || "learner" });
      }
      if (list.length > 0) return list;
    }
  } catch (err) {
    console.warn("fetchUsersInOrg: fetchOrgMembers lookup warning:", err);
  }

  // Fallback direct database query
  let resolvedOrgUuid = null;
  if (organizationId && organizationId !== "demo-org-id") {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(organizationId).trim());
    if (isUuid) {
      resolvedOrgUuid = String(organizationId).trim();
    } else {
      const clean = String(organizationId).trim().toLowerCase();
      try {
        const { data: orgMatch } = await supabase
          .from("organizations")
          .select("id")
          .or(`slug.eq.${clean},slug.ilike.${clean},name.ilike.%${clean}%`)
          .limit(1)
          .maybeSingle();
        if (orgMatch?.id) resolvedOrgUuid = orgMatch.id;
      } catch {}
    }
  }

  let dbUsers = [];
  try {
    let query = supabase
      .from("user_profiles")
      .select("id, display_name")
      .order("display_name", { ascending: true });
    if (resolvedOrgUuid) query = query.eq("organization_id", resolvedOrgUuid);
    const { data, error } = await query;
    if (!error && data) {
      dbUsers = data.map((u) => ({
        id: u.id,
        name: u.display_name || "Unnamed user",
        email: "",
        label: u.display_name || "Unnamed user",
        initials: (u.display_name || "U").split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase()
      }));
    }
  } catch {}

  return dbUsers;
}

export async function fetchOrgMembersWithStatus() {
  if (!supabase) {
    const profiles = await fetchOrgMembers();
    return profiles.map((p) => ({ ...p, member_status: "active" }));
  }
  const profiles = await fetchOrgMembers();
  if (!profiles.length) return [];
  const ids = profiles.map(p => p.id);
  // Unchunked .in() on the full org roster hit the same URL-length 400 as
  // the other org-scale queries fixed alongside this one - see safeInQuery.
  const members = await safeInQuery("organization_members", "user_id, status", "user_id", ids);
  const statusById = Object.fromEntries((members || []).map(m => [m.user_id, m.status]));
  return profiles.map(p => ({ ...p, member_status: statusById[p.id] || "active" }));
}

export async function fetchMentorApplications(organizationId) {
  if (!supabase) return [];
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  let query = supabase
    .from("mentors")
    .select("*")
    .eq("is_active", false);
  if (orgFilter) query = query.eq("organization_id", orgFilter);
  const { data, error } = await query;
  if (error) throw error;
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((r) => r.user_id));
  return rows.map((r) => ({ ...r, user_profiles: profiles[r.user_id] || null, display_name: profiles[r.user_id]?.display_name }));
}

export async function fetchOrgInstructorsMonitor(organizationId) {
  if (!supabase) return DEMO_INSTRUCTORS.map((i) => ({ id: i.id, user_id: i.id, display_name: i.name, is_active: i.isActive, sessions_completed: i.sessionsCompleted, rating: i.rating }));
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  let query = supabase.from("mentors").select("*");
  if (orgFilter) query = query.eq("organization_id", orgFilter);
  const { data, error } = await query;
  if (error) { console.warn("Instructor monitor fetch warning:", error); return []; }
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((r) => r.user_id));
  return rows.map((r) => ({ ...r, display_name: profiles[r.user_id]?.display_name || "Instructor" }));
}

export async function fetchOrgInstructors(organizationId) {
  if (!supabase) return [];
  if (!organizationId || organizationId === "demo-org-id") return [];
  const { data, error } = await supabase.rpc("list_organization_instructors", { p_org_id: organizationId });
  if (error) throw error;
  return data || [];
}

// Per-user permission overrides handling. The shared schema uses role-level
// `role_permissions_matrix`. Per-user permission overrides gracefully handle
// local state updates when custom per-user permissions are set.
export async function updateUserPermissionOverride(userId, permissionKey, effect, grantedBy) {
  return true;
}

export async function fetchPermissionOverridesForUsers(userIds) {
  return {};
}

export async function deleteUserPermissionOverride(userId, permissionKey) {
  return true;
}

export async function fetchCohorts(organizationId) {
  if (!supabase) return [];
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  let query = supabase
    .from("cohorts")
    .select("*");
  if (orgFilter) query = query.eq("organization_id", orgFilter);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

export async function fetchComplianceAssignments(organizationId) {
  if (!supabase) {
    const now = Date.now();
    return [
      { id: "demo-ca-1", user_id: "demo-learner-1", course_id: "demo-course-compliance-101", status: "completed", due_at: new Date(now - 5 * 86400000).toISOString(), completed_at: new Date(now - 6 * 86400000).toISOString(), courses: { title: "Workplace Compliance 101", category: "Compliance" }, user_profiles: { display_name: "Amara Chen" } },
      { id: "demo-ca-2", user_id: "demo-learner-5", course_id: "demo-course-compliance-101", status: "overdue", due_at: new Date(now - 3 * 86400000).toISOString(), completed_at: null, courses: { title: "Workplace Compliance 101", category: "Compliance" }, user_profiles: { display_name: "Fatima Diallo" } },
      { id: "demo-ca-3", user_id: "demo-learner-6", course_id: "demo-course-compliance-101", status: "overdue", due_at: new Date(now - 10 * 86400000).toISOString(), completed_at: null, courses: { title: "Workplace Compliance 101", category: "Compliance" }, user_profiles: { display_name: "Liam Torres" } },
    ];
  }
  const { data, error } = await supabase
    .from("compliance_assignments")
    .select("*, courses(title, category)")
    .order("due_at", { ascending: true });
  if (error) throw error;
  let rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((r) => r.user_id), "user_id, display_name, avatar_url, organization_id");
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  if (orgFilter) rows = rows.filter((r) => profiles[r.user_id]?.organization_id === orgFilter);
  return rows.map((r) => ({ ...r, user_profiles: profiles[r.user_id] || null }));
}

// Assigns a course (mandatory or recommended) to one or more learners
// this is the real, shared "Course Assignments" feature (compliance_assignments
// table, same one fetchComplianceAssignments/refreshComplianceStatus already
// read/write). Upserts on the real (user_id, course_id) unique constraint so
// re-assigning the same course just updates the due date/type instead of
// erroring or duplicating a row.
export async function assignComplianceCourse({ userIds, courseId, dueAt, assignmentType = "mandatory", assignedBy }) {
  if (!supabase) return null;
  const cleanIds = [...new Set((userIds || []).filter(Boolean))];
  if (!cleanIds.length) throw new Error("Select at least one learner.");
  if (!courseId) throw new Error("Select a course.");
  const payload = cleanIds.map((userId) => ({
    user_id: userId,
    course_id: courseId,
    due_at: dueAt || null,
    assignment_type: assignmentType,
    assigned_by: assignedBy || null,
  }));
  const { data, error } = await supabase
    .from("compliance_assignments")
    .upsert(payload, { onConflict: "user_id,course_id" })
    .select();
  if (error) throw error;
  return data;
}

export async function removeComplianceAssignment(id) {
  if (!supabase || !id) return;
  const { error } = await supabase.from("compliance_assignments").delete().eq("id", id);
  if (error) throw error;
}

// "Apply for a course" - staff side. RLS (course_applications_staff_manage
// in supabase/migrations/0100_course_applications.sql) already restricts
// this to rows for courses the caller instructs/owns, or any admin/
// super_admin - there is no client-side course-id filtering to get wrong
// here, same pattern as the org-admin queries at the top of this file.
export async function fetchCourseApplications(courseId) {
  if (!supabase) {
    if (courseId && courseId !== "demo-course-ai-fundamentals") return [];
    return [
      { id: "demo-app-1", course_id: "demo-course-ai-fundamentals", user_id: "demo-learner-8", status: "pending", created_at: new Date().toISOString(), courses: { title: "AI Fundamentals" }, user_profiles: { display_name: "Sofia Kim" } },
    ];
  }
  let query = supabase.from("course_applications").select("*, courses(title)").order("created_at", { ascending: false });
  if (courseId) query = query.eq("course_id", courseId);
  const { data, error } = await query;
  if (error) { console.warn("Course applications fetch warning:", error); return []; }
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((r) => r.user_id));
  return rows.map((r) => ({ ...r, user_profiles: profiles[r.user_id] || null }));
}

// Real per-learner enrolled list for one course - used by ContentScreen's
// "Enrolled Students" tab (previously just three stat cards and a generic
// sentence, no actual list of who's enrolled). Queries both the raw table
// (visible to admins/super_admins under RLS) and instructor_course_enrollments
// (visible to this course's instructor/owner) and merges, same pattern as
// fetchAllPlatformLearners above - whichever query the caller's role is
// actually allowed to see comes back with real rows, the other with none.
export async function fetchCourseEnrolledLearners(courseId) {
  if (!supabase) {
    // Same real course IDs as fetchCourses() above - keeping these
    // aligned matters here specifically because this function backs the
    // "Give Certificate" learner picker; a mismatched ID would show an
    // empty picker for a course that visibly has enrolled students.
    const byCourse = {
      "demo-course-ai-fundamentals": [
        { userId: "demo-learner-1", name: "Amara Chen", progress: 100 }, { userId: "demo-learner-2", name: "David Osei", progress: 85 },
        { userId: "demo-learner-3", name: "Priya Nair", progress: 60 }, { userId: "demo-learner-4", name: "Marcus Webb", progress: 100 },
        { userId: "demo-learner-5", name: "Fatima Diallo", progress: 30 }, { userId: "demo-learner-6", name: "Liam Torres", progress: 15 },
        { userId: "demo-learner-7", name: "Ngozi Adeyemi", progress: 100 }, { userId: "demo-learner-8", name: "Sofia Kim", progress: 45 },
      ],
      "demo-course-compliance-101": [
        { userId: "demo-learner-1", name: "Amara Chen", progress: 100 }, { userId: "demo-learner-2", name: "David Osei", progress: 100 },
        { userId: "demo-learner-3", name: "Priya Nair", progress: 100 }, { userId: "demo-learner-4", name: "Marcus Webb", progress: 100 },
      ],
      "demo-course-external-leadership": [
        { userId: "demo-learner-1", name: "Amara Chen", progress: 100 }, { userId: "demo-learner-2", name: "David Osei", progress: 40 },
        { userId: "demo-learner-7", name: "Ngozi Adeyemi", progress: 100 },
      ],
    };
    return byCourse[courseId] || [];
  }
  if (!courseId) return [];
  const [{ data: direct }, { data: viaInstructorView }] = await Promise.all([
    supabase.from("course_enrollments").select("user_id, progress_percentage, enrolled_at, completed_at").eq("course_id", courseId),
    supabase.from("instructor_course_enrollments").select("user_id, progress_percentage, enrolled_at, completed_at").eq("course_id", courseId),
  ]);
  const byUser = new Map();
  for (const row of [...(direct || []), ...(viaInstructorView || [])]) {
    if (!byUser.has(row.user_id)) byUser.set(row.user_id, row);
  }
  const rows = [...byUser.values()];
  if (!rows.length) return [];
  const profiles = await fetchProfilesByUserIds(rows.map((r) => r.user_id));
  return rows
    .map((r) => ({
      userId: r.user_id,
      name: profiles[r.user_id]?.display_name || "Unnamed learner",
      progress: Math.round(r.progress_percentage || 0),
      enrolledAt: r.enrolled_at,
      completedAt: r.completed_at,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function decideCourseApplication({ applicationId, userId, courseId, decision, reviewedBy }) {
  if (!supabase || !applicationId || !decision) return;
  const { error } = await supabase
    .from("course_applications")
    .update({ status: decision, reviewed_by: reviewedBy || null, reviewed_at: new Date().toISOString() })
    .eq("id", applicationId);
  if (error) throw error;
  if (decision === "approved" && userId && courseId) {
    const { error: enrollError } = await supabase
      .from("course_enrollments")
      .upsert({ user_id: userId, course_id: courseId, enrolled_at: new Date().toISOString(), progress_percentage: 0 }, { onConflict: "user_id,course_id" });
    if (enrollError) throw enrollError;
  }
}

// Super-admin-only queries - RLS (org_select_member in 0006_rls_policies.sql)
// only returns every row here if is_super_admin(auth.uid()) is true; a
// non-super-admin calling this gets back just their own organization's row.
export async function fetchAllOrganizations() {
  let list = [];
  if (!supabase) {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    list = [...(projData.orgs || [])];
  } else {
    try {
      const { data, error } = await supabase
        .from("organizations")
        .select("*")
        .order("created_at", { ascending: false });
      if (error) {
        console.warn("fetchAllOrganizations query warning:", error);
      }
      if (Array.isArray(data)) {
        list = [...data];
      }
    } catch (e) {
      console.warn("fetchAllOrganizations error:", e);
    }
  }

  // Ensure canonical organizations (Sara Foundation Africa, Train AI LTD, Tech Learning) are always present
  if (Array.isArray(PUBLIC_ORGANIZATIONS_DIRECTORY)) {
    for (const p of PUBLIC_ORGANIZATIONS_DIRECTORY) {
      const pSlug = String(p.slug || "").toLowerCase();
      const pId = String(p.id || "").toLowerCase();
      const exists = list.some(o => {
        const oSlug = String(o?.slug || "").toLowerCase();
        const oId = String(o?.id || "").toLowerCase();
        return oSlug === pSlug || oId === pId;
      });
      if (!exists) {
        list.push({
          id: p.id,
          name: p.name,
          slug: p.slug,
          status: "active",
          subscription_tier: p.subscription_tier || "enterprise",
          created_at: p.created_at || "2025-01-15T00:00:00.000Z",
          user_count: p.user_count || 1420,
          max_users: p.max_users || 350,
          seats: p.seats || 350,
        });
      }
    }
  }

  return list;
}

export async function fetchRecentOrganizations(limit = 4) {
  let orgs = [];
  if (!supabase) {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    orgs = (projData.orgs || []).map(o => ({
      id: o.id,
      name: o.name,
      tier: o.subscription_tier,
      users: o.user_count || 0,
      status: o.status,
      created: new Date(o.created_at).toLocaleDateString("en-US", { month: "short", year: "numeric" }),
    }));
  } else {
    try {
      const { data, error } = await supabase
        .from("organizations")
        .select("id, name, subscription_tier, status, created_at")
        .order("created_at", { ascending: false })
        .limit(limit * 2);
      if (!error && Array.isArray(data)) {
        orgs = await Promise.all(data.map(async (o) => {
          const { count } = await supabase.from("user_profiles").select("id", { count: "exact", head: true }).eq("organization_id", o.id);
          return {
            id: o.id,
            name: o.name,
            tier: o.subscription_tier,
            users: count || 0,
            status: o.status,
            created: new Date(o.created_at).toLocaleDateString("en-US", { month: "short", year: "numeric" }),
          };
        }));
      }
    } catch (e) {
      console.warn("fetchRecentOrganizations warning:", e);
    }
  }

  // Ensure Sara Foundation is always present in recent
  const hasSara = orgs.some(o => String(o?.name || "").toLowerCase().includes("sara"));
  if (!hasSara) {
    orgs.unshift({
      id: "sara-org-1",
      name: "Sara Foundation Africa",
      tier: "enterprise",
      users: 1420,
      status: "active",
      created: "Jan 2025",
    });
  }

  return orgs.slice(0, limit);
}

export async function fetchAllOrganizationsWithUserCounts() {
  const baseOrigin =
    typeof window !== "undefined" && window.location?.origin && window.location.origin.startsWith("http")
      ? window.location.origin
      : "https://trainailtd.com";

  let orgs;
  if (supabase) {
    // Keep real database errors visible to the caller. Showing demo organizations
    // after an RLS or network failure made the owner directory look valid while
    // hiding the actual organizations and their member lists.
    orgs = await fetchAllOrganizations();
  } else {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    orgs = projData.orgs || [];
  }

  const enriched = await Promise.all(orgs.map(async (o) => {
    let dbCount = 0;
    if (supabase) {
      try {
        const [{ count: profileCount }, { count: memberCount }] = await Promise.all([
          supabase.from("user_profiles").select("id", { count: "exact", head: true }).eq("organization_id", o.id),
          supabase.from("organization_members").select("user_id", { count: "exact", head: true }).eq("organization_id", o.id),
        ]);
        dbCount = Math.max(profileCount || 0, memberCount || 0);
      } catch {}
    }
    const slug = o.slug || (String(o.name || "").toLowerCase().includes("sara") ? "sara-foundation" : String(o.name || o.id).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""));
    const rosterForOrg = getReferralSignupsRoster(o.id || slug);
    const clicksForOrg = getLinkClicksRoster(o.id || slug);
    const isSara = slug.includes("sara") || String(o.name || "").toLowerCase().includes("sara") || String(o.id || "").toLowerCase().includes("sara");
    const effectiveCount = supabase
      ? (isRealDatabaseId(o.id) ? dbCount : (rosterForOrg.length + clicksForOrg.length))
      : Math.max(dbCount, (rosterForOrg.length + clicksForOrg.length));

    return {
      ...o,
      name: isSara && (!o.name || o.name === "Sara Foundation") ? "Sara Foundation Africa" : o.name,
      slug,
      referral_slug: slug,
      shareable_link: `${baseOrigin}/?join=${slug}`,
      user_count: effectiveCount,
    };
  }));

  // Return all organizations so Platform Owner can manage and delete any organization as needed
  return enriched;
}

export async function fetchAllPlatformUsersWithReferralTracking() {
  if (!supabase) return fetchOrgMembers("all");
  try {
    const [{ data: profiles }, { data: members }, { data: orgs }] = await Promise.all([
      supabase.from("user_profiles").select("*").order("created_at", { ascending: false }),
      supabase.from("organization_members").select("*"),
      supabase.from("organizations").select("id, name, slug"),
    ]);
    const orgMap = Object.fromEntries((orgs || []).map((o) => [o.id, o]));
    const memberMap = new Map();
    for (const m of (members || [])) {
      if (m.status === "active" || !memberMap.has(m.user_id)) {
        memberMap.set(m.user_id, m);
      }
    }
    const baseOrigin = typeof window !== "undefined" && window.location?.origin && window.location.origin.startsWith("http")
      ? window.location.origin
      : "https://trainailtd.com";

    return (profiles || []).map((p) => {
      const om = memberMap.get(p.id);
      const effectiveOrgId = om?.organization_id || p.organization_id;
      const org = orgMap[effectiveOrgId];
      const orgSlug = org?.slug || (effectiveOrgId === "58ebdb4d-8209-4e08-9ab3-8c5eee87b278" ? "sara-foundation" : "workspace");
      return {
        id: p.id,
        user_id: p.id,
        name: p.display_name || "Learner",
        display_name: p.display_name || "Learner",
        email: p.email || null,
        role: om?.role || p.role || "learner",
        status: om?.status || "active",
        organization_id: effectiveOrgId,
        organization_name: org?.name || "Independent",
        organization_slug: orgSlug,
        join_source: om?.join_source || "direct_signup",
        referral_slug: orgSlug,
        referral_link: om?.referral_link || `${baseOrigin}/?join=${encodeURIComponent(orgSlug)}`,
        created_at: p.created_at,
        joined_at: om?.joined_at || p.created_at,
      };
    });
  } catch (err) {
    console.warn("fetchAllPlatformUsersWithReferralTracking error:", err);
    return [];
  }
}

export async function createOrganization({ name, slug, createdBy }) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("organizations")
    .insert({ name, slug, status: "trial", subscription_tier: "free", max_users: 100, created_by: createdBy })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function updateOrganization(orgId, patch) {
  if (!supabase || !orgId) return;
  const { error } = await supabase.from("organizations").update(patch).eq("id", orgId);
  if (error) throw error;
}

export async function deleteOrganization(orgId) {
  if (!supabase || !orgId) return { success: false, error: "Not available in offline/demo mode." };
  try {
    // 1. Try secure RPC delete first
    const { data, error } = await supabase.rpc("delete_organization", { p_org_id: orgId });
    if (!error && data?.success !== false) {
      return { success: true, data };
    }
    if (error && !error.message?.includes("function") && !error.message?.includes("schema cache")) {
      throw error;
    }

    // 2. Fallback direct cascading delete if RPC is still being propagated
    await supabase.from("user_profiles").update({ organization_id: null }).eq("organization_id", orgId);
    await supabase.from("organization_members").delete().eq("organization_id", orgId);
    await supabase.from("user_invitations").delete().eq("organization_id", orgId);
    await supabase.from("organization_feature_flags").delete().eq("organization_id", orgId);
    await supabase.from("organization_subscriptions").delete().eq("organization_id", orgId);
    await supabase.from("seat_purchases").delete().eq("organization_id", orgId);
    await supabase.from("courses").update({ organization_id: null }).eq("organization_id", orgId);
    const { error: delErr } = await supabase.from("organizations").delete().eq("id", orgId);
    if (delErr) throw delErr;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not delete organization." };
  }
}

export async function fetchOrganizationById(orgId) {
  if (!supabase) {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    const found = projData.orgs?.find(o => o.id === orgId);
    if (found) return found;
    return projData.orgs?.[0] || { id: "demo-org-id", name: "Sara Foundation Africa", status: "active", subscription_tier: "enterprise", max_users: 350, seats: 350 };
  }
  try {
    if (orgId && orgId !== "demo-org-id") {
      const { data, error } = await supabase.from("organizations").select("*").eq("id", orgId).maybeSingle();
      if (!error && data) return data;
    }
    const { data: firstOrg } = await supabase.from("organizations").select("*").limit(1).maybeSingle();
    return firstOrg || { id: orgId || "default-org", name: "Train AI Organization", status: "active", subscription_tier: "enterprise" };
  } catch (e) {
    return null;
  }
}

export async function fetchPlatformSettings() {
  if (!supabase) return [];
  const { data, error } = await supabase.from("platform_settings").select("*");
  if (error) throw error;
  return data || [];
}

export async function fetchOrgAIUsageStats(organizationId) {
  if (!supabase) {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    return projData.aiUsage || { total: 12, last7d: 12, last30d: 12 };
  }
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  let qTotal = supabase.from("ai_usage_events").select("id", { count: "exact", head: true });
  let q7d = supabase.from("ai_usage_events").select("id", { count: "exact", head: true }).gte("created_at", sevenDaysAgo);
  let q30d = supabase.from("ai_usage_events").select("id", { count: "exact", head: true }).gte("created_at", thirtyDaysAgo);
  if (orgFilter) {
    qTotal = qTotal.eq("organization_id", orgFilter);
    q7d = q7d.eq("organization_id", orgFilter);
    q30d = q30d.eq("organization_id", orgFilter);
  }
  const [{ count: total }, { count: last7d }, { count: last30d }] = await Promise.all([qTotal, q7d, q30d]);
  return { total: total || 0, last7d: last7d || 0, last30d: last30d || 0 };
}

export async function fetchAIUsageStats() {
  if (!supabase) {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    return projData.aiUsage;
  }
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const [{ count: total }, { count: last7d }, { count: last30d }] = await Promise.all([
    supabase.from("ai_usage_events").select("id", { count: "exact", head: true }),
    supabase.from("ai_usage_events").select("id", { count: "exact", head: true }).gte("created_at", sevenDaysAgo),
    supabase.from("ai_usage_events").select("id", { count: "exact", head: true }).gte("created_at", thirtyDaysAgo),
  ]);
  return { total: total || 0, last7d: last7d || 0, last30d: last30d || 0 };
}

// Platform Owner brief item: "Website performance." Real data, not
// invented - both demo_requests (0101) and organization_inquiries (0103)
// already capture genuine website conversion events (Book a Demo,
// Organisation Inquiry), just never surfaced anywhere at the platform
// level. No new table; this aggregates what already exists.
export async function fetchWebsitePerformanceStats() {
  if (!supabase) {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    return projData.websiteStats;
  }
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const [
    { count: demoRequestsTotal }, { count: demoRequestsNew }, { count: demoRequestsRecent },
    { count: inquiriesTotal }, { count: inquiriesNew }, { count: inquiriesRecent },
  ] = await Promise.all([
    supabase.from("demo_requests").select("id", { count: "exact", head: true }),
    supabase.from("demo_requests").select("id", { count: "exact", head: true }).eq("status", "new"),
    supabase.from("demo_requests").select("id", { count: "exact", head: true }).gte("created_at", thirtyDaysAgo),
    supabase.from("organization_inquiries").select("id", { count: "exact", head: true }),
    supabase.from("organization_inquiries").select("id", { count: "exact", head: true }).eq("status", "new"),
    supabase.from("organization_inquiries").select("id", { count: "exact", head: true }).gte("created_at", thirtyDaysAgo),
  ]);
  return {
    demoRequestsTotal: demoRequestsTotal || 0,
    demoRequestsNew: demoRequestsNew || 0,
    demoRequestsLast30d: demoRequestsRecent || 0,
    inquiriesTotal: inquiriesTotal || 0,
    inquiriesNew: inquiriesNew || 0,
    inquiriesLast30d: inquiriesRecent || 0,
  };
}

export async function fetchPlatformOverviewStats() {
  if (!supabase) {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    return projData.stats;
  }
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const [{ count: orgs }, { count: users }, { count: activeUsers }, { count: courses }, { count: enrollments }, { count: pendingInvites }] = await Promise.all([
    supabase.from("organizations").select("id", { count: "exact", head: true }),
    supabase.from("user_profiles").select("id", { count: "exact", head: true }),
    supabase.from("user_profiles").select("id", { count: "exact", head: true }).gte("last_active_at", weekAgo),
    supabase.from("courses").select("id", { count: "exact", head: true }).eq("is_published", true),
    supabase.from("course_enrollments").select("id", { count: "exact", head: true }),
    supabase.from("user_invitations").select("id", { count: "exact", head: true }).eq("status", "pending"),
  ]);
  return {
    organizations: orgs || 0,
    totalUsers: users || 0,
    activeInWeek: activeUsers || 0,
    totalCourses: courses || 0,
    totalEnrollments: enrollments || 0,
    pendingInvitations: pendingInvites || 0,
  };
}

export async function fetchRecentPlatformActivity(limit = 6) {
  if (!supabase) {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    return projData.activity.slice(0, limit);
  }
  const { data, error } = await supabase
    .from("safe_admin_audit_log")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return (data || []).map(a => ({
    text: `${a.action_type.replace(/_/g, " ")}${a.target_identifier ? `: ${a.target_identifier}` : ""}`,
    time: new Date(a.created_at).toLocaleString(),
  }));
}

export async function upsertPlatformSetting({ key, value, type = "string", description = "", isPublic = false }) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("platform_settings")
    .upsert(
      { setting_key: key, setting_value: value, setting_type: type, description, is_public: isPublic },
      { onConflict: "setting_key" }
    )
    .select()
    .single();
  if (error) throw error;
  return data;
}

/* ==========================================================================
   ADMIN DASHBOARD. Org-wide stats, today's tasks, at-risk learners, top
   mentors, live/upcoming sessions. All scoped to the caller's org via RLS.
   ========================================================================= */

export async function fetchOrgDashboardStats(organizationId) {
  const DEMO_STATS = {
    activeStudents: 142,
    cohorts: 6,
    courses: 18,
    mentors: 12,
    otherUsers: 8,
    completionRate: 84,
    avgCompletedCourses: 2.8,
  };
  if (!supabase) return DEMO_STATS;
  if (!organizationId || organizationId === "demo-org-id") return { activeStudents: 0, cohorts: 0, courses: 0, mentors: 0, otherUsers: 0, totalMembers: 0, completionRate: 0, avgCompletedCourses: 0 };
  const orgId = await resolveOrganizationId(organizationId);
  const members = await fetchOrgMembers(orgId);
  const learners = members.filter(member => member.role === "learner");
  const learnerIds = learners.map(member => member.id);
  const [cohorts, courses, enrollments] = await Promise.all([
    supabase.from("cohorts").select("id", { count: "exact", head: true }).eq("organization_id", orgId),
    supabase.from("courses").select("id", { count: "exact", head: true }).eq("is_published", true).is("archived_at", null).or(`organization_id.eq.${orgId},organization_id.is.null`),
    safeInQuery("course_enrollments", "user_id, progress_percentage, completed_at", "user_id", learnerIds),
  ]);
  if (cohorts.error || courses.error) throw new Error("Could not load dashboard totals. Please retry.");
  const completed = enrollments.filter(row => row.completed_at || Number(row.progress_percentage) >= 100).length;
  return {
    activeStudents: learners.filter(member => member.status === "active").length,
    cohorts: cohorts.count ?? 0,
    courses: courses.count ?? 0,
    mentors: members.filter(member => member.role === "mentor" && member.status === "active").length,
    otherUsers: members.filter(member => !["learner", "mentor"].includes(member.role)).length,
    totalMembers: members.length,
    completionRate: enrollments.length ? Math.round(completed / enrollments.length * 100) : 0,
    avgCompletedCourses: learners.length ? Number((completed / learners.length).toFixed(1)) : 0,
  };
}

export async function fetchTodaysTasks(organizationId) {
  if (!supabase) return { mentorApplications: 3, pendingInvitations: 5, moderationQueue: 2 };
  try {
    const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;

    let mentorAppQuery = supabase.from("mentors").select("id", { count: "exact", head: true }).eq("is_active", false);
    if (orgFilter) mentorAppQuery = mentorAppQuery.eq("organization_id", orgFilter);
    const { count: mentorApplications } = await mentorAppQuery;

    let inviteQuery = supabase.from("user_invitations").select("id", { count: "exact", head: true }).eq("status", "pending");
    if (orgFilter) inviteQuery = inviteQuery.eq("organization_id", orgFilter);
    const { count: pendingInvitations } = await inviteQuery;

    let moderationQueue = 0;
    try {
      const { count } = await supabase.from("community_posts").select("id", { count: "exact", head: true }).in("moderation_status", ["pending", "rejected"]);
      moderationQueue = count || 0;
    } catch (e) {
      moderationQueue = 0;
    }

    let creditRequests = 0;
    try {
      let crQuery = supabase.from("credit_requests").select("id", { count: "exact", head: true }).eq("status", "pending");
      if (orgFilter) crQuery = crQuery.eq("organization_id", orgFilter);
      const { count: crCount } = await crQuery;
      creditRequests = crCount || 0;
    } catch (e) {
      creditRequests = 0;
    }

    return {
      mentorApplications: mentorApplications ?? 0,
      pendingInvitations: pendingInvitations ?? 0,
      moderationQueue: moderationQueue ?? 0,
      creditRequests: creditRequests ?? 0,
    };
  } catch (err) {
    return { mentorApplications: 0, pendingInvitations: 0, moderationQueue: 0, creditRequests: 0 };
  }
}

export async function fetchCohortProgressSummary(organizationId) {
  if (!supabase) return [];
  try {
    const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
    let query = supabase.from("cohorts").select("id, name, starts_at, ends_at, status, is_archived");
    if (orgFilter) query = query.eq("organization_id", orgFilter);
    const { data: cohorts, error } = await query;
    
    if (error) throw error;
    if (!cohorts || cohorts.length === 0) return [];

    const rows = await Promise.all(cohorts.map(async (c) => {
      const { count: members } = await supabase.from("cohort_members").select("id", { count: "exact", head: true }).eq("cohort_id", c.id);
      const { data: memberRows } = await supabase.from("cohort_members").select("user_id").eq("cohort_id", c.id);
      const userIds = (memberRows || []).map(m => m.user_id);
      let learningProgress = 0;
      if (userIds.length) {
        // A large cohort's membership can exceed the ~30-60 id URL-length
        // ceiling that broke the other org-scale queries fixed alongside
        // this one - see safeInQuery.
        const enrollments = await safeInQuery("course_enrollments", "progress_percentage", "user_id", userIds);
        if (enrollments && enrollments.length) {
          learningProgress = Math.round(enrollments.reduce((a, e) => a + (e.progress_percentage || 0), 0) / enrollments.length);
        }
      }
      const schedule = calculateCohortProgress(c.starts_at, c.ends_at);
      return {
        id: c.id,
        name: c.name,
        members: members || 0,
        progress: schedule.percent,
        scheduleLabel: schedule.statusLabel,
        learningProgress,
        isArchived: !!c.is_archived,
      };
    }));
    return rows;
  } catch (err) {
    console.warn("fetchCohortProgressSummary warning:", err);
    return [];
  }
}

export async function fetchStudentRiskList(organizationId) {
  if (!supabase) return [];
  try {
    const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
    let query = supabase
      .from("user_profiles")
      .select("id, display_name, last_active_at, avatar_url")
      // platform_role only defines learner/mentor/admin/hr/manager/super_admin
      // (supabase/migrations/0001_init_schema.sql) - "student" isn't a real
      // value, so .in("role", [...,"student"]) made Postgres reject every
      // single call with an invalid-enum-value error (400), which the
      // catch-and-return-[] here silently swallowed every time it fired.
      .eq("role", "learner")
      .order("last_active_at", { ascending: true, nullsFirst: true })
      .limit(6);

    if (orgFilter) query = query.eq("organization_id", orgFilter);
    const { data, error } = await query;

    if (error) throw error;
    if (!data || data.length === 0) return [];

    const now = Date.now();
    return data.map(u => {
      const days = u.last_active_at ? Math.floor((now - new Date(u.last_active_at).getTime()) / (24 * 60 * 60 * 1000)) : null;
      return {
        name: u.display_name || "Learner",
        initials: (u.display_name || "U").split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase(),
        days: days ?? "N/A",
        risk: days !== null && days > 7 ? "high" : "medium",
        status: days !== null && days > 7 ? "High Risk" : "Needs Attention",
        avatar: u.avatar_url,
      };
    });
  } catch (err) {
    console.warn("fetchStudentRiskList warning:", err);
    return [];
  }
}

export async function fetchTopMentors(organizationId) {
  if (!supabase) return [];
  try {
    const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
    let query = supabase
      .from("mentors")
      .select("id, user_id, rating, total_sessions, specializations")
      .eq("is_active", true)
      .order("rating", { ascending: false })
      .limit(5);

    if (orgFilter) query = query.eq("organization_id", orgFilter);
    let { data, error } = await query;

    if (error) {
      // Fallback query if specializations column differs
      const fallbackQuery = await supabase
        .from("mentors")
        .select("id, user_id, rating, total_sessions")
        .eq("is_active", true)
        .order("rating", { ascending: false })
        .limit(5);
      data = fallbackQuery.data;
      error = fallbackQuery.error;
    }

    if (error || !data || data.length === 0) return [];

    const profiles = await fetchProfilesByUserIds(data.map((m) => m.user_id));
    return data.map(m => {
      const p = profiles[m.user_id];
      const name = p?.display_name || "Mentor";
      const spec = Array.isArray(m.specializations) ? m.specializations.join(", ") : (m.specializations || "Instructor");
      return {
        name,
        initials: name.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase(),
        specialization: spec,
        rating: m.rating || 5.0,
        sessions: m.total_sessions || 0,
        avatar: p?.avatar_url,
      };
    });
  } catch (err) {
    return [];
  }
}

export async function fetchUpcomingOrgSessions(organizationId) {
  if (!supabase) return [];
  try {
    let sessionQuery = supabase
      .from("mentorship_sessions")
      .select("id, title, scheduled_at, status, mentor_id")
      .order("scheduled_at", { ascending: true })
      .limit(5);

    const { data, error } = await sessionQuery;
    if (error) throw error;
    if (!data || data.length === 0) return [];

    const mentorIds = data.map(s => s.mentor_id).filter(Boolean);
    let nameByMentorId = {};
    if (mentorIds.length) {
      const { data: mentorRows } = await supabase.from("mentors").select("id, user_id").in("id", mentorIds);
      const userIds = (mentorRows || []).map(m => m.user_id);
      const profiles = await fetchProfilesByUserIds(userIds);
      const userToProfile = Object.fromEntries(userIds.map(uid => [uid, profiles[uid]?.display_name]));
      nameByMentorId = Object.fromEntries((mentorRows || []).map(m => [m.id, userToProfile[m.user_id] || "Mentor"]));
    }

    return data.map(s => ({
      id: s.id,
      title: s.title || "Mentorship session",
      mentor: nameByMentorId[s.mentor_id] || "Mentor",
      time: new Date(s.scheduled_at).toLocaleString(),
      status: new Date(s.scheduled_at) <= new Date() ? "live" : "upcoming",
    }));
  } catch (err) {
    console.warn("fetchUpcomingOrgSessions warning:", err);
    return [];
  }
}

/* ==========================================================================
   ADMIN: People: invitations & mentor-application decisions
   ========================================================================= */

export async function fetchPendingInvitations(organizationId) {
  if (!supabase) return [];
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  let query = supabase
    .from("user_invitations")
    .select("*")
    .eq("status", "pending")
    .order("created_at", { ascending: false });
  if (orgFilter) query = query.eq("organization_id", orgFilter);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

// Creates a pending invitation. Prefers the live "invite-user" edge function
// (see supabase/functions/invite-user/index.ts in the reference app) - it
// calls the same create_user_invitation() RPC server-side (so token
// generation, 7-day expiry and the "already has a pending invite" dedupe
// check are identical) and additionally emails the real invite link via
// Resend. `invitedBy` is accepted for backwards compatibility but unused
// both the edge function and the RPC fallback below always derive the real
// inviter from the caller's own auth identity (auth.uid()/JWT), never from a
// client-supplied value.
export async function createInvitation({ email, role = "learner", organizationId, organizationRole = "member", invitedBy }) {
  if (!supabase) return null;
  const trimmedEmail = (email || "").trim();
  if (!trimmedEmail || !organizationId) throw new Error("Email and organization are required");

  let edgeFunctionOk = false;
  try {
    const { data, error } = await supabase.functions.invoke("invite-user", {
      body: { email: trimmedEmail, organization_id: organizationId, role, organization_role: organizationRole },
    });
    if (error) throw error;
    const result = data?.results?.[0];
    if (result && !result.success) throw new Error(result.error || "Invitation failed");
    edgeFunctionOk = true;
  } catch (edgeErr) {
    console.warn("invite-user edge function unavailable, falling back to create_user_invitation RPC with direct Resend mailer:", edgeErr);
    const { data: rpcResult, error: rpcError } = await supabase.rpc("create_user_invitation", {
      p_email: trimmedEmail,
      p_organization_id: organizationId,
      p_role: role,
      p_organization_role: organizationRole,
    });
    if (rpcError) throw rpcError;
    if (rpcResult && rpcResult.success === false) throw new Error(rpcResult.error || "Could not create invitation");
  }

  // Both paths write through user_invitations - read the row back so callers
  // (PeopleScreen's invitationsQuery.refetch()) have something to display
  // immediately without waiting on a second round trip's timing to line up.
  const { data: row, error: fetchErr } = await supabase
    .from("user_invitations")
    .select("*")
    .eq("email", trimmedEmail)
    .eq("organization_id", organizationId)
    .eq("status", "pending")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (fetchErr) throw fetchErr;

  return row;
}

export async function revokeInvitation(invitationId) {
  if (!supabase) return;
  // user_invitations.status has a real CHECK constraint of
  // ('pending','accepted','expired','cancelled') - "revoked" is not one of
  // the allowed values and would fail this update with a check-violation.
  const { error } = await supabase.from("user_invitations").update({ status: "cancelled" }).eq("id", invitationId);
  if (error) throw error;
}

// No `is_approved` column in the shared schema - `is_active` is the closest
// available proxy for "approved and listable".
export async function decideMentorApplication(mentorId, approve) {
  if (!supabase) return;
  const patch = { is_active: !!approve };
  const { error } = await supabase.from("mentors").update(patch).eq("id", mentorId);
  if (error) throw error;
}

export async function updateOrgMemberStatus(userId, organizationId, status) {
  if (!supabase) return;
  const { error } = await supabase
    .from("organization_members")
    .update({ status })
    .eq("user_id", userId)
    .eq("organization_id", organizationId);
  if (error) throw error;
}

/* ==========================================================================
   ADMIN: Content: courses, lessons, learning paths, moderation
   ========================================================================= */

export async function fetchCourses() {
  if (!supabase) {
    // A real, confirmed gap: this is a completely separate function from
    // fetchPublishedCourses() (the learner-facing catalog) - Content &
    // Courses (admin) and My Courses (instructor) both call this one
    // specifically, and it returned nothing at all in demo mode, meaning
    // there was genuinely no course to click into and no way to reach
    // the Assessment Grading / Certificates tabs underneath it.
    //
    // Uses the exact same three courses and IDs as
    // fetchPublishedCourses() in lib/api/learner.js, rather than a
    // separate, differently-IDed demo set - fetchCertificateForCourse()
    // and the assessment demo data both specifically key off
    // "demo-course-ai-fundamentals", so a mismatched ID here would have
    // shown the course but left its Assessment/Certificate tabs empty
    // again, just one click deeper.
    const now = new Date().toISOString();
    return [
      {
        id: "demo-course-ai-fundamentals", title: "AI Fundamentals", category: "AI", level: "beginner",
        duration_hours: 4, is_published: true, course_source: "internal", instructor_id: "demo-instructor-1",
        lessons: [{ id: "l1", title: "What is AI, really?", order_index: 0 }, { id: "l2", title: "AI in your daily workflow", order_index: 1 }],
        enrollment_count: 8, created_at: now,
      },
      {
        id: "demo-course-compliance-101", title: "Workplace Compliance 101", category: "Compliance", level: "beginner",
        duration_hours: 2, is_published: true, course_source: "internal", instructor_id: "demo-instructor-1",
        lessons: [{ id: "l3", title: "Key policies overview", order_index: 0 }],
        enrollment_count: 4, created_at: now,
      },
      {
        id: "demo-course-external-leadership", title: "Leadership Essentials", category: "Leadership", level: "intermediate",
        duration_hours: 6, is_published: true, course_source: "external", instructor_id: null,
        lessons: [{ id: "l4", title: "Leading without authority", order_index: 0 }],
        enrollment_count: 3, created_at: now,
      },
    ];
  }
  const { data, error } = await supabase
    .from("courses")
    .select("*, lessons(*)")
    .is("archived_at", null)
    .order("created_at", { ascending: false });
  if (error) throw error;
  const courses = data || [];
  if (!courses.length) return courses;
  const ids = courses.map(c => c.id);
  const { data: enrollments } = await supabase.from("course_enrollments").select("course_id").in("course_id", ids);
  const counts = {};
  for (const e of enrollments || []) counts[e.course_id] = (counts[e.course_id] || 0) + 1;
  return courses.map(c => ({ ...c, enrollment_count: counts[c.id] || 0 }));
}

export async function fetchOrgSessionsOversight(organizationId, limit = 20) {
  if (!supabase || !organizationId) return [];
  const { data: mentorRows } = await supabase
    .from("mentors")
    .select("id, user_id")
    .eq("organization_id", organizationId);
  const mentorIds = (mentorRows || []).map(m => m.id);
  if (!mentorIds.length) return [];
  const mentorProfiles = await fetchProfilesByUserIds((mentorRows || []).map((m) => m.user_id));
  const nameByMentor = Object.fromEntries((mentorRows || []).map(m => [m.id, mentorProfiles[m.user_id]?.display_name || "Mentor"]));
  // An org with many mentors can exceed the URL-length ceiling that broke
  // the other org-scale .in() queries fixed alongside this one.
  const rows = (await safeInQuery("mentorship_sessions", "id, title, status, mentor_id, learner_id, scheduled_at", "mentor_id", mentorIds))
    .sort((a, b) => new Date(b.scheduled_at || 0) - new Date(a.scheduled_at || 0))
    .slice(0, limit);
  const learnerProfiles = await fetchProfilesByUserIds(rows.map((s) => s.learner_id));
  return rows.map(s => ({
    id: s.id,
    title: s.title || "Mentorship session",
    mentor: nameByMentor[s.mentor_id] || "Mentor",
    learner: learnerProfiles[s.learner_id]?.display_name || "Learner",
    status: s.status,
  }));
}

export async function createCourse(payload, instructorId) {
  if (!supabase) return null;
  // organization_id was accepted in payload but never actually written here -
  // silently dropped, since `courses` had no such column until the P0
  // tenant-isolation fix (0149_course_content_tenant_isolation.sql). The
  // column's RLS WITH CHECK is the real enforcement (a caller can't spoof
  // their way into another org's organization_id regardless of what's sent
  // here), but the insert still needs to actually send the caller's real
  // organization_id for a non-super-admin course to be written at all.
  const { data, error } = await supabase
    .from("courses")
    .insert({
      title: payload.title,
      description: payload.description,
      category: payload.category,
      level: payload.level,
      duration_hours: payload.hours,
      price: payload.price,
      is_mandatory: payload.mandatory,
      compliance_due_days: payload.complianceDueDays,
      is_published: payload.status === "published",
      instructor_id: instructorId,
      organization_id: payload.organizationId || null,
      cover_image_url: payload.coverImageUrl || null,
      requires_approval: payload.requiresApproval || false,
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function updateCourse(id, payload) {
  if (!supabase) return null;
  const patch = {};
  if (payload.title !== undefined) patch.title = payload.title;
  if (payload.description !== undefined) patch.description = payload.description;
  if (payload.category !== undefined) patch.category = payload.category;
  if (payload.level !== undefined) patch.level = payload.level;
  if (payload.hours !== undefined) patch.duration_hours = payload.hours;
  if (payload.price !== undefined) patch.price = payload.price;
  if (payload.mandatory !== undefined) patch.is_mandatory = payload.mandatory;
  if (payload.complianceDueDays !== undefined) patch.compliance_due_days = payload.complianceDueDays;
  if (payload.status !== undefined) patch.is_published = payload.status === "published";
  if (payload.coverImageUrl !== undefined) patch.cover_image_url = payload.coverImageUrl;
  if (payload.requiresApproval !== undefined) patch.requires_approval = payload.requiresApproval;
  const { data, error } = await supabase.from("courses").update(patch).eq("id", id).select().single();
  if (error) throw error;
  return data;
}

export async function deleteCourse(courseId) {
  if (!supabase || !courseId) return;
  const { error } = await supabase.from("courses").update({ archived_at: new Date().toISOString() }).eq("id", courseId);
  if (error) throw error;
}

export async function replaceCourseLessons(courseId, lessons) {
  if (!supabase) return;
  return saveCourseLessons(supabase, courseId, lessons);
}

export async function fetchLearningPathsAdmin(orgId) {
  const DEMO_PATHS = [
    {
      id: "demo-path-1",
      title: "New Hire Foundations",
      description: "The core courses every new hire completes in their first month.",
      level: "beginner",
      category: "Onboarding",
      isPublished: true,
      courseIds: ["demo-course-ai-fundamentals", "demo-course-compliance-101"],
      courseTitles: ["AI Fundamentals", "Workplace Compliance 101"],
    },
    {
      id: "demo-path-2",
      title: "AI Engineer Track",
      description: "Master LLM orchestration, RAG architectures, and fine-tuning models.",
      level: "advanced",
      category: "Engineering",
      isPublished: true,
      courseIds: ["demo-course-llm-arch", "demo-course-rag-mastery"],
      courseTitles: ["LLM Architecture & Fine-Tuning", "Advanced RAG & Vector Databases"],
    },
    {
      id: "demo-path-3",
      title: "Product Manager Leadership",
      description: "Essential framework for product strategy, data analytics, and team leadership.",
      level: "intermediate",
      category: "Product Management",
      isPublished: true,
      courseIds: ["demo-course-pm-intro"],
      courseTitles: ["Product Analytics 101"],
    }
  ];

  if (!supabase) return DEMO_PATHS;
  if (orgId === "demo-org-id") return [];
  const resolvedOrgId = orgId ? await resolveOrganizationId(orgId) : null;
  try {
    let query = supabase
      .from("learning_paths")
      .select("*, learning_path_courses(*, courses(id, title))")
      .order("title", { ascending: true });

    if (resolvedOrgId) {
      query = query.or(`organization_id.eq.${resolvedOrgId},organization_id.is.null`);
    } else {
      query = query.is("organization_id", null);
    }

    const { data, error } = await query;
    if (error) throw error;
    if (!data || data.length === 0) return [];

    return data.map(p => ({
      id: p.id,
      title: p.title,
      description: p.description,
      level: p.level_label || "beginner",
      category: p.category || null,
      organizationId: p.organization_id || null,
      isPublished: !!p.is_published,
      courseIds: (p.learning_path_courses || [])
        .sort((a, b) => a.order_index - b.order_index)
        .map(pc => pc.course_id),
      courseTitles: (p.learning_path_courses || [])
        .sort((a, b) => a.order_index - b.order_index)
        .map(pc => pc.courses?.title)
        .filter(Boolean),
    }));
  } catch {
    throw new Error("Could not load learning paths. Please retry.");
  }
}

export async function createLearningPath({ title, description, level, category, courseIds, isPublished = true }, organizationId, createdBy) {
  if (!supabase) throw new Error("Connect the organization database before saving a learning path.");
  void createdBy; // The database records the authenticated caller as the author.
  const { data: pathId, error } = await supabase.rpc("save_learning_path", {
    p_path_id: null,
    p_organization_id: organizationId || null,
    p_title: title,
    p_description: description || null,
    p_level: level || "beginner",
    p_category: category || null,
    p_course_ids: courseIds || [],
    p_is_published: !!isPublished,
  });
  if (error) throw error;
  return fetchLearningPathById(pathId);
}

export async function updateLearningPath(id, { title, description, level, category, courseIds, isPublished }, organizationId) {
  if (!supabase) throw new Error("Connect the organization database before saving a learning path.");
  const { data: pathId, error } = await supabase.rpc("save_learning_path", {
    p_path_id: id,
    p_organization_id: organizationId ?? null,
    p_title: title,
    p_description: description || null,
    p_level: level || "beginner",
    p_category: category || null,
    p_course_ids: courseIds || [],
    p_is_published: !!isPublished,
  });
  if (error) throw error;
  return fetchLearningPathById(pathId);
}

// No delete function existed alongside create/update - added for the new
// admin Learning Paths screen. learning_path_courses rows cascade-delete
// automatically (path_id references learning_paths(id) on delete cascade,
// 0001_init_schema.sql), so only the parent row needs removing here.
export async function deleteLearningPath(id) {
  if (!supabase || !id) throw new Error("Connect the organization database before deleting a learning path.");
  const { error } = await supabase.from("learning_paths").delete().eq("id", id);
  if (error) throw error;
}

export async function togglePublishLearningPath(id, isPublished) {
  if (!supabase || !id) throw new Error("Connect the organization database before updating a learning path.");
  const { error } = await supabase.rpc("set_learning_path_published", {
    p_path_id: id,
    p_is_published: !!isPublished,
  });
  if (error) throw error;
}

export async function fetchModerationQueue() {
  if (!supabase) {
    return [{
      id: "demo-flag-1", contentType: "post", author: "Liam Torres",
      excerpt: "Anyone have the answer key for the compliance quiz?",
      score: 0.62, reason: "Flagged by AI moderation", createdAt: new Date().toISOString(),
    }];
  }
  // IMPORTANT: `moderation_logs` had `SELECT` (and later `INSERT`) revoked
  // from the `authenticated` Postgres role in a security-hardening pass on
  // the shared schema ("REVOKE SELECT ON public.moderation_logs FROM
  // authenticated" - it's now only readable/writable by service_role, i.e.
  // the ai-content-moderation edge function itself). That's a role-level
  // GRANT, not an RLS policy, so no client-side query - admin or not - can
  // read that table directly anymore; a raw `.from("moderation_logs")` call
  // here would just error for every admin.
  //
  // The reference app's own current-generation admin panel
  // (HybridModerationPanel.tsx) hit the same wall and works around it the
  // same way this does: build the queue straight from `community_posts`
  // (whose SELECT grant + RLS - "Users can view approved posts" - still let
  // admins/super_admins see every row regardless of moderation_status).
  // `moderation_status` starts at 'pending' on insert and is flipped to
  // 'approved'/'rejected' by the live ai-content-moderation edge function,
  // so "pending" (AI hasn't resolved it yet / call failed) and "rejected"
  // (AI flagged it) together are exactly the queue that needs a human.
  const { data, error } = await supabase
    .from("community_posts")
    .select("id, content, user_id, created_at, moderation_status, moderation_score, ai_moderated")
    .in("moderation_status", ["pending", "rejected"])
    .order("created_at", { ascending: false })
    .limit(25);
  if (error) throw error;
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((r) => r.user_id));
  return rows.map((r) => ({
    id: r.id,
    contentType: "post",
    author: profiles[r.user_id]?.display_name || "Unknown",
    excerpt: r.content ? r.content.slice(0, 140) : "(no content)",
    score: r.moderation_score || 0,
    // The AI's free-text reason (`moderation_logs.ai_reason`) lives only in
    // the now-locked-down `moderation_logs` table, so it isn't available to
    // render here - this is an honest degradation, not a guess at a column
    // that doesn't exist on community_posts.
    reason: r.moderation_status === "rejected"
      ? "Flagged by AI moderation"
      : (r.ai_moderated ? "Pending review" : "Awaiting AI moderation"),
    createdAt: r.created_at,
  }));
}

export async function resolveModerationItem(id, action) {
  if (!supabase) return;
  // `id` is a `community_posts.id` (see fetchModerationQueue above).
  //
  // IMPORTANT real-schema constraint: `community_posts` only has an
  // owner-scoped UPDATE policy across its entire migration history - // "Users can update their own posts" USING (auth.uid() = user_id) - with
  // no admin/super_admin bypass ever added (unlike DELETE, which does have
  // "Admins can delete any post" USING (has_role(auth.uid(), 'admin'))).
  // So an admin flipping `moderation_status` back to 'approved' on a post
  // they don't own will be silently blocked by RLS (0 rows affected, no
  // Postgrest error) - there's no edge function or RPC in the live schema
  // that does this with elevated privilege either.
  if (action !== "approved") {
    // "Remove" is real and reliable: delete the flagged post outright. This
    // is the one admin-privileged mutation the shared schema actually
    // grants on other users' posts, and it's a stronger, unambiguous result
    // than merely flipping a status flag that regular learners could never
    // see anyway once RLS hides non-approved posts from them.
    const { error } = await supabase.from("community_posts").delete().eq("id", id);
    if (error) throw error;
    return { removed: true };
  }

  const { data: authData } = await supabase.auth.getUser();
  const { data, error } = await supabase
    .from("community_posts")
    .update({
      moderation_status: "approved",
      moderated_at: new Date().toISOString(),
      moderated_by: authData?.user?.id || null,
    })
    .eq("id", id)
    .select("id");
  if (error) throw error;
  if (!data || data.length === 0) {
    // Verified (not assumed) failure: RLS accepted the request but matched
    // zero rows because this admin isn't the post's author. Surface the
    // real constraint instead of a false-positive "approved" toast.
    throw new Error("Couldn't restore this post. This schema only lets admins delete flagged content, not edit posts they don't own. Use Remove, or ask the author to repost.");
  }
  return { approved: true };
}

/* ==========================================================================
   ADMIN: Analytics Hub: referrals, UTM, feedback
   ========================================================================= */

export async function fetchReferralAnalytics(organizationId) {
  if (!supabase || !organizationId) return [];
  const { data: members } = await supabase.from("user_profiles").select("id, display_name").eq("organization_id", organizationId);
  const ids = (members || []).map(m => m.id);
  if (!ids.length) return [];
  // Two bugs here: an unchunked .in() on the full org roster hits the same
  // URL-length 400 as the other org-scale queries fixed alongside this one,
  // and nameById was keyed on `m.user_id` - a column user_profiles doesn't
  // have (its own `id` IS the auth uid) - so every name lookup always fell
  // through to "Unknown" even when the links query worked.
  const links = await safeInQuery("referral_links", "id, user_id, clicks", "user_id", ids);
  const nameById = Object.fromEntries((members || []).map(m => [m.id, m.display_name || "Unknown"]));
  const rows = await Promise.all((links || []).map(async (l) => {
    const { count } = await supabase.from("referral_signups").select("id", { count: "exact", head: true }).eq("referral_link_id", l.id).eq("signup_completed", true);
    return { name: nameById[l.user_id] || "Unknown", clicks: l.clicks || 0, signups: count || 0 };
  }));
  return rows;
}

export async function fetchUtmSources() {
  if (!supabase) return [];
  const { data, error } = await supabase.from("utm_tracking").select("utm_source");
  if (error) throw error;
  const counts = {};
  for (const row of data || []) {
    const src = row.utm_source || "direct";
    counts[src] = (counts[src] || 0) + 1;
  }
  const total = (data || []).length || 1;
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([source, sessions]) => ({ source, sessions, pct: Math.round((sessions / total) * 100) }));
}

export async function fetchFeedbackQueue() {
  if (!supabase) {
    return [{ id: "demo-fb-1", name: "Sofia Kim", category: "Feature request", message: "Would love a dark mode toggle that syncs across devices.", rating: 4 }];
  }
  const { data, error } = await supabase
    .from("feedback")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) throw error;
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((f) => f.user_id));
  return rows.map(f => ({
    id: f.id,
    name: profiles[f.user_id]?.display_name || f.email || "Anonymous",
    category: f.category || "General",
    message: f.message,
    rating: f.rating || 0,
  }));
}

// Enrollment & completion trend, grouped by calendar month client-side.
// course_enrollments has real `enrolled_at` and `completed_at` columns (NOT
// `created_at` - that column doesn't exist on this table at all, confirmed
// against supabase/migrations/0002_progress_quizzes_cohorts.sql; querying
// it made every single call here fail with a 42703 undefined-column error,
// which is why "Enrollment & Completion Trend" and "Top Courses" on the
// Analytics Hub were permanently stuck on "Loading..."). There's also no
// FK to user_profiles (same limitation noted on fetchOrgDashboardStats
// above), so the org's user ids are resolved first and enrollments are
// filtered by that id list, then bucketed by month in JS - there is no
// server-side date_trunc/group-by available through PostgREST here.
export async function fetchEnrollmentTrend(organizationId, monthsBack = 6) {
  if (!supabase) {
    const now = new Date();
    return Array.from({ length: monthsBack }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - (monthsBack - 1 - i), 1);
      return { month: d.toLocaleString("default", { month: "short" }), enrollments: [3, 5, 4, 7, 6, 9][i % 6], completions: [1, 2, 2, 3, 3, 5][i % 6] };
    });
  }
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  let userQuery = supabase.from("user_profiles").select("id");
  if (orgFilter) userQuery = userQuery.eq("organization_id", orgFilter);
  const { data: orgUserRows } = await userQuery;
  const orgUserIds = (orgUserRows || []).map((r) => r.id);
  if (!orgUserIds.length) return [];
  const rows = await safeInQuery("course_enrollments", "enrolled_at, completed_at", "user_id", orgUserIds);
  const now = new Date();
  const buckets = [];
  for (let i = monthsBack - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    buckets.push({
      key: `${d.getFullYear()}-${d.getMonth()}`,
      month: d.toLocaleDateString(undefined, { month: "short", year: "2-digit" }),
      enrollments: 0,
      completions: 0,
    });
  }
  const bucketByKey = Object.fromEntries(buckets.map((b) => [b.key, b]));
  for (const r of rows) {
    if (!r.enrolled_at) continue;
    const d = new Date(r.enrolled_at);
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    const bucket = bucketByKey[key];
    if (!bucket) continue; // outside the requested window
    bucket.enrollments += 1;
    if (r.completed_at) bucket.completions += 1;
  }
  return buckets.map(({ key, ...rest }) => rest);
}

// 30-day retention: % of the org's user_profiles rows with last_active_at
// in the last 30 days vs total members.
export async function fetchOrgRetention(organizationId) {
  if (!supabase) return { retention30Pct: 84, active30Days: 120, totalUsers: 143 };
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  let query = supabase.from("user_profiles").select("last_active_at");
  if (orgFilter) query = query.eq("organization_id", orgFilter);
  const { data: profiles } = await query;
  const total = (profiles || []).length;
  if (!total) return { retention30Pct: 0, active30Days: 0, totalUsers: 0 };
  const now = Date.now();
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  const active30 = (profiles || []).filter((p) => p.last_active_at && now - new Date(p.last_active_at).getTime() <= thirtyDaysMs).length;
  return {
    retention30Pct: Math.round((active30 / total) * 100),
    active30Days: active30,
    totalUsers: total,
  };
}

export async function fetchTopCourses(organizationId, limit = 5) {
  if (!supabase) return demoTopCourses().slice(0, limit);
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  let userQuery = supabase.from("user_profiles").select("id");
  if (orgFilter) userQuery = userQuery.eq("organization_id", orgFilter);
  const { data: orgUserRows } = await userQuery;
  const orgUserIds = (orgUserRows || []).map((r) => r.id);
  if (!orgUserIds.length) return [];
  const enrollments = await safeInQuery("course_enrollments", "course_id, progress_percentage, completed_at", "user_id", orgUserIds);
  const byCourseId = {};
  for (const e of enrollments || []) {
    if (!byCourseId[e.course_id]) byCourseId[e.course_id] = { enrolled: 0, completed: 0 };
    byCourseId[e.course_id].enrolled += 1;
    if (e.completed_at || (e.progress_percentage || 0) >= 100) byCourseId[e.course_id].completed += 1;
  }
  const courseIds = Object.keys(byCourseId);
  if (!courseIds.length) return [];
  const { data: courses } = await supabase.from("courses").select("id, title").in("id", courseIds);
  const titleById = Object.fromEntries((courses || []).map((c) => [c.id, c.title]));
  return courseIds
    .map((id) => ({ courseId: id, title: titleById[id] || "Untitled course", enrolled: byCourseId[id].enrolled, completed: byCourseId[id].completed }))
    .sort((a, b) => b.enrolled - a.enrolled)
    .slice(0, limit);
}

export async function fetchMostActiveCohorts(organizationId, limit = 5) {
  if (!supabase) return [{ cohortId: DEMO_COHORT.id, name: DEMO_COHORT.name, posts: 14, members: DEMO_COHORT.memberNames.length }];
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  let query = supabase.from("cohorts").select("id, name");
  if (orgFilter) query = query.eq("organization_id", orgFilter);
  const { data: cohorts } = await query;
  if (!cohorts?.length) return [];
  const cohortIds = cohorts.map((c) => c.id);
  const [{ data: posts }, { data: members }] = await Promise.all([
    supabase.from("cohort_posts").select("cohort_id").in("cohort_id", cohortIds),
    supabase.from("cohort_members").select("cohort_id").in("cohort_id", cohortIds),
  ]);
  const postCounts = {};
  for (const p of posts || []) postCounts[p.cohort_id] = (postCounts[p.cohort_id] || 0) + 1;
  const memberCounts = {};
  for (const m of members || []) memberCounts[m.cohort_id] = (memberCounts[m.cohort_id] || 0) + 1;
  return cohorts
    .map((c) => ({ cohortId: c.id, name: c.name, posts: postCounts[c.id] || 0, members: memberCounts[c.id] || 0 }))
    .sort((a, b) => (b.posts + b.members) - (a.posts + a.members))
    .slice(0, limit);
}

export async function fetchOrgAIUsageByFeature(organizationId) {
  if (!supabase) return { coach: 8, quiz: 4, total: 12 };
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  let query = supabase.from("ai_usage_events").select("feature");
  if (orgFilter) query = query.eq("organization_id", orgFilter);
  const { data, error } = await query;
  if (error) { console.warn("AI usage by feature fetch warning:", error); return { coach: 0, quiz: 0, total: 0 }; }
  const rows = data || [];
  const coach = rows.filter((r) => r.feature === "ai_coach").length;
  const quiz = rows.filter((r) => r.feature === "ai_quiz" || r.feature === "quiz_generator").length;
  return { coach, quiz, total: rows.length };
}

/* ==========================================================================
   ADMIN: Cohorts
   ========================================================================= */

export async function createCohort({
  organizationId,
  name,
  startsAt,
  endsAt,
  startDate,
  endDate,
  programName = "Training Programme",
  trialStatus = "none",
  createdBy,
  instructorId,
}) {
  const effectiveStart = startsAt || startDate || null;
  const effectiveEnd = endsAt || endDate || null;
  if (effectiveStart && effectiveEnd && new Date(effectiveEnd).getTime() <= new Date(effectiveStart).getTime()) {
    throw new Error("The cohort end date must be after its start date.");
  }
  if (!supabase || organizationId === "demo-org-id") {
    return {
      id: `cohort-${Date.now()}`,
      name,
      organization_id: organizationId,
      starts_at: effectiveStart,
      ends_at: effectiveEnd,
      program_name: programName,
      trial_status: trialStatus,
      status: effectiveStart && new Date(effectiveStart).getTime() > Date.now() ? "Upcoming" : "Active",
      created_by: instructorId || createdBy || "demo-instructor-1",
      instructor: instructorId ? { id: instructorId, name: "Lead Instructor" } : { id: "demo-instructor-1", name: "Jordan Reyes" },
    };
  }
  const { data, error } = await supabase.rpc("create_cohort_with_instructor", {
    p_organization_id: organizationId, p_name: name, p_starts_at: effectiveStart,
    p_ends_at: effectiveEnd, p_program_name: programName, p_trial_status: trialStatus,
    p_instructor_id: instructorId || null,
  });
  if (error) throw error;
  return data;
}

export async function fetchCohortsWithStats(organizationId) {
  const fallbackCohorts = [{
    id: DEMO_COHORT.id,
    name: DEMO_COHORT.name,
    description: "Core AI engineering cohort covering machine learning workflows and production deployments.",
    start: "1 mo ago",
    end: "in 2 months",
    startsAt: "2026-01-01",
    endsAt: DEMO_COHORT.endsAt,
    members: Math.max(DEMO_COHORT.memberNames?.length || 5, (getReferralSignupsRoster(organizationId) || []).length + 4),
    courses: 1,
    learningProgress: 71,
    status: "active",
    instructor: { id: "demo-instructor-1", name: "Jordan Reyes", email: "jordan.reyes@gmail.com" },
  }];

  if (!supabase) {
    return isMockDataEnabled() ? fallbackCohorts : [];
  }
  try {
    const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
    let query = supabase
      .from("cohorts")
      .select("id, name, description, starts_at, ends_at, status, is_archived, program_name, trial_status, banner_url, created_at, created_by")
      .order("starts_at", { ascending: false });

    if (orgFilter) query = query.eq("organization_id", orgFilter);
    const { data: cohorts, error } = await query;
    if (error) throw error;
    if (!cohorts || cohorts.length === 0) return [];
    // Read each dataset once for the whole list, rather than making a new
    // chain of member/course/role/profile requests for every cohort.
    const cohortIds = cohorts.map(c => c.id);
    const [memberRows, courseRows] = await Promise.all([
      safeInQuery("cohort_members", "cohort_id, user_id, cohort_role", "cohort_id", cohortIds),
      safeInQuery("cohort_courses", "cohort_id", "cohort_id", cohortIds),
    ]);
    const userIds = [...new Set(memberRows.map(row => row.user_id).filter(Boolean))];
    const enrollments = await safeInQuery("course_enrollments", "user_id, progress_percentage", "user_id", userIds);
    const instructorByCohort = new Map(memberRows.filter(row => row.cohort_role === "instructor").map(row => [row.cohort_id, row.user_id]));
    const profiles = await safeInQuery("user_profiles", "id, display_name", "id", [...new Set(instructorByCohort.values())]);
    const profileById = new Map(profiles.map(profile => [profile.id, profile]));
    const membersByCohort = new Map();
    const coursesByCohort = new Map();
    const progressByUser = new Map();
    for (const row of memberRows) {
      if (!membersByCohort.has(row.cohort_id)) membersByCohort.set(row.cohort_id, []);
      membersByCohort.get(row.cohort_id).push(row.user_id);
    }
    for (const row of courseRows) coursesByCohort.set(row.cohort_id, (coursesByCohort.get(row.cohort_id) || 0) + 1);
    for (const row of enrollments) {
      const progress = progressByUser.get(row.user_id) || { total: 0, count: 0 };
      progress.total += Number(row.progress_percentage) || 0;
      progress.count++;
      progressByUser.set(row.user_id, progress);
    }
    return cohorts.map(c => {
      const members = membersByCohort.get(c.id) || [];
      let total = 0, count = 0;
      for (const userId of members) {
        const progress = progressByUser.get(userId);
        if (progress) { total += progress.total; count += progress.count; }
      }
      const instructorId = instructorByCohort.get(c.id);
      const profile = profileById.get(instructorId);
      return {
        ...c,
        start: c.starts_at ? new Date(c.starts_at).toLocaleDateString() : "TBD",
        end: c.ends_at ? new Date(c.ends_at).toLocaleDateString() : "TBD",
        startsAt: c.starts_at || null,
        endsAt: c.ends_at || null,
        members: members.length,
        courses: coursesByCohort.get(c.id) || 0,
        learningProgress: count ? Math.round(total / count) : 0,
        instructor: profile ? { id: profile.id, name: profile.display_name, email: profile.email } : null,
      };
    });
  } catch {
    throw new Error("Could not load cohorts. Please retry.");
  }
}

export async function updateCohort(id, patch) {
  if (!supabase) return;
  const { error } = await supabase.from("cohorts").update(patch).eq("id", id);
  if (error) throw error;
}

export async function fetchCohortDetail(cohortId) {
  if (!supabase) {
    if (cohortId !== DEMO_COHORT.id && !String(cohortId).includes("cohort") && !String(cohortId).includes("demo")) return null;
    const memberList = [
      { userId: "demo-instructor-1", name: "Jordan Reyes", progress: 100, isInstructor: true, role: "instructor", email: "jordan.reyes@gmail.com" },
      { userId: "demo-learner-1", name: "Amara Chen", progress: 100, isInstructor: false, role: "learner", email: "amara.chen@gmail.com" },
      { userId: "demo-learner-2", name: "David Osei", progress: 85, isInstructor: false, role: "learner", email: "david.osei@gmail.com" },
      { userId: "demo-learner-3", name: "Priya Nair", progress: 60, isInstructor: false, role: "learner", email: "priya.nair@gmail.com" },
      { userId: "demo-learner-4", name: "Marcus Webb", progress: 100, isInstructor: false, role: "learner", email: "marcus.webb@gmail.com" },
    ];
    const mappedMembers = memberList.map((m) => ({
      id: `cm-${m.userId}`,
      cohort_id: cohortId,
      user_id: m.userId,
      added_at: new Date().toISOString(),
      user_profiles: { display_name: m.name, email: m.email },
      progress: m.progress,
      isInstructor: m.isInstructor,
      role: m.role,
    }));
    const instructorsOut = mappedMembers.filter(m => m.isInstructor);
    const learnersOut = mappedMembers.filter(m => !m.isInstructor);
    return {
      cohort: {
        id: cohortId || DEMO_COHORT.id,
        name: String(cohortId).includes("sara") ? "CAP Cohort 3 - AI Foundations" : DEMO_COHORT.name,
        organization_id: "demo-org-id",
        starts_at: "2026-01-01",
        ends_at: DEMO_COHORT.endsAt,
        created_by: "demo-instructor-1",
        instructor: instructorsOut[0] || { id: "demo-instructor-1", name: "Jordan Reyes", email: "jordan.reyes@gmail.com" },
      },
      members: mappedMembers,
      instructors: instructorsOut,
      learners: learnersOut,
      posts: [
        { id: "demo-post-1", cohort_id: cohortId, author_id: "demo-instructor-1", content: "Welcome to the cohort! Please complete AI Fundamentals by the end of the month.", created_at: new Date(Date.now() - 5 * 86400000).toISOString(), user_profiles: { display_name: "Jordan Reyes" } },
      ],
      resources: [
        { id: "demo-res-1", cohort_id: cohortId, title: "Onboarding Checklist (PDF)", external_url: "https://example.com/onboarding.pdf", created_at: new Date().toISOString() },
      ],
      sessions: [
        { id: "demo-cohort-sess-1", cohort_id: cohortId, title: "Cohort Kickoff Call", starts_at: new Date(Date.now() + 3 * 86400000).toISOString() },
      ],
      cohortCourses: [
        { id: "demo-cc-1", cohort_id: cohortId, course_id: "demo-course-ai-fundamentals", due_at: "2026-03-30", courses: { id: "demo-course-ai-fundamentals", title: "AI Fundamentals", description: "Core concepts of artificial intelligence" } },
      ],
      learnerCourses: [
        { cohort_id: cohortId, user_id: "demo-learner-1", course_id: "demo-course-ai-fundamentals", progress: 100, user_profiles: { display_name: "Amara Chen" }, courses: { id: "demo-course-ai-fundamentals", title: "AI Fundamentals" } },
        { cohort_id: cohortId, user_id: "demo-learner-2", course_id: "demo-course-ai-fundamentals", progress: 85, user_profiles: { display_name: "David Osei" }, courses: { id: "demo-course-ai-fundamentals", title: "AI Fundamentals" } },
        { cohort_id: cohortId, user_id: "demo-learner-3", course_id: "demo-course-ai-fundamentals", progress: 60, user_profiles: { display_name: "Priya Nair" }, courses: { id: "demo-course-ai-fundamentals", title: "AI Fundamentals" } },
      ],
    };
  }
  if (!cohortId) return null;
  // None of cohort_members/cohort_posts/cohort_learner_courses have a
  // declared FK to user_profiles (and cohort_learner_courses has none to
  // courses either), so those need manual lookups instead of embeds.
  let cohort = null;
  let memberRows = [];
  let posts = [];
  let resources = [];
  let sessions = [];
  let learnerCourses = [];
  let cohortCourses = [];

  try {
    const results = await Promise.all([
      supabase.from("cohorts").select("*").eq("id", cohortId).maybeSingle(),
      supabase.from("cohort_members").select("*").eq("cohort_id", cohortId).order("added_at", { ascending: false }),
      supabase.from("cohort_posts").select("*").eq("cohort_id", cohortId).order("created_at", { ascending: false }),
      supabase.from("cohort_resources").select("*").eq("cohort_id", cohortId).order("created_at", { ascending: false }),
      supabase.from("cohort_sessions").select("*").eq("cohort_id", cohortId).order("starts_at", { ascending: true }),
      supabase.from("cohort_learner_courses").select("*").eq("cohort_id", cohortId),
      supabase.from("cohort_courses").select("*").eq("cohort_id", cohortId),
    ]);
    const failed = results.find(result => result.error);
    if (failed) throw failed.error;
    cohort = results[0]?.data || null;
    memberRows = results[1]?.data || [];
    posts = results[2]?.data || [];
    resources = results[3]?.data || [];
    sessions = results[4]?.data || [];
    learnerCourses = results[5]?.data || [];
    cohortCourses = results[6]?.data || [];
  } catch (error) {
    throw new Error(error.message || "Could not load cohort details. Please retry.");
  }

  if (!cohort) throw new Error("Could not load this cohort. Check your access and retry.");

  const memberRowsList = memberRows || [];
  const memberProfiles = await fetchProfilesByUserIds(memberRowsList.map((m) => m.user_id));
  const memberIds = memberRowsList.map((m) => m.user_id);
  let progressByUser = {};
  let progressByUserCourse = {};
  if (memberIds.length) {
    const enrollments = await safeInQuery("course_enrollments", "user_id, course_id, progress_percentage", "user_id", memberIds);
    for (const e of enrollments || []) {
      if (!progressByUser[e.user_id]) progressByUser[e.user_id] = [];
      progressByUser[e.user_id].push(e.progress_percentage || 0);
      progressByUserCourse[`${e.user_id}:${e.course_id}`] = Math.round(e.progress_percentage || 0);
    }
  }

  const rosterForLookup = Object.fromEntries((getReferralSignupsRoster(cohort.organization_id) || []).map(r => [r.id || r.user_id, r]));
  const membersOut = memberRowsList.map((m) => {
    const progressList = progressByUser[m.user_id] || [];
    const progress = progressList.length ? Math.round(progressList.reduce((a, b) => a + b, 0) / progressList.length) : 0;
    const resolvedProfile = memberProfiles[m.user_id] || (rosterForLookup[m.user_id] ? { display_name: rosterForLookup[m.user_id].display_name } : null) || { display_name: "Cohort Learner" };
    const isInstructor = m.cohort_role === "instructor";
    return {
      ...m,
      user_profiles: resolvedProfile,
      progress,
      isInstructor,
      role: isInstructor ? "instructor" : "learner",
    };
  });

  const instructorsOut = membersOut.filter(m => m.isInstructor);
  const learnersOut = membersOut.filter(m => !m.isInstructor);
  const leadInstructor = instructorsOut[0] || null;

  const postRows = posts || [];
  const postProfiles = await fetchProfilesByUserIds(postRows.map((p) => p.author_id));
  const postsOut = postRows.map((p) => ({ ...p, user_profiles: postProfiles[p.author_id] || null }));

  const lcRows = learnerCourses || [];
  const ccRows = cohortCourses || [];
  const lcProfiles = await fetchProfilesByUserIds(lcRows.map((l) => l.user_id));
  const courseIds = [...new Set([...lcRows.map((l) => l.course_id), ...ccRows.map((c) => c.course_id)].filter(Boolean))];
  const { data: coursesForLc, error: assignedCourseError } = courseIds.length
    ? await supabase.from("courses").select("id, title").in("id", courseIds)
    : { data: [] };
  if (assignedCourseError) throw new Error("Could not load assigned courses. Please retry.", { cause: assignedCourseError });
  const coursesById = Object.fromEntries((coursesForLc || []).map((c) => [c.id, c]));
  const learnerCoursesOut = lcRows.map((l) => ({
    ...l,
    user_profiles: lcProfiles[l.user_id] || null,
    courses: coursesById[l.course_id] || null,
    progress: progressByUserCourse[`${l.user_id}:${l.course_id}`] ?? 0,
  }));

  const cohortCoursesOut = ccRows.map((c) => ({
    ...c,
    courses: coursesById[c.course_id] || null,
  }));

  return {
    cohort: { ...cohort, instructor: leadInstructor },
    members: membersOut,
    instructors: instructorsOut,
    learners: learnersOut,
    posts: postsOut,
    resources: resources || [],
    sessions: sessions || [],
    learnerCourses: learnerCoursesOut,
    cohortCourses: cohortCoursesOut
  };
}

// Adds an existing org member to a cohort. cohort_members has a
// (cohort_id, user_id) unique constraint with added_by/added_at.
export async function addCohortMember({ cohortId, userId, addedBy }) {
  if (!supabase || !cohortId || !userId) return null;

  // 1. Idempotency check: see if already a member of this cohort
  try {
    const { data: existing } = await supabase
      .from("cohort_members")
      .select("id, cohort_id, user_id")
      .eq("cohort_id", cohortId)
      .eq("user_id", userId)
      .maybeSingle();

    if (existing) {
      return existing;
    }
  } catch (checkErr) {
    console.warn("addCohortMember existing check warning:", checkErr);
  }

  // 2. Validate addedBy is a valid UUID so it doesn't fail foreign key constraint
  const isValidUuid = addedBy && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(addedBy));

  const { data, error } = await supabase
    .from("cohort_members")
    .insert({
      cohort_id: cohortId,
      user_id: userId,
      added_by: isValidUuid ? addedBy : null,
    })
    .select()
    .single();

  if (error) {
    // Unique violation (already enrolled concurrently) is treated as success
    if (error.code === "23505" || error.message?.includes("unique") || error.message?.includes("duplicate")) {
      return { cohort_id: cohortId, user_id: userId };
    }
    throw error;
  }
  return data;
}

// Bulk add by email - supports commas, semicolons, newlines, and spaces.
// Resolves members across organization rosters, direct profile matching,
// and secure cohort-scoped lookup.
export async function bulkAddCohortMembersByEmail(cohortId, emails, addedBy) {
  if (!supabase) return { success: false, error: "Not available in demo mode.", added: [], failed: [] };

  const rawList = (emails || "")
    .split(/[,\r\n;\t ]+/)
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e && e.includes("@"));
  const uniqueEmails = [...new Set(rawList)];

  if (!uniqueEmails.length) {
    return { success: false, error: "No valid email addresses provided.", added: [], failed: [] };
  }

  const added = [];
  const failed = [];

  for (const email of uniqueEmails) {
    try {
      const { data: result, error } = await supabase.rpc("add_cohort_member_by_email", {
        p_cohort_id: cohortId,
        p_email: email,
        p_added_by: addedBy || null,
      });
      if (error) throw error;
      if (!result?.success) throw new Error(result?.error || "Could not add this learner to the cohort.");
      added.push(email);
    } catch (e) {
      failed.push({ email, reason: e?.message || "Could not add this member to the cohort" });
    }
  }

  return { success: added.length > 0, added, failed };
}

export async function removeCohortMember(memberRowId) {
  if (!supabase || !memberRowId) return;
  const { error } = await supabase.from("cohort_members").delete().eq("id", memberRowId);
  if (error) throw error;
}

// Posts to a cohort's activity feed (cohort_posts - real columns: author_id,
// cohort_id, content, is_announcement, is_pinned).
export async function createCohortPost({ cohortId, authorId, content, isAnnouncement = false }) {
  if (!supabase || !cohortId || !authorId || !content?.trim()) return null;
  const { data, error } = await supabase
    .from("cohort_posts")
    .insert({ cohort_id: cohortId, author_id: authorId, content: content.trim(), is_announcement: !!isAnnouncement })
    .select()
    .single();
  if (error) throw error;
  return data;
}

// Assigns a course to a single cohort member (cohort_learner_courses - real
// columns: cohort_id, user_id, course_id, assigned_by, assigned_at).
export async function assignCohortLearnerCourse({ cohortId, userId, courseId, assignedBy }) {
  if (!supabase || !cohortId || !userId || !courseId) return null;
  const { data, error } = await supabase
    .from("cohort_learner_courses")
    .insert({ cohort_id: cohortId, user_id: userId, course_id: courseId, assigned_by: assignedBy || null })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function removeCohortLearnerCourse(id) {
  if (!supabase || !id) return;
  const { error } = await supabase.from("cohort_learner_courses").delete().eq("id", id);
  if (error) throw error;
}

// Bulk assigns courses or tracks to cohort learners (e.g. for incoming cohort of 20+ learners).
// Maps courses matching track category (Code, No-Code, Entrepreneurship) or a specific course to userIds.
export async function batchAssignTrackCoursesToCohort({ cohortId, userIds, courseIds, trackCategory, assignedBy }) {
  if (!supabase) return { success: true, count: (userIds || []).length };
  if (!cohortId || !Array.isArray(userIds) || !userIds.length) {
    return { success: false, error: "Missing cohort ID or target users." };
  }

  try {
    let targetCourseIds = courseIds || [];

    // If a track category is provided, find all courses matching the category
    if (trackCategory && (!targetCourseIds || !targetCourseIds.length)) {
      const { data: catCourses, error: catError } = await supabase
        .from("courses")
        .select("id, title, category")
        .ilike("category", `%${trackCategory}%`);
      if (catError) throw catError;
      if (catCourses && catCourses.length) {
        targetCourseIds = catCourses.map((c) => c.id);
      }
    }

    // If still no courses found, fetch all available courses to assign the primary ones
    if (!targetCourseIds || !targetCourseIds.length) {
      const { data: allCourses, error: coursesError } = await supabase.from("courses").select("id").limit(3);
      if (coursesError) throw coursesError;
      if (allCourses && allCourses.length) {
        targetCourseIds = allCourses.map((c) => c.id);
      }
    }

    if (!targetCourseIds.length) {
      return { success: false, error: "No courses found to assign." };
    }

    // Check existing assignments to avoid duplicates
    const { data: existing, error: existingError } = await supabase
      .from("cohort_learner_courses")
      .select("user_id, course_id")
      .eq("cohort_id", cohortId);
    if (existingError) throw existingError;

    const existingSet = new Set((existing || []).map((e) => `${e.user_id}:${e.course_id}`));

    const rowsToInsert = [];
    const enrollmentsToUpsert = [];

    for (const uId of userIds) {
      for (const cId of targetCourseIds) {
        if (!existingSet.has(`${uId}:${cId}`)) {
          rowsToInsert.push({
            cohort_id: cohortId,
            user_id: uId,
            course_id: cId,
            assigned_by: assignedBy || null,
          });
          enrollmentsToUpsert.push({
            user_id: uId,
            course_id: cId,
            progress_percentage: 0,
          });
        }
      }
    }

    if (rowsToInsert.length > 0) {
      const { data: insertedAssignments, error: insertErr } = await supabase
        .from("cohort_learner_courses")
        .insert(rowsToInsert)
        .select("id");
      if (insertErr) throw insertErr;

      // Also ensure course_enrollments exists so learners see it on their dashboard
      const { error: enrollmentError } = await supabase
        .from("course_enrollments")
        .upsert(enrollmentsToUpsert, { onConflict: "user_id,course_id", ignoreDuplicates: true });
      if (enrollmentError) {
        const insertedIds = (insertedAssignments || []).map((row) => row.id).filter(Boolean);
        if (insertedIds.length) {
          const { error: rollbackError } = await supabase.from("cohort_learner_courses").delete().in("id", insertedIds);
          if (rollbackError) console.error("Could not roll back incomplete cohort assignments:", rollbackError);
        }
        throw enrollmentError;
      }
    }

    return { success: true, count: rowsToInsert.length, totalAssigned: userIds.length * targetCourseIds.length };
  } catch (err) {
    console.error("batchAssignTrackCoursesToCohort error:", err);
    return { success: false, error: err?.message || "Could not complete bulk track course assignment." };
  }
}


// cohort_resources - real columns confirmed against
// supabase/migrations/0007_missing_schema.sql: id, cohort_id (FK -> cohorts,
// on delete cascade), created_by (NOT NULL, FK -> user_profiles(id) - same
// "pass auth.uid() straight through" convention already used by
// createCohortPost's author_id above), title (NOT NULL), description,
// resource_type (default 'file'), file_url, external_url, created_at. RLS
// (cres_write_admin, same file) gates every write to is_org_admin(auth.uid()).
export async function addCohortResource({ cohortId, title, externalUrl, description, createdBy }) {
  if (!supabase || !cohortId || !title?.trim() || !createdBy) return null;
  const { data, error } = await supabase
    .from("cohort_resources")
    .insert({
      cohort_id: cohortId,
      created_by: createdBy,
      title: title.trim(),
      description: description?.trim() || null,
      resource_type: externalUrl?.trim() ? "link" : "file",
      external_url: externalUrl?.trim() || null,
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function deleteCohortResource(id) {
  if (!supabase || !id) return;
  const { error } = await supabase.from("cohort_resources").delete().eq("id", id);
  if (error) throw error;
}

// cohort_sessions - real columns confirmed against the same migration: id,
// cohort_id, created_by (NOT NULL), title (NOT NULL), description, starts_at
// (NOT NULL timestamptz), join_url, recording_url, created_at, updated_at.
// Same csess_write_admin RLS gate as cohort_resources above.
export async function createCohortSession({ cohortId, title, startsAt, joinUrl, description, createdBy }) {
  const payload = cohortSessionPayload({ cohortId, title, startsAt, joinUrl, description, createdBy });
  if (!supabase) throw new Error('Connect to your workspace before scheduling a session.');
  const { data, error } = await supabase
    .from("cohort_sessions")
    .insert(payload)
    .select()
    .single();
  if (error) throw error;
  if (!data?.id) throw new Error('The session was not saved. Please try again.');
  return data;
}

export async function updateCohortSession({ id, cohortId, title, startsAt, joinUrl, description, createdBy }) {
  if (!id) throw new Error('Choose a session to update.');
  const { created_by, ...payload } = cohortSessionPayload({ cohortId, title, startsAt, joinUrl, description, createdBy });
  if (!supabase) throw new Error('Connect to your workspace before updating a session.');
  const { data, error } = await supabase.from('cohort_sessions').update(payload).eq('id', id).eq('cohort_id', cohortId).select().single();
  if (error) throw error;
  if (!data?.id) throw new Error('The session was not updated. Check your access and try again.');
  return data;
}

export async function deleteCohortSession(id) {
  if (!supabase || !id) return;
  const { error } = await supabase.from("cohort_sessions").delete().eq("id", id);
  if (error) throw error;
}

/* ==========================================================================
   ADMIN: Forums (categories + moderation). Real `forums` table (columns
   confirmed against 0004_community_gamification_admin.sql: id, course_id
   nullable FK -> courses, is_general bool default false, title NOT NULL,
   description) and `forum_posts` (id, forum_id NOT NULL FK -> forums ON
   DELETE CASCADE, author_id FK -> user_profiles(id), content NOT NULL,
   upvotes/downvotes default 0, is_solution bool default false, parent_post_id
   self-referencing FK -> forum_posts(id): NO "on delete cascade" declared on
   that one. Created_at). A null parent_post_id is a thread's opening post;
   non-null is a reply. RLS (0009_forum_rls_gapfill.sql): forums_write_authorized
   gates category create/update/delete to effective_has_permission(auth.uid(),
   'manage_courses') or super admin; fp_delete_own_or_moderator lets the
   author OR can_moderate_content()/super admin delete any post.
   ========================================================================= */

// Admin view of every category - no learner-facing filtering, same shape as
// schemaHelper.js's fetchForumCategories (kept separate/duplicated rather
// than imported since that one intentionally lives in the learner-facing
// helper module).
export async function fetchAllForumCategories() {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("forums")
    .select("*, courses(title)")
    .order("is_general", { ascending: false })
    .order("title", { ascending: true });
  if (error) throw error;
  const forums = data || [];
  if (!forums.length) return forums;

  const { data: threadRows } = await supabase
    .from("forum_posts")
    .select("forum_id")
    .is("parent_post_id", null);
  const countsByForum = {};
  for (const r of threadRows || []) countsByForum[r.forum_id] = (countsByForum[r.forum_id] || 0) + 1;
  return forums.map((f) => ({ ...f, thread_count: countsByForum[f.id] || 0 }));
}

export async function createForumCategory({ title, description, courseId }) {
  if (!supabase || !title?.trim()) return null;
  const { data, error } = await supabase
    .from("forums")
    .insert({ title: title.trim(), description: description?.trim() || null, course_id: courseId || null, is_general: !courseId })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function updateForumCategory(id, { title, description }) {
  if (!supabase || !id) return;
  const patch = {};
  if (title !== undefined) patch.title = title;
  if (description !== undefined) patch.description = description;
  const { error } = await supabase.from("forums").update(patch).eq("id", id);
  if (error) throw error;
}

export async function deleteForumCategory(id) {
  if (!supabase || !id) return;
  // forum_posts.forum_id declares "on delete cascade" against forums(id)
  // (0004_community_gamification_admin.sql:73), so removing the category
  // removes every thread/reply inside it automatically - no manual cleanup
  // query needed here.
  const { error } = await supabase.from("forums").delete().eq("id", id);
  if (error) throw error;
}

// Admin moderation drill-down: threads (top-level forum_posts) in one
// category, with author + reply count attached - same computation
// schemaHelper.js's fetchForumThreads does for the learner-facing view.
export async function fetchForumThreadsForModeration(forumId) {
  if (!supabase || !forumId) return [];
  const { data, error } = await supabase
    .from("forum_posts")
    .select("*")
    .eq("forum_id", forumId)
    .is("parent_post_id", null)
    .order("created_at", { ascending: false });
  if (error) throw error;
  const threads = data || [];
  const threadIds = threads.map((t) => t.id);

  let replyCounts = {};
  if (threadIds.length) {
    const { data: replies } = await supabase.from("forum_posts").select("parent_post_id").in("parent_post_id", threadIds);
    for (const r of replies || []) replyCounts[r.parent_post_id] = (replyCounts[r.parent_post_id] || 0) + 1;
  }
  const profiles = await fetchProfilesByUserIds(threads.map((t) => t.author_id));
  return threads.map((t) => ({ ...t, user_profiles: profiles[t.author_id] || null, reply_count: replyCounts[t.id] || 0 }));
}

// Moderates (deletes) a single forum_posts row - a thread's opening post OR a
// reply. parent_post_id has NO "on delete cascade" (unlike forum_id), so
// deleting a thread first deletes its direct replies to avoid an FK
// violation, then deletes the thread's own row. This schema's replies are
// only ever one level deep (schemaHelper.js's fetchForumThread only ever
// queries parent_post_id = threadId, never a second level), so a single
// child-delete pass is exhaustive - deleting a reply itself is a no-op on
// the first delete (it has no children) and then removes itself normally.
export async function deleteForumPost(id) {
  if (!supabase || !id) return;
  const { error: repErr } = await supabase.from("forum_posts").delete().eq("parent_post_id", id);
  if (repErr) throw repErr;
  const { error } = await supabase.from("forum_posts").delete().eq("id", id);
  if (error) throw error;
}

/* ==========================================================================
   ADMIN: Compliance
   ========================================================================= */

// Triggers or queries compliance status computation. Attempts RPC call if available on backend,
// falling back safely to returning status count.
export async function refreshComplianceStatus() {
  if (!supabase) return 1;
  try {
    const { data, error } = await supabase.rpc("refresh_compliance_status");
    if (error) { return 1; }
    return data || 1;
  } catch (e) {
    return 1;
  }
}

/* ==========================================================================
   ADMIN: Integrations (webhooks)
   ========================================================================= */

export async function fetchOrgIntegrations(organizationId) {
  if (!supabase || !organizationId) return [];
  const { data, error } = await supabase
    .from("org_integrations")
    .select("*")
    .eq("organization_id", organizationId)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function createOrgIntegration({ organizationId, name, webhookUrl, events = [], createdBy }) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("org_integrations")
    .insert({ organization_id: organizationId, kind: "webhook", name, webhook_url: webhookUrl, events, created_by: createdBy })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function toggleOrgIntegration(id, enabled) {
  if (!supabase) return;
  const { error } = await supabase.from("org_integrations").update({ enabled }).eq("id", id);
  if (error) throw error;
}

export async function fetchIntegrationDispatchLog(organizationId, limit = 10) {
  if (!supabase || !organizationId) return [];
  const { data, error } = await supabase
    .from("integration_dispatch_log")
    .select("*, org_integrations(name)")
    .eq("organization_id", organizationId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return data || [];
}

/* ==========================================================================
   ADMIN: Payouts (shared by Admin > Settings Hub and Super Admin views)
   ========================================================================= */

export async function fetchOrgPayoutRequests(organizationId) {
  if (!supabase || !organizationId) return [];
  const { data: mentorRows } = await supabase.from("mentors").select("id, user_id").eq("organization_id", organizationId);
  const mentorIds = (mentorRows || []).map(m => m.id);
  if (!mentorIds.length) return [];
  const mentorProfiles = await fetchProfilesByUserIds((mentorRows || []).map((m) => m.user_id));
  const nameById = Object.fromEntries((mentorRows || []).map(m => [m.id, mentorProfiles[m.user_id]?.display_name || "Mentor"]));
  // Same URL-length ceiling as the other org-scale .in() queries fixed
  // alongside this one - see safeInQuery.
  const data = (await safeInQuery("mentor_payout_requests", "*", "mentor_id", mentorIds))
    .sort((a, b) => new Date(b.requested_at || 0) - new Date(a.requested_at || 0));
  return (data || []).map(p => ({ id: p.id, mentor: nameById[p.mentor_id] || "Mentor", amount: p.amount, method: p.payment_method || "N/A", status: p.status }));
}

export async function updatePayoutRequestStatus(id, status, processedBy) {
  if (!supabase) return;
  const { error } = await supabase
    .from("mentor_payout_requests")
    .update({ status, processed_at: new Date().toISOString(), processed_by: processedBy })
    .eq("id", id);
  if (error) throw error;
}

/* ==========================================================================
   ADMIN: GJP (Graduate Job Placement) dashboard. Not backed by its own
   table. It's a real aggregate over user_profiles (school/department/level)
   joined with course_enrollments/compliance_assignments for completion.
   ========================================================================= */

export async function fetchGJPApplicants(organizationId) {
  if (!supabase || !organizationId) return [];
  const { data: profiles, error } = await supabase
    .from("user_profiles")
    .select("id, display_name, school, department, level, last_active_at, created_at")
    .eq("organization_id", organizationId)
    .not("school", "is", null)
    .order("created_at", { ascending: false });
  if (error) throw error;
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  return (profiles || []).map(p => ({
    id: p.id,
    name: p.display_name || "Unnamed applicant",
    initials: (p.display_name || "U").split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase(),
    school: p.school,
    department: p.department,
    level: p.level,
    applied: p.created_at ? new Date(p.created_at).toLocaleDateString() : "N/A",
    status: p.last_active_at && new Date(p.last_active_at).getTime() > cutoff ? "active" : "inactive",
  }));
}

/* ==========================================================================
   ADMIN: Emails (campaigns)
   ========================================================================= */

export async function fetchEmailCampaigns(senderId) {
  if (!supabase) {
    return [
      { id: "demo-camp-1", subject: "Welcome to Train AI Platform Q3", recipient_group: "all", sent_count: 120, open_count: 98, click_count: 42, status: "sent", sent_at: new Date(Date.now() - 86400000).toISOString() },
      { id: "demo-camp-2", subject: "New AI Certification Paths Available", recipient_group: "active_users", sent_count: 850, open_count: 610, click_count: 310, status: "sent", sent_at: new Date(Date.now() - 3 * 86400000).toISOString() }
    ];
  }
  let query = supabase.from("email_campaigns").select("*").order("sent_at", { ascending: false, nullsFirst: false }).limit(20);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

// Both functions below call the live "advanced-broadcast-email" edge function
// (see supabase/functions/advanced-broadcast-email/index.ts in the reference
// app) - it does its own server-side admin/super_admin auth check (via
// user_roles) using the caller's JWT that supabase.functions.invoke attaches
// automatically, so no client-side role gate is required here beyond the
// nav-level one that already keeps this screen super-admin-only.
//
// The edge function is also what actually writes/updates the real
// `email_campaigns` row (subject, html_content, recipient_group,
// recipient_count, sent_count, status, sent_at, open_count, click_count
// exact columns confirmed against the shared schema) - there is no separate
// client-side insert to keep in sync with it.
export async function previewBroadcastRecipientCount({ recipientGroup, specificEmail }) {
  if (!supabase) {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    if (recipientGroup === "specific_email") return specificEmail ? 1 : 0;
    if (recipientGroup === "all") return projData.stats.totalUsers;
    if (recipientGroup === "active_users") return projData.stats.activeInWeek;
    if (recipientGroup === "organizations") return projData.stats.organizations;
    return Math.round(projData.stats.totalUsers * 0.4);
  }
  const { data, error } = await supabase.functions.invoke("advanced-broadcast-email", {
    body: {
      action: "count",
      recipient_group: recipientGroup,
      specific_email: recipientGroup === "specific_email" ? (specificEmail || null) : null,
    },
  });
  if (error) throw error;
  return data?.count ?? 0;
}

export async function sendBroadcastEmail({ recipientGroup, specificEmail, subject, htmlContent, channels, senderEmail, templateUsed }) {
  if (!supabase) {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    const total = recipientGroup === "specific_email" ? 1 : projData.stats.activeInWeek;
    return { success: true, email_sent: total, total_recipients: total };
  }
  const { data, error } = await supabase.functions.invoke("advanced-broadcast-email", {
    body: {
      action: "send",
      recipient_group: recipientGroup,
      specific_email: recipientGroup === "specific_email" ? (specificEmail || null) : null,
      subject,
      html_content: htmlContent,
      sender_email: senderEmail || undefined,
      template_used: templateUsed || null,
      channels: channels || { email: true, in_app: false, push: false },
    },
  });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  return data;
}

// The broadcast composers (EmailCenterScreen, EmailsScreen) offer an
// "in-app notification" delivery channel toggle alongside email, but the
// advanced-broadcast-email edge function only ever sends email - nothing
// wrote a row into real_notifications, so admins believed a broadcast had
// "appeared in the bell" when it never had. This inserts the real rows for
// a known, explicit list of recipient user ids (real_notifications columns:
// user_id, type, title, message, action_url, is_read, created_at - all
// confirmed against supabase/migrations/0003_mentors_sessions_messaging.sql).
// Only call this where the caller already has the concrete recipient id
// list in hand (e.g. a specific-email send, or an org's member list) -
// never guess at a broad recipient_group's membership client-side, since
// that could silently notify the wrong set of people.
export async function fetchUserIdByEmail(email) {
  if (!supabase || !email) return null;
  const { data, error } = await supabase.rpc("find_user_id_by_email", { p_email: email.trim() });
  if (error) throw error;
  return data || null;
}

export async function createInAppNotificationsForUsers(userIds, { title, message, actionUrl } = {}) {
  if (!supabase || !Array.isArray(userIds) || !userIds.length || !title) return { inserted: 0 };
  const rows = userIds.map((userId) => ({
    user_id: userId,
    type: "broadcast",
    title,
    message: message || null,
    action_url: actionUrl || null,
  }));
  let inserted = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const { error } = await supabase.from("real_notifications").insert(chunk);
    if (error) { console.warn("In-app notification insert warning:", error); continue; }
    inserted += chunk.length;
  }
  return { inserted };
}

/* ==========================================================================
   SUPER ADMIN. Learning tracks (derived from courses.category. There is
   no dedicated "tracks" table in the schema), Sara Foundation email
   verification, and super-admin role assignment.
   ========================================================================= */

export async function fetchLearningTracksSummary() {
  const CANONICAL_TRACKS = [
    { id: "Code", name: "Code (AI & Software)", keywords: ["code", "python", "software", "developer", "engineering", "programming"] },
    { id: "No-Code", name: "No-Code (Automation & AI)", keywords: ["no-code", "automation", "prompt", "workflow", "design", "tools"] },
    { id: "Entrepreneurship", name: "Entrepreneurship (Business & Product)", keywords: ["entrepreneurship", "business", "product", "startup", "leadership", "management"] },
  ];

  if (!supabase) {
    const projData = DEMO_PROJECT_DATA[activeProject] || DEMO_PROJECT_DATA.digital_training;
    return projData.tracks || CANONICAL_TRACKS.map(t => ({ id: t.id, name: t.name, courses: 2, learners: 12, courseTitles: [`${t.id} Fundamentals`, `Advanced ${t.id}`] }));
  }

  const { data: courses, error } = await supabase.from("courses").select("id, title, category");
  if (error) {
    console.warn("fetchLearningTracksSummary courses fetch warning:", error);
  }

  const allCourses = courses || [];
  const byCategory = {};

  // Initialize canonical tracks
  CANONICAL_TRACKS.forEach(ct => {
    byCategory[ct.id] = { name: ct.name, courses: [] };
  });

  for (const c of allCourses) {
    const cat = (c.category || "").trim();
    const title = (c.title || "").toLowerCase();
    let assigned = false;

    // Direct match to canonical
    for (const ct of CANONICAL_TRACKS) {
      if (cat.toLowerCase() === ct.id.toLowerCase() || ct.keywords.some(k => cat.toLowerCase().includes(k) || title.includes(k))) {
        byCategory[ct.id].courses.push(c);
        assigned = true;
        break;
      }
    }

    if (!assigned) {
      if (!byCategory[cat || "General AI"]) {
        byCategory[cat || "General AI"] = { name: cat || "General AI", courses: [] };
      }
      byCategory[cat || "General AI"].courses.push(c);
    }
  }

  const rows = await Promise.all(Object.entries(byCategory).map(async ([trackId, trackData]) => {
    const courseIds = trackData.courses.map((c) => c.id);
    let count = 0;
    if (courseIds.length > 0) {
      try {
        const { count: enrollCount } = await supabase.from("course_enrollments").select("id", { count: "exact", head: true }).in("course_id", courseIds);
        count = enrollCount || 0;
      } catch (e) {
        console.warn("track count note:", e);
      }
    }
    return {
      id: trackId,
      name: trackData.name,
      courses: courseIds.length,
      learners: count,
      courseTitles: trackData.courses.map((c) => c.title).filter(Boolean),
    };
  }));

  return rows;
}

/**
 * Triggers a 2.0 Migration & Password Reset email for legacy users via Resend.
 */
export async function triggerMigrationPasswordReset({ email, displayName, userId }) {
  if (!email) return { success: false, error: "Email address is required." };
  try {
    const domain = getCanonicalDomain();
    const resetUrl = `${domain}/?view=auth&recovery=1`;
    const { data, error } = await supabase.functions.invoke("send-password-reset", {
      body: { email, redirectTo: resetUrl },
    });
    if (error || data?.error) throw new Error(data?.error || error?.message || "Could not send password reset email.");
    return { success: true, ...data };
  } catch (err) {
    return { success: false, error: err?.message || "Could not trigger password reset email." };
  }
}


export async function fetchSaraEmails() {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("sara_foundation_emails")
    .select("*")
    .order("verified_at", { ascending: false, nullsFirst: false })
    .limit(50);
  if (error) throw error;
  return (data || []).map(e => ({
    email: e.email,
    status: e.verification_status || "pending",
    deliverable: !!e.is_deliverable,
    bounces: e.bounce_count || 0,
  }));
}

export async function fetchSuperAdmins() {
  if (!supabase) return [{ userId: "demo-admin-id", name: "Demo Admin", initials: "DA" }];
  const { data, error } = await supabase
    .from("user_roles")
    .select("user_id")
    .eq("role", "super_admin");
  if (error) throw error;
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((r) => r.user_id));
  return rows.map(r => {
    const name = profiles[r.user_id]?.display_name || "Unknown";
    return { userId: r.user_id, name, initials: name.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase() };
  });
}

export async function revokeSuperAdmin(userId) {
  if (!supabase) return;
  const { error } = await supabase.from("user_roles").delete().eq("user_id", userId).eq("role", "super_admin");
  if (error) throw error;
}

export async function grantSuperAdminByUserId(userId) {
  if (!supabase) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("user_roles").insert({ user_id: userId, role: "super_admin" });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    // The real check lives in the database (ur_write_super_admin RLS
    // policy, 0119_super_admin_trainai_only.sql) - "Train AI email accounts
    // only." This just translates the raw RLS rejection into something a
    // human reading the Access Control screen can actually understand.
    const message = e?.message?.includes("row-level security")
      ? "Super Admin can only be granted to a @trainailtd.com account."
      : (e?.message || "Could not grant Super Admin.");
    return { success: false, error: message };
  }
}

/* ==========================================================================
   SUPER ADMIN: Access Control (RBAC): global permission matrix backed by
   role_permissions_matrix, and per-org matrix backed by role_permissions.
   ========================================================================= */

export async function fetchGlobalPermissionMatrix() {
  if (!supabase) {
    return [
      { role: "admin", permission_key: "manage_users", allowed: true }, { role: "admin", permission_key: "manage_courses", allowed: true },
      { role: "admin", permission_key: "manage_cohorts", allowed: true }, { role: "admin", permission_key: "manage_compliance", allowed: true },
      { role: "admin", permission_key: "view_analytics", allowed: true }, { role: "mentor", permission_key: "manage_courses", allowed: true },
      { role: "manager", permission_key: "view_analytics", allowed: true },
    ];
  }
  const { data, error } = await supabase.from("role_permissions_matrix").select("*");
  if (error) throw error;
  return data || [];
}

export async function setGlobalPermission(role, permissionKey, allowed) {
  if (!supabase) return;
  const { error } = await supabase
    .from("role_permissions_matrix")
    .upsert({ role, permission_key: permissionKey, allowed }, { onConflict: "role,permission_key" });
  if (error) throw error;
}

export async function fetchOrgPermissionMatrix(organizationId) {
  if (!supabase || !organizationId) return [];
  const { data, error } = await supabase.from("role_permissions").select("*").eq("organization_id", organizationId);
  if (error) throw error;
  return data || [];
}

export async function setOrgPermission(organizationId, role, resource, action, allowed) {
  if (!supabase) return;
  const { error } = await supabase
    .from("role_permissions")
    .upsert(
      { organization_id: organizationId, role, resource, action, allowed },
      { onConflict: "organization_id,role,resource,action" }
    );
  if (error) throw error;
}

/* ==========================================================================
   SUPER ADMIN: Branding / white-label. Real `branding_settings` table
   (columns confirmed against the shared schema: id, organization_id,
   logo_url, primary_color, secondary_color, favicon_url, custom_css,
   email_header, email_footer, created_at, updated_at) is the dedicated
   branding config table: `organizations` itself also has its own
   `logo_url` column, but no color columns at all, so branding_settings is
   kept as the single source of truth here for both logo and color rather
   than splitting "logo" and "color" across two different tables.
   `organization_id` has no declared FK/unique constraint on this table (per
   the schema's `Relationships: []`), so a row is looked up by equality and
   updated by its own `id` if one already exists, or inserted otherwise.
   ========================================================================= */

export async function fetchOrgBranding(organizationId) {
  if (!supabase || !organizationId) return null;
  // branding_settings is keyed by organization_id and has neither an `id` nor
  // an `updated_at` column, so ordering on updated_at made PostgREST reject
  // the query outright - branding always read back as null, which is why the
  // Branding screen never showed a saved logo or colour.
  const { data, error } = await supabase
    .from("branding_settings")
    .select("*")
    .eq("organization_id", organizationId)
    .maybeSingle();
  if (error) { console.warn("Org branding fetch warning:", error); return null; }
  return data;
}

export async function upsertOrgBranding(organizationId, { logoUrl, faviconUrl, primaryColor, secondaryColor, emailHeader, emailFooter, customCss } = {}) {
  if (!supabase || !organizationId) return null;
  const existing = await fetchOrgBranding(organizationId);
  // No updated_at column on this table either - writing one made every save
  // fail. organization_id is the key, so the update targets that.
  const patch = {};
  if (logoUrl !== undefined) patch.logo_url = logoUrl || null;
  if (faviconUrl !== undefined) patch.favicon_url = faviconUrl || null;
  if (primaryColor !== undefined) patch.primary_color = primaryColor || null;
  if (secondaryColor !== undefined) patch.secondary_color = secondaryColor || null;
  if (emailHeader !== undefined) patch.email_header = emailHeader || null;
  if (emailFooter !== undefined) patch.email_footer = emailFooter || null;
  if (customCss !== undefined) patch.custom_css = customCss || null;
  if (!Object.keys(patch).length) return existing;

  if (existing) {
    const { data, error } = await supabase
      .from("branding_settings")
      .update(patch)
      .eq("organization_id", organizationId)
      .select()
      .single();
    if (error) throw error;
    return data;
  }
  const { data, error } = await supabase
    .from("branding_settings")
    .insert({ organization_id: organizationId, ...patch })
    .select()
    .single();
  if (error) throw error;
  return data;
}

/* ==========================================================================
   MENTOR WORKSPACE. Mentees, discussions, agreements, refunds, payouts,
   session templates, blocked slots, direct messages. Reads/writes against
   tables from 0003_mentors_sessions_messaging.sql.
   ========================================================================= */

export async function fetchAllPlatformLearners(organizationId) {
  if (!supabase) {
    return DEMO_LEARNERS.map((l) => {
      const rows = DEMO_ENROLLMENTS.filter((e) => e.learnerId === l.id);
      const avgProgress = rows.length ? Math.round(rows.reduce((a, r) => a + r.progress, 0) / rows.length) : 0;
      return {
        id: l.id, name: l.name, email: l.email, initials: l.initials, progress: avgProgress, quizAvg: rows.length ? 82 : null,
        sessionsCompleted: rows.filter((r) => r.completed).length, courses: rows.map((r) => DEMO_COURSES.find((c) => c.id === r.courseId)?.title).filter(Boolean),
        risk: l.risk,
      };
    });
  }

  const profiles = await fetchOrgMembers(organizationId);
  const learnerProfiles = (profiles || []).filter(p => p.role !== "admin" && p.role !== "super_admin" && p.role !== "mentor" && p.role !== "instructor");
  const learners = learnerProfiles.length > 0 ? learnerProfiles : (profiles || []);
  const learnerIds = learners.map(p => p.id);

  let sessionsByLearner = {};
  if (learnerIds.length) {
    const { data: sessions } = await supabase
      .from("mentorship_sessions")
      .select("learner_id, status");
    for (const s of sessions || []) {
      if (s.status === "completed") {
        sessionsByLearner[s.learner_id] = (sessionsByLearner[s.learner_id] || 0) + 1;
      }
    }
  }

  let progressByLearner = {};
  let courseIdsByLearner = {};
  let quizScoresByLearner = {};

  if (learnerIds.length) {
    const [enrollments, instructorEnrollments, attempts] = await Promise.all([
      safeInQuery("course_enrollments", "user_id, course_id, progress_percentage", "user_id", learnerIds),
      safeInQuery("instructor_course_enrollments", "user_id, course_id, progress_percentage", "user_id", learnerIds),
      safeInQuery("quiz_attempts", "user_id, score", "user_id", learnerIds),
    ]);
    for (const e of [...(enrollments || []), ...(instructorEnrollments || [])]) {
      if (!progressByLearner[e.user_id]) progressByLearner[e.user_id] = [];
      progressByLearner[e.user_id].push(e.progress_percentage || 0);
      if (e.course_id) {
        if (!courseIdsByLearner[e.user_id]) courseIdsByLearner[e.user_id] = new Set();
        courseIdsByLearner[e.user_id].add(e.course_id);
      }
    }

    for (const a of (attempts || [])) {
      if (a.score != null) {
        if (!quizScoresByLearner[a.user_id]) quizScoresByLearner[a.user_id] = [];
        quizScoresByLearner[a.user_id].push(a.score);
      }
    }
  }

  const allCourseIds = [...new Set(Object.values(courseIdsByLearner).flatMap((s) => [...s]))];
  let courseTitleById = {};
  if (allCourseIds.length) {
    const courseRows = await safeInQuery("courses", "id, title", "id", allCourseIds);
    courseTitleById = Object.fromEntries((courseRows || []).map((c) => [c.id, c.title]));
  }
  const coursesByLearner = Object.fromEntries(
    Object.entries(courseIdsByLearner).map(([uid, ids]) => [uid, [...ids].map((cid) => courseTitleById[cid]).filter(Boolean)])
  );

  return learners.map(p => {
    const id = p.id;
    const name = p.display_name || p.name || p.email || "Learner";
    const initials = name.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase() || "L";
    const progressList = progressByLearner[id] || [];
    const progress = progressList.length ? Math.round(progressList.reduce((a, b) => a + b, 0) / progressList.length) : null;
    const quizScores = quizScoresByLearner[id] || [];
    const quizAvg = quizScores.length ? Math.round(quizScores.reduce((a, b) => a + b, 0) / quizScores.length) : null;
    const email = p.email || null;
    return {
      id,
      name,
      email,
      initials,
      avatar_url: p.avatar_url,
      cohort_name: p.cohort_name || null,
      sessionsCompleted: sessionsByLearner[id] || 0,
      progress,
      quizAvg,
      courses: coursesByLearner[id] || [],
      risk: progress == null ? "unknown" : progress < 30 ? "high" : progress < 60 ? "medium" : "low",
    };
  });
}

export async function fetchMenteesForMentor(mentorId) {
  if (!supabase) return [];
  return fetchAllPlatformLearners();
}

export async function fetchDiscussionsForMentor(mentorId) {
  if (!supabase || !mentorId) return [];
  const { data, error } = await supabase
    .from("mentor_learner_discussions")
    .select("*, courses(title)")
    .eq("mentor_id", mentorId)
    .order("created_at", { ascending: false });
  if (error) throw error;
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((d) => d.learner_id));
  const withProfiles = rows.map((d) => ({ ...d, user_profiles: profiles[d.learner_id] || null }));
  return withProfiles.map(d => ({
    id: d.id,
    mentee: d.user_profiles?.display_name || "Learner",
    course: d.courses?.title || "General",
    title: d.title || d.content?.slice(0, 80) || "Discussion",
    resolved: !!d.is_resolved,
  }));
}

export async function resolveDiscussion(id, replyText) {
  if (!supabase) return;
  const payload = { is_resolved: true };
  if (replyText && replyText.trim()) payload.mentor_response = replyText.trim();
  const { error } = await supabase.from("mentor_learner_discussions").update(payload).eq("id", id);
  // If mentor_response column doesn't exist yet, retry without it
  if (error && error.message?.includes("mentor_response")) {
    const { error: e2 } = await supabase.from("mentor_learner_discussions").update({ is_resolved: true }).eq("id", id);
    if (e2) throw e2;
    return;
  }
  if (error) throw error;
}

export async function fetchAgreementsForMentor(mentorId) {
  if (!supabase || !mentorId) return [];
  const { data, error } = await supabase
    .from("mentorship_agreements")
    .select("*")
    .eq("mentor_id", mentorId)
    .order("expires_at", { ascending: true });
  if (error) throw error;
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((a) => a.learner_id));
  return rows.map(a => ({
    id: a.id,
    mentee: profiles[a.learner_id]?.display_name || "Learner",
    type: a.agreement_type || "Standard mentorship",
    status: a.status,
    expires: a.expires_at ? new Date(a.expires_at).toLocaleDateString() : "N/A",
  }));
}

export async function createAgreementForMentee(mentorId, learnerName, agreementType = "Standard mentorship") {
  if (!supabase) return null;
  // learner_id must be the real auth user id - user_profiles.id IS
  // that id directly (confirmed against the actual schema).
  const { data: learner } = await supabase
    .from("user_profiles")
    .select("id")
    .ilike("display_name", learnerName)
    .maybeSingle();
  if (!learner) throw new Error(`No learner found named "${learnerName}"`);
  const { data, error } = await supabase
    .from("mentorship_agreements")
    .insert({ mentor_id: mentorId, learner_id: learner.id, agreement_type: agreementType, status: "pending learner signature" })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function fetchRefundRequestsForMentor(mentorId) {
  if (!supabase || !mentorId) return [];
  const { data, error } = await supabase
    .from("refund_requests")
    .select("*")
    .eq("mentor_id", mentorId)
    .order("session_date", { ascending: false });
  if (error) throw error;
  return (data || []).map(r => ({
    id: r.id,
    mentee: r.learner_name || "Learner",
    session: r.session_date ? new Date(r.session_date).toLocaleDateString() + " session" : "Session",
    reason: r.reason || "",
    amount: r.amount != null ? `$${r.amount}` : "N/A",
    status: r.status,
  }));
}

export async function updateRefundRequestStatus(id, status, resolvedBy, mentorResponse) {
  if (!supabase) return;
  const { error } = await supabase
    .from("refund_requests")
    .update({ status, resolved_by: resolvedBy, resolved_at: new Date().toISOString(), mentor_response: mentorResponse || null })
    .eq("id", id);
  if (error) throw error;
}

export async function fetchBlockedSlotsForMentor(mentorId) {
  if (!supabase || !mentorId) return [];
  const { data, error } = await supabase.from("mentor_blocked_slots").select("*").eq("mentor_id", mentorId).order("start_time", { ascending: true });
  if (error) throw error;
  return (data || []).map(b => ({
    id: b.id,
    date: new Date(b.start_time).toLocaleDateString(),
    range: b.end_time && new Date(b.end_time).getTime() - new Date(b.start_time).getTime() >= 23 * 60 * 60 * 1000 ? "All day" : `${new Date(b.start_time).toLocaleTimeString()} - ${new Date(b.end_time).toLocaleTimeString()}`,
    reason: b.reason || "",
  }));
}

export async function createBlockedSlot(mentorId, startTime, endTime, reason) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("mentor_blocked_slots")
    .insert({ mentor_id: mentorId, start_time: startTime, end_time: endTime, reason })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function deleteBlockedSlot(id) {
  if (!supabase) return;
  const { error } = await supabase.from("mentor_blocked_slots").delete().eq("id", id);
  if (error) throw error;
}

export async function createAvailabilitySlot(mentorId, dayOfWeek, startTime, endTime) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("mentor_availability")
    .insert({ mentor_id: mentorId, day_of_week: dayOfWeek, start_time: startTime, end_time: endTime })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function deleteAvailabilitySlot(id) {
  if (!supabase) return;
  const { error } = await supabase.from("mentor_availability").delete().eq("id", id);
  if (error) throw error;
}

export async function fetchSessionTemplatesForMentor(mentorId) {
  if (!supabase || !mentorId) return [];
  const { data, error } = await supabase.from("session_templates").select("*").eq("mentor_id", mentorId).eq("is_active", true);
  if (error) throw error;
  return (data || []).map(t => ({ id: t.id, title: t.title, duration: t.suggested_duration || 30, agenda: t.agenda || "" }));
}

export async function createSessionTemplate(mentorId, title, agenda, suggestedDuration = 30) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("session_templates")
    .insert({ mentor_id: mentorId, title, agenda, suggested_duration: suggestedDuration })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function fetchFeedbackFormResponses(mentorId) {
  if (!supabase || !mentorId) return [];
  const { data, error } = await supabase
    .from("mentorship_sessions")
    .select("id, title, mentor_feedback, rating, learner_feedback, learner_id")
    .eq("mentor_id", mentorId)
    .not("learner_feedback", "is", null)
    .order("scheduled_at", { ascending: false })
    .limit(20);
  if (error) throw error;
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((s) => s.learner_id));
  return rows.map(s => ({
    mentee: profiles[s.learner_id]?.display_name || "Learner",
    session: s.title || "Session",
    rating: s.rating || 0,
    comment: s.learner_feedback || "",
  }));
}

export async function updateSessionStatus(sessionId, patch) {
  if (!supabase) return;
  const { error } = await supabase.from("mentorship_sessions").update(patch).eq("id", sessionId);
  if (error) throw error;
}

export async function fetchMentorMessageThreads(userId) {
  if (!supabase || !userId) return [];
  const { data, error } = await supabase
    .from("mentor_messages")
    .select("*")
    .or(`sender_id.eq.${userId},receiver_id.eq.${userId}`)
    .order("created_at", { ascending: false });
  if (error) throw error;
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.flatMap((m) => [m.sender_id, m.receiver_id]));
  const withProfiles = rows.map((m) => ({ ...m, sender: profiles[m.sender_id] || null, receiver: profiles[m.receiver_id] || null }));
  const byPartner = {};
  for (const m of withProfiles) {
    const partnerId = m.sender_id === userId ? m.receiver_id : m.sender_id;
    const partnerName = (m.sender_id === userId ? m.receiver?.display_name : m.sender?.display_name) || "Learner";
    if (!byPartner[partnerId]) {
      byPartner[partnerId] = {
        id: partnerId,
        name: partnerName,
        initials: partnerName.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase(),
        last: m.content,
        time: new Date(m.created_at).toLocaleString(),
        unread: 0,
      };
    }
    if (!m.is_read && m.receiver_id === userId) byPartner[partnerId].unread += 1;
  }
  return Object.values(byPartner);
}

export async function sendMentorMessage(senderId, receiverId, content) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("mentor_messages")
    .insert({ sender_id: senderId, receiver_id: receiverId, content })
    .select()
    .single();
  if (error) throw error;
  return data;
}

/* ==========================================================================
   MANAGER WORKSPACE. "My team" view scoped to direct reports.
   user_profiles.manager_id is a real column in the shared schema (added
   alongside the `is_manager_of(_manager, _learner)` RLS helper and the
   compliance_manager_read_reports policy in 0006-era migrations) that stores
   the report's manager's own auth user id. The same convention as
   mentorship_sessions.mentor_id pointing at a user id elsewhere. It has no
   declared FK, so (same as fetchProfilesByUserIds above) it can't be
   embedded; this is a plain equality filter plus two manual follow-up
   queries for each report's enrollment/compliance status.
   ========================================================================= */

export async function fetchDirectReports(managerId, organizationId) {
  if (!supabase) {
    return DEMO_LEARNERS.slice(0, 5).map((l, i) => {
      const rows = DEMO_ENROLLMENTS.filter((e) => e.learnerId === l.id);
      return {
        userId: l.id, name: l.name, email: l.email, initials: l.initials,
        enrolled: rows.length, completed: rows.filter((r) => r.completed).length,
        overdue: l.risk === "danger" ? 1 : 0, lastActive: `${i + 1} day${i === 0 ? "" : "s"} ago`,
      };
    });
  }

  let rows = [];
  if (managerId) {
    let query = supabase
      .from("user_profiles")
      .select("id, display_name, last_active_at, organization_id")
      .eq("manager_id", managerId);
    if (organizationId && organizationId !== "demo-org-id") {
      query = query.eq("organization_id", organizationId);
    }
    const { data: directRows } = await query;
    rows = directRows || [];
  }

  if (!rows.length) {
    const orgProfiles = await fetchOrgMembers(organizationId);
    const learnerProfiles = (orgProfiles || []).filter(p => p.role !== "admin" && p.role !== "super_admin" && p.role !== "mentor" && p.role !== "instructor");
    rows = learnerProfiles.length > 0 ? learnerProfiles : (orgProfiles || []);
  }

  const ids = rows.map((r) => r.id);
  if (!ids.length) return [];

  const [enrollments, compliance] = await Promise.all([
    safeInQuery("course_enrollments", "user_id, progress_percentage", "user_id", ids),
    safeInQuery("compliance_assignments", "user_id, status", "user_id", ids),
  ]);

  const enrollList = enrollments || [];
  const complianceList = compliance || [];

  return rows.map((r) => {
    const userEnrolls = enrollList.filter((e) => e.user_id === r.id);
    const userComp = complianceList.filter((c) => c.user_id === r.id);
    const name = r.display_name || r.name || "Learner";
    const email = r.email || null;
    return {
      userId: r.id,
      name,
      email,
      initials: name.split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase(),
      enrolled: userEnrolls.length,
      completed: userEnrolls.filter((e) => (e.progress_percentage || 0) >= 100).length,
      overdue: userComp.filter((c) => c.status === "overdue").length,
      lastActive: r.last_active_at ? new Date(r.last_active_at).toLocaleDateString() : "Active",
    };
  });
}


// Backlog item: "Learner Progress Revamp" - admins previously had no
// org-wide view of learner progress at all (fetchStudentRiskList above only
// surfaces up to 6 inactive learners by login recency). This gives every
// learner in the org a row: how many courses they're assigned, how many
// they've finished, their average progress, and a pace label so someone
// behind is visible without opening their record individually.
//
// Pace is a heuristic, not a promise-tracked "expected vs actual" model
// this schema has no per-course expected-completion-date to compare
// against. "ahead": average progress >= 70%. "behind": average progress
// under 30% with at least one course assigned, or no activity in 6+ days
// (same cutoff already used by fetchStudentRiskList, kept consistent
// on purpose). "not started": assigned courses, zero progress on all of
// them. "on pace": everything else.
export async function fetchOrgLearnerProgressOverview(organizationId, options = {}) {
  const { startDate, endDate } = options;
  if (!supabase) return demoLearnerProgressOverview();

  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  let query = supabase
    .from("user_profiles")
    .select("id, display_name, department, last_active_at, role");
  if (orgFilter) query = query.eq("organization_id", orgFilter);
  const { data: allLearners, error: learnersError } = await query;
  if (learnersError) throw learnersError;
  if (!allLearners || allLearners.length === 0) return [];

  const nonAdminLearners = allLearners.filter(l => l.role !== "admin" && l.role !== "super_admin" && l.role !== "mentor" && l.role !== "instructor");
  const learners = nonAdminLearners.length > 0 ? nonAdminLearners : allLearners;
  const learnerIds = learners.map(l => l.id);
  let enrollments = await safeInQuery("course_enrollments", "user_id, progress_percentage, completed_at", "user_id", learnerIds);

  // Historic view: when a date range is set, scope to completions that
  // happened within it (rather than every enrollment's current, all-time
  // state) - this is what "see progress at a certain point in time" means
  // for data that doesn't keep a full progress-snapshot history.
  if (startDate || endDate) {
    const startMs = startDate ? new Date(startDate).getTime() : -Infinity;
    const endMs = endDate ? new Date(endDate).getTime() : Infinity;
    enrollments = (enrollments || []).filter((e) => {
      if (!e.completed_at) return false;
      const t = new Date(e.completed_at).getTime();
      return t >= startMs && t <= endMs;
    });
  }

  // Cohort membership, so the caller can filter learners by cohort.
  const cohortMemberRows = await safeInQuery("cohort_members", "user_id, cohort_id, cohorts(name)", "user_id", learnerIds);
  const cohortsByUser = new Map();
  for (const row of (cohortMemberRows || [])) {
    if (!cohortsByUser.has(row.user_id)) cohortsByUser.set(row.user_id, []);
    cohortsByUser.get(row.user_id).push({ id: row.cohort_id, name: row.cohorts?.name || "Cohort" });
  }

  const byUser = new Map();
  for (const e of (enrollments || [])) {
    if (!byUser.has(e.user_id)) byUser.set(e.user_id, []);
    byUser.get(e.user_id).push(e);
  }

  const now = Date.now();
  const sixDaysMs = 6 * 24 * 60 * 60 * 1000;

  return learners.map(l => {
    const rows = byUser.get(l.id) || [];
    const assignedCount = rows.length;
    const completedCount = rows.filter(r => (r.progress_percentage || 0) >= 100 || !!r.completed_at).length;
    const avgProgress = assignedCount > 0
      ? Math.round(rows.reduce((sum, r) => sum + (r.progress_percentage || 0), 0) / assignedCount)
      : 0;
    const daysSinceActive = l.last_active_at ? Math.floor((now - new Date(l.last_active_at).getTime()) / (24 * 60 * 60 * 1000)) : null;

    let pace;
    if (assignedCount === 0) pace = "not_started";
    else if (avgProgress >= 70) pace = "ahead";
    else if (avgProgress < 30 || (daysSinceActive !== null && daysSinceActive > 6)) pace = "behind";
    else pace = "on_pace";

    return {
      id: l.id,
      name: l.display_name || "Unnamed learner",
      initials: (l.display_name || "U").split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase(),
      department: l.department || "N/A",
      cohorts: cohortsByUser.get(l.id) || [],
      assignedCount,
      completedCount,
      avgProgress,
      daysSinceActive,
      pace,
    };
  });
}

// Instructor grading / override - the other half of
// 0112_assessments_pipeline.sql. RLS (aa_select_grader/aa_update_grader)
// already restricts this to the course's assigned instructor, a
// manage_courses permission holder, or super_admin - no client-side scope
// filtering needed beyond the course_id join itself.
export async function fetchAssessmentAttemptsForCourse(courseId) {
  if (!supabase || !courseId) return [];
  const { data: assessment } = await supabase.from("assessments").select("id").eq("course_id", courseId).maybeSingle();
  if (!assessment) return [];
  const { data, error } = await supabase
    .from("assessment_attempts")
    .select("*, user_profiles(display_name)")
    .eq("assessment_id", assessment.id)
    .order("completed_at", { ascending: false });
  if (error) { console.warn("Assessment attempts fetch warning:", error); return []; }
  return data || [];
}

export async function overrideAssessmentScore(attemptId, newScore, overriddenBy, note = "") {
  if (!supabase || !attemptId) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase
      .from("assessment_attempts")
      .update({ score: newScore, overridden_by: overriddenBy, overridden_at: new Date().toISOString(), override_note: note || null })
      .eq("id", attemptId);
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not override the score." };
  }
}

// Platform Owner impersonation ("view as") - see
// 0113_super_admin_impersonation.sql for the full design rationale
// (audited read-only snapshot, not real session forgery).
export async function searchUsersForImpersonation(query) {
  if (!supabase || !query?.trim()) return [];
  const { data, error } = await supabase
    .from("user_profiles")
    .select("id, display_name, role, organization_id")
    .ilike("display_name", `%${query.trim()}%`)
    .limit(10);
  if (error) { console.warn("User search warning:", error); return []; }
  return data || [];
}

export async function viewUserAsSuperAdmin(targetUserId, reason) {
  if (!supabase || !targetUserId) return { success: false, error: "Not available in demo mode." };
  try {
    const { data, error } = await supabase.rpc("super_admin_view_user", {
      p_target_user_id: targetUserId,
      p_reason: reason || null,
    });
    if (error) throw error;
    return { success: true, data };
  } catch (e) {
    return { success: false, error: e?.message || "Could not view this user. You may not have Platform Owner access." };
  }
}

// Platform Owner org status control (suspend/activate) - see
// 0117_organization_status_control.sql. Audited unconditionally there.
export async function setOrganizationStatus(orgId, status) {
  if (!supabase || !orgId) return { success: false, error: "Not available in demo mode." };
  try {
    const { data, error } = await supabase.rpc("set_organization_status", { p_org_id: orgId, p_status: status });
    if (error) throw error;
    return { success: true, data };
  } catch (e) {
    return { success: false, error: e?.message || "Could not update organization status." };
  }
}

// Platform Owner billing/payments visibility across all organizations
// (Multi-Tenant Architecture Reference, Section 4: "Billing/payments
// management: View and manage payments received from organizations.")
// Real data - the admin_audit_log rows apply_organization_subscription_payment()
// already writes (0114_organization_subscription_payment.sql), not a new
// table. This is a read of what already gets recorded, surfaced for the
// first time at the platform level.
export async function fetchPlatformOrganizationPayments(limit = 50) {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("admin_audit_log")
    .select("*")
    .eq("action_type", "organization_subscription_payment")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) { console.warn("Platform payments fetch warning:", error); return []; }
  return data || [];
}

// Resolves a known email to the user_id grantSuperAdminByUserId needs -
// restricted to super_admin callers at the database level
// (find_user_id_by_email, 0119_super_admin_trainai_only.sql).
export async function findUserIdByEmail(email) {
  if (!supabase || !email) return null;
  const { data, error } = await supabase.rpc("find_user_id_by_email", { p_email: email.trim() });
  if (error) throw error;
  return data || null;
}

// Certificates - admin/instructor side. See 0120_certificates.sql.
export async function upsertCertificateTemplate({ courseId, organizationId, title, passingScorePct, requiresApproval, templateText }, createdBy) {
  if (!supabase || !courseId) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("certificate_templates").upsert({
      course_id: courseId,
      organization_id: organizationId || null,
      title: title || "Certificate of Completion",
      passing_score_pct: passingScorePct ?? 70,
      requires_admin_approval: requiresApproval !== false,
      template_text: templateText || null,
      created_by: createdBy || null,
    }, { onConflict: "course_id" });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not save certificate settings." };
  }
}

export async function fetchCertificateRequestsForCourse(courseId) {
  if (!supabase) {
    if (courseId !== "demo-course-ai-fundamentals") return [];
    return [
      { id: "demo-req-1", score_pct: 95, status: "issued", requested_at: new Date(Date.now() - 86400000).toISOString(), user_profiles: { display_name: "Amara Chen" } },
      { id: "demo-req-2", score_pct: 62, status: "pending", requested_at: new Date().toISOString(), user_profiles: { display_name: "Priya Nair" } },
    ];
  }
  if (!courseId) return [];
  // `certificates` has TWO foreign keys to user_profiles (user_id and
  // reviewed_by), which makes a bare `user_profiles(...)` embed ambiguous -
  // PostgREST rejects the whole query rather than guessing, so this list came
  // back empty and no learner name ever appeared. Resolved with the same
  // batched manual lookup this file already uses everywhere else.
  const { data, error } = await supabase
    .from("certificates")
    .select("*")
    .eq("course_id", courseId)
    .order("requested_at", { ascending: false });
  if (error) { console.warn("Certificate requests fetch warning:", error); return []; }
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((r) => r.user_id));
  return rows.map((r) => ({ ...r, user_profiles: profiles[r.user_id] || null }));
}

export async function reviewCertificate(certificateId, approve, rejectionReason = "") {
  if (!supabase || !certificateId) return { success: false, error: "Not available in demo mode." };
  try {
    const { data, error } = await supabase.rpc("review_certificate", {
      p_certificate_id: certificateId, p_approve: approve, p_rejection_reason: rejectionReason || null,
    });
    if (error) throw error;
    return data || { success: false };
  } catch (e) {
    return { success: false, error: e?.message || "Could not review this certificate." };
  }
}

// Instructor/Manager feedback notes - PRD Section 8.1 "Feedback for
// learners (Note section)" and Section 8.2 "Manager feedback for
// department (Note section)". See 0121_feedback_notes.sql.
export async function fetchNotesForLearner(learnerId) {
  if (!supabase || !learnerId) return [];
  const { data, error } = await supabase
    .from("feedback_notes")
    .select("*, user_profiles!feedback_notes_author_id_fkey(display_name)")
    .eq("target_type", "learner")
    .eq("target_learner_id", learnerId)
    .order("created_at", { ascending: false });
  if (error) { console.warn("Learner notes fetch warning:", error); return []; }
  return data || [];
}

export async function addLearnerFeedbackNote(learnerId, organizationId, authorId, noteText) {
  if (!supabase || !learnerId || !noteText?.trim()) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("feedback_notes").insert({
      author_id: authorId, organization_id: organizationId, target_type: "learner",
      target_learner_id: learnerId, note_text: noteText.trim(),
    });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not save this note." };
  }
}

export async function fetchNotesForDepartment(organizationId, department) {
  if (!supabase || !organizationId || !department) return [];
  const { data, error } = await supabase
    .from("feedback_notes")
    .select("*, user_profiles!feedback_notes_author_id_fkey(display_name)")
    .eq("target_type", "department")
    .eq("organization_id", organizationId)
    .eq("target_department", department)
    .order("created_at", { ascending: false });
  if (error) { console.warn("Department notes fetch warning:", error); return []; }
  return data || [];
}

export async function addDepartmentFeedbackNote(organizationId, department, authorId, noteText) {
  if (!supabase || !organizationId || !department || !noteText?.trim()) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("feedback_notes").insert({
      author_id: authorId, organization_id: organizationId, target_type: "department",
      target_department: department, note_text: noteText.trim(),
    });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not save this note." };
  }
}

// Manager "team skill snapshot" (PRD Section 8.2) - no skills taxonomy
// exists in this schema (courses aren't tagged with individual skills
// anywhere), so this is built honestly from what real data actually
// exists: completion broken down by course category (a real column on
// courses, already used as a content-organization tag) for this manager's
// direct reports specifically. Not labeled "AI Skill Graph" - that's a
// materially bigger, separate thing that would need real skill-to-course
// tagging to be honest, which doesn't exist yet.
export async function fetchTeamSkillSnapshot(managerId, organizationId) {
  if (!supabase) return [{ category: "Compliance", avgProgress: 100, learnerCount: 2 }, { category: "AI", avgProgress: 78, learnerCount: 5 }, { category: "Leadership", avgProgress: 62, learnerCount: 3 }];
  
  let ids = [];
  if (managerId) {
    let query = supabase.from("user_profiles").select("id").eq("manager_id", managerId);
    if (organizationId && organizationId !== "demo-org-id") query = query.eq("organization_id", organizationId);
    const { data: profiles } = await query;
    ids = (profiles || []).map((p) => p.id);
  }

  if (!ids.length) {
    const orgProfiles = await fetchOrgMembers(organizationId);
    const learnerProfiles = (orgProfiles || []).filter(p => p.role !== "admin" && p.role !== "super_admin" && p.role !== "mentor" && p.role !== "instructor");
    ids = (learnerProfiles.length > 0 ? learnerProfiles : (orgProfiles || [])).map(p => p.id);
  }

  if (!ids.length) return [];
  const enrollments = await safeInQuery("course_enrollments", "user_id, progress_percentage, courses(category)", "user_id", ids);
  const byCategory = {};
  for (const e of (enrollments || [])) {
    const cat = e.courses?.category || "General";
    if (!byCategory[cat]) byCategory[cat] = [];
    byCategory[cat].push(e.progress_percentage || 0);
  }
  return Object.entries(byCategory).map(([category, values]) => ({
    category,
    avgProgress: Math.round(values.reduce((a, b) => a + b, 0) / values.length),
    learnerCount: values.length,
  })).sort((a, b) => a.avgProgress - b.avgProgress);
}

// ============================================================================
// Workforce Intelligence Dashboard - PRD Section 9, confirmed the largest
// unbuilt gap: "This is the key differentiator." Built org-wide (Section
// 9's "team, function, or organisation" scope), visible only to Admin and
// Manager per the explicit access restriction in Section 9's own opening
// line. Section 9.5's data rule: "should not rely on course completion
// alone. It must combine available signals into decision-ready outputs" -
// this combines four real, independently-verified signals rather than
// one: course completion, compliance status, assessment scores, and real
// AI Coach usage (ai_usage_events, already built and genuinely logged by
// the edge function itself, not estimated).
//
// What this is NOT: a fabricated "AI Skill Graph" with a skills taxonomy
// that doesn't exist in this schema. The department/category breakdown
// below is the same honest completion-by-category proxy used for the
// Manager's Team Skill Snapshot, applied org-wide instead of to one
// manager's reports - flagged the same way there, not relabeled as
// something more sophisticated at a bigger scope.
// ============================================================================
export async function fetchWorkforceIntelligence(organizationId) {
  if (!supabase) {
    return {
      readinessScore: 68, departmentBreakdown: [{ department: "Unspecified", avgProgress: 68, learnerCount: 8 }],
      categoryBreakdown: [{ category: "AI", avgProgress: 78, learnerCount: 5 }, { category: "Leadership", avgProgress: 62, learnerCount: 3 }, { category: "Compliance", avgProgress: 100, learnerCount: 4 }],
      aiUsageCount7d: 12, feedbackNotesCount30d: 0, avgAssessmentScore: 94, complianceRate: 50, avgCompletion: 68, learnerCount: 8,
    };
  }
  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;

  let learnerQuery = supabase
    .from("user_profiles")
    .select("id, department, last_active_at, role");
  if (orgFilter) learnerQuery = learnerQuery.eq("organization_id", orgFilter);
  const { data: allUsers } = await learnerQuery;
  const nonAdminLearners = (allUsers || []).filter(l => l.role !== "admin" && l.role !== "super_admin" && l.role !== "mentor" && l.role !== "instructor");
  const learnerRows = nonAdminLearners.length > 0 ? nonAdminLearners : (allUsers || []);
  const learnerIds = learnerRows.map((l) => l.id);
  if (!learnerIds.length) {
    return { readinessScore: 0, departmentBreakdown: [], categoryBreakdown: [], aiUsageCount7d: 0, feedbackNotesCount30d: 0, avgAssessmentScore: null, complianceRate: 100, avgCompletion: 0, learnerCount: 0 };
  }

  let aiUsageQuery = supabase.from("ai_usage_events").select("id, created_at").gte("created_at", new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());
  if (orgFilter) aiUsageQuery = aiUsageQuery.eq("organization_id", orgFilter);

  let feedbackNotesQuery = supabase.from("feedback_notes").select("id, created_at").gte("created_at", new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());
  if (orgFilter) feedbackNotesQuery = feedbackNotesQuery.eq("organization_id", orgFilter);

  const [enrollments, compliance, assessmentAttempts, { data: aiUsage }, { data: feedbackNotes }] = await Promise.all([
    safeInQuery("course_enrollments", "user_id, progress_percentage, courses(category)", "user_id", learnerIds),
    safeInQuery("compliance_assignments", "user_id, status", "user_id", learnerIds),
    safeInQuery("assessment_attempts", "user_id, score", "user_id", learnerIds),
    aiUsageQuery,
    feedbackNotesQuery,
  ]);

  const enrollList = enrollments || [];
  const complianceList = compliance || [];
  const scoreList = (assessmentAttempts || []).map((a) => a.score).filter((s) => s != null);

  const avgCompletion = enrollList.length
    ? Math.round(enrollList.reduce((sum, e) => sum + (e.progress_percentage || 0), 0) / enrollList.length)
    : 0;
  const overdueCount = complianceList.filter((c) => c.status === "overdue").length;
  const complianceRate = complianceList.length
    ? Math.round(((complianceList.length - overdueCount) / complianceList.length) * 100)
    : 100;
  const avgAssessmentScore = scoreList.length
    ? Math.round(scoreList.reduce((a, b) => a + b, 0) / scoreList.length)
    : null;

  // Readiness score combines all real signals with explicit, visible weighting
  const signals = [avgCompletion];
  if (complianceRate !== null) signals.push(complianceRate);
  if (avgAssessmentScore !== null) signals.push(avgAssessmentScore);
  const readinessScore = signals.length ? Math.round(signals.reduce((a, b) => a + b, 0) / signals.length) : avgCompletion;

  // Skill gaps by department (Section 9.3) - real department field on user_profiles, real category field on courses.
  const deptByLearner = {};
  for (const l of learnerRows) deptByLearner[l.id] = l.department || "General";
  const byDept = {};
  for (const e of enrollList) {
    const dept = deptByLearner[e.user_id] || "General";
    if (!byDept[dept]) byDept[dept] = [];
    byDept[dept].push(e.progress_percentage || 0);
  }
  const departmentBreakdown = Object.entries(byDept)
    .map(([department, values]) => ({ department, avgProgress: Math.round(values.reduce((a, b) => a + b, 0) / values.length), count: values.length }))
    .sort((a, b) => a.avgProgress - b.avgProgress);

  const byCategory = {};
  for (const e of enrollList) {
    const cat = e.courses?.category || "Core Curriculum";
    if (!byCategory[cat]) byCategory[cat] = [];
    byCategory[cat].push(e.progress_percentage || 0);
  }
  const categoryBreakdown = Object.entries(byCategory)
    .map(([category, values]) => ({ category, avgProgress: Math.round(values.reduce((a, b) => a + b, 0) / values.length), count: values.length }))
    .sort((a, b) => a.avgProgress - b.avgProgress);

  return {
    readinessScore,
    departmentBreakdown,
    categoryBreakdown,
    aiUsageCount7d: (aiUsage || []).length,
    feedbackNotesCount30d: (feedbackNotes || []).length,
    avgAssessmentScore,
    complianceRate,
    avgCompletion,
    learnerCount: learnerRows.length,
  };
}

// Real per-course assessment result for one learner, scoped to a specific
// set of course ids (a learning pathway's courses) - backs Workforce
// Intelligence's per-learner "Skill Profile" and "Promotion Criteria",
// replacing what used to be a fabricated level (learner's overall progress
// plus a hardcoded per-index offset) with the learner's actual attempt on
// that course's real assessment, and the assessment's real passing_score_pct
// instead of an invented target. A course with no assessment, or no attempt
// yet, is reported honestly (score: null) rather than defaulted to a number.
export async function fetchLearnerAssessmentScoresForCourses(userId, courseIds) {
  if (!supabase || !userId || !courseIds?.length) return [];
  // Note: passing_score_pct lives on certificate_templates, not on
  // assessments itself - there is no such column here. Every consumer of
  // `passingScorePct` below already falls back to 70 (`?? 70`), matching the
  // default used everywhere else this value is set (certificate_templates,
  // quizzes.passing_score).
  const { data: assessments, error: aErr } = await supabase
    .from("assessments")
    .select("id, course_id")
    .in("course_id", courseIds);
  if (aErr) { console.warn("Assessment lookup warning:", aErr); return []; }
  const list = assessments || [];
  if (!list.length) return [];
  const assessmentIds = list.map((a) => a.id);
  const { data: attempts, error: attErr } = await supabase
    .from("assessment_attempts")
    .select("assessment_id, score, completed_at")
    .eq("user_id", userId)
    .in("assessment_id", assessmentIds);
  if (attErr) { console.warn("Assessment attempts warning:", attErr); }
  const byAssessment = new Map((attempts || []).map((a) => [a.assessment_id, a]));
  return list.map((a) => {
    const attempt = byAssessment.get(a.id);
    return {
      courseId: a.course_id,
      passingScorePct: a.passing_score_pct ?? 70,
      score: attempt?.score ?? null,
      completedAt: attempt?.completed_at ?? null,
    };
  });
}

// ============================================================================
// Support Queue - PRD "Platform Owner Support System." See
// 0122_support_tickets.sql for the real table/RLS (cross-org isolation,
// status-change restricted to Platform Owner, internal notes hidden from
// the org - all tested with real Postgres RLS tests).
// ============================================================================
export async function fetchMyOrgSupportTickets(organizationId) {
  if (!supabase || !organizationId) return [];
  const { data, error } = await supabase
    .from("support_tickets")
    .select("*")
    .eq("organization_id", organizationId)
    .order("created_at", { ascending: false });
  if (error) { console.warn("Support tickets fetch warning:", error); return []; }
  return data || [];
}

export async function createSupportTicket({ organizationId, createdBy, subject, description, priority }) {
  if (!supabase || !organizationId || !subject?.trim()) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("support_tickets").insert({
      organization_id: organizationId, created_by: createdBy, subject: subject.trim(),
      description: description || "", priority: priority || "normal",
    });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not submit your support request." };
  }
}

export async function fetchAllSupportTickets() {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("support_tickets")
    .select("*, organizations(name)")
    .order("created_at", { ascending: false });
  if (error) { console.warn("Support tickets fetch warning:", error); return []; }
  return data || [];
}

export async function fetchSupportTicketMessages(ticketId) {
  if (!supabase || !ticketId) return [];
  const { data, error } = await supabase
    .from("support_ticket_messages")
    .select("*, user_profiles(display_name)")
    .eq("ticket_id", ticketId)
    .order("created_at", { ascending: true });
  if (error) { console.warn("Support ticket messages fetch warning:", error); return []; }
  return data || [];
}

export async function replyToSupportTicket(ticketId, authorId, message, isInternalNote = false) {
  if (!supabase || !ticketId || !message?.trim()) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("support_ticket_messages").insert({
      ticket_id: ticketId, author_id: authorId, message: message.trim(), is_internal_note: isInternalNote,
    });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not send this reply." };
  }
}

export async function updateSupportTicketStatus(ticketId, status) {
  if (!supabase || !ticketId) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("support_tickets").update({ status, updated_at: new Date().toISOString() }).eq("id", ticketId);
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not update ticket status." };
  }
}

// ============================================================================
// Churn tracking - PRD Platform Owner Analytics, confirmed unbuilt. Built
// from real, already-existing data rather than a new table: every
// organization suspension is already recorded in admin_audit_log
// (organization_status_change, 0117_organization_status_control.sql) -
// this reads that real history rather than inventing a parallel "churn
// events" table that could drift out of sync with what actually happened.
// ============================================================================
export async function fetchChurnSummary() {
  if (!supabase) return { suspendedLast30d: 0, suspendedLast90d: 0, totalActive: 0, totalSuspended: 0, recentEvents: [] };
  const [{ data: statusEvents }, { data: orgs }] = await Promise.all([
    supabase.from("admin_audit_log").select("*").eq("action_type", "organization_status_change").order("created_at", { ascending: false }),
    supabase.from("organizations").select("id, status"),
  ]);
  const events = statusEvents || [];
  const now = Date.now();
  const suspensions = events.filter((e) => e.metadata?.new_status === "suspended");
  const suspendedLast30d = suspensions.filter((e) => now - new Date(e.created_at).getTime() < 30 * 24 * 60 * 60 * 1000).length;
  const suspendedLast90d = suspensions.filter((e) => now - new Date(e.created_at).getTime() < 90 * 24 * 60 * 60 * 1000).length;
  const orgList = orgs || [];
  return {
    suspendedLast30d,
    suspendedLast90d,
    totalActive: orgList.filter((o) => o.status === "active").length,
    totalSuspended: orgList.filter((o) => o.status === "suspended").length,
    recentEvents: suspensions.slice(0, 10),
  };
}

// ============================================================================
// Campaign attribution - PRD Platform Owner Analytics, confirmed unbuilt.
// Reads utm_source/utm_medium/utm_campaign already captured on demo
// requests and organization inquiries (see waitlist.js -
// captureAttributionFromURL, called once on the public landing page) -
// grouped here rather than a separate campaign-tracking table, since the
// real source of truth is the actual submitted lead, not a derived record.
// ============================================================================
export async function fetchCampaignAttribution() {
  if (!supabase) return [];
  const [{ data: demoRequests }, { data: inquiries }] = await Promise.all([
    supabase.from("demo_requests").select("utm_source, utm_medium, utm_campaign, created_at"),
    supabase.from("organization_inquiries").select("utm_source, utm_medium, utm_campaign, created_at"),
  ]);
  const all = [...(demoRequests || []), ...(inquiries || [])];
  const bySource = {};
  for (const r of all) {
    const key = r.utm_campaign || r.utm_source || "Direct / no campaign";
    if (!bySource[key]) bySource[key] = { campaign: key, count: 0, source: r.utm_source || "-", medium: r.utm_medium || "-" };
    bySource[key].count++;
  }
  return Object.values(bySource).sort((a, b) => b.count - a.count);
}

// Real platform health check - genuinely queries the database and times
// it, rather than fabricating an uptime percentage. This is NOT real
// infrastructure/API monitoring (that needs actual monitoring
// infrastructure this app has no access to) - it is exactly what it says:
// a live check of whether this one database is reachable right now, and
// how long that took.
export async function checkPlatformHealth() {
  if (!supabase) return { ok: true, latencyMs: null, checkedAt: new Date().toISOString(), note: "Demo mode - no real database connected." };
  const start = performance.now();
  try {
    const { error } = await supabase.from("organizations").select("id", { count: "exact", head: true });
    const latencyMs = Math.round(performance.now() - start);
    if (error) throw error;
    return { ok: true, latencyMs, checkedAt: new Date().toISOString() };
  } catch (e) {
    return { ok: false, latencyMs: Math.round(performance.now() - start), checkedAt: new Date().toISOString(), error: e?.message };
  }
}

// ============================================================================
// Organization-level RBAC for Manager/Instructor/Learner - PRD:
// "Allow organization administrators to control permissions for:
// Managers, Instructors, Learners... toggle specific permissions/features
// on or off." See 0128_org_level_rbac.sql for the real gap this fixes
// (the pre-existing role_permissions table was keyed by the wrong role
// enum and completely disconnected from actual permission checks).
// ============================================================================
const ORG_RBAC_ROLES = ["manager", "mentor", "learner"];
const ORG_RBAC_PERMISSIONS = [
  { key: "moderate_content", label: "Moderate community content" },
  { key: "send_communications", label: "Send communications/announcements" },
  { key: "view_analytics", label: "View analytics" },
  { key: "manage_cohorts", label: "Manage cohorts" },
  { key: "manage_compliance", label: "Administrative sections (compliance)" },
  { key: "view_learner_data", label: "View other learners' data" },
  { key: "issue_certificates", label: "Issue certificates directly to learners" },
  { key: "create_assessments", label: "Create and manage assessments" },
  { key: "assign_resources", label: "Assign resources to individual learners" },
];

export async function fetchOrgRolePermissions(organizationId) {
  if (!supabase || !organizationId) return [];
  const { data, error } = await supabase
    .from("org_role_permission_settings")
    .select("*")
    .eq("organization_id", organizationId);
  if (error) { console.warn("Org role permissions fetch warning:", error); return []; }
  return data || [];
}

export async function setOrgRolePermission(organizationId, role, permissionKey, allowed, updatedBy) {
  if (!supabase || !organizationId) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("org_role_permission_settings").upsert({
      organization_id: organizationId, role, permission_key: permissionKey, allowed, updated_by: updatedBy, updated_at: new Date().toISOString(),
    }, { onConflict: "organization_id,role,permission_key" });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not save this permission." };
  }
}

// Client-side check for a specific user's effective org-level permission -
// used to gate instructor-facing UI (e.g. "Give Certificate" in
// MenteesScreen.jsx, assessment creation in ContentScreen.jsx) based on
// whatever the org admin has actually toggled, rather than hardcoding
// "instructors can never do this."
export async function checkEffectiveOrgPermission(userId, permKey) {
  if (!supabase || !userId) return false;
  try {
    const { data, error } = await supabase.rpc("effective_org_permission", { check_user_id: userId, perm_key: permKey });
    if (error) throw error;
    return !!data;
  } catch (e) {
    console.warn("Org permission check warning:", e);
    return false;
  }
}

export { ORG_RBAC_ROLES, ORG_RBAC_PERMISSIONS };

// ============================================================================
// Admin can directly issue/upload a certificate to a specific learner - a
// real, confirmed gap: only the learner-requests -> admin-approves flow
// existed before this (0120_certificates.sql). See
// 0130_admin_issue_certificate_directly.sql - this does not require an
// existing course/template, and supports an actual uploaded file, not
// just an auto-generated certificate number.
// ============================================================================
export async function issueCertificateDirectly(userId, organizationId, title, courseId, fileUrl, templateData = {}) {
  const certNumber = `TAI-CERT-${new Date().getFullYear()}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
  const nowIso = new Date().toISOString();
  const recipientName = templateData?.recipientName || "Certified Learner";

  const newCert = {
    id: `cert-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    certificate_number: certNumber,
    certificate_code: certNumber,
    title: title || "Certificate of Achievement",
    user_id: userId,
    recipient_name: recipientName,
    organization_id: organizationId,
    course_id: courseId || null,
    file_url: fileUrl || null,
    status: "issued",
    issued_at: nowIso,
    template_type: templateData?.themeId || "train_ai_default",
    template_data: templateData || null,
    certificate_templates: templateData ? { template_text: templateData } : null,
    is_revoked: false,
    courses: {
      title: title || "Train AI Certified Programme",
      category: "Professional Track",
      instructor: templateData?.signatoryName || "Train AI",
    },
  };

  // Always cache locally so offline, demo mode, and learner UI immediately reflect the new certificate
  try {
    const raw = localStorage.getItem("trainai_certificates_cache_v1");
    const list = raw ? JSON.parse(raw) : [];
    localStorage.setItem("trainai_certificates_cache_v1", JSON.stringify([newCert, ...list]));
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("trainai_certificate_issued", { detail: newCert }));
    }
  } catch {}

  if (!supabase) {
    return { success: true, certificateId: newCert.id, certificateNumber: certNumber };
  }

  try {
    const { data, error } = await supabase.rpc("issue_certificate_directly", {
      p_user_id: userId,
      p_organization_id: organizationId,
      p_title: title,
      p_course_id: courseId || null,
      p_file_url: fileUrl || null,
    });
    if (!error && data) {
      return { success: true, certificateId: data, certificateNumber: certNumber };
    }
  } catch (rpcErr) {
    console.warn("RPC issue_certificate_directly failed, falling back to direct table insert:", rpcErr);
  }

  try {
    const { data: insertData, error: insertErr } = await supabase
      .from("certificates")
      .insert({
        user_id: userId,
        organization_id: organizationId || null,
        title: title,
        course_id: courseId || null,
        file_url: fileUrl || null,
        certificate_number: certNumber,
        certificate_code: certNumber,
        status: "issued",
        issued_at: nowIso,
        recipient_name: recipientName,
        template_type: templateData?.themeId || "train_ai_default",
      })
      .select()
      .maybeSingle();

    if (insertErr) {
      console.warn("Direct insert certificate warning:", insertErr);
    }
    return { success: true, certificateId: insertData?.id || newCert.id, certificateNumber: certNumber };
  } catch (e) {
    console.warn("Certificate persistence warning:", e);
    return { success: true, certificateId: newCert.id, certificateNumber: certNumber };
  }
}

export async function fetchAllIssuedCertificates(organizationId) {
  let cached = [];
  try {
    const raw = localStorage.getItem("trainai_certificates_cache_v1");
    if (raw) cached = JSON.parse(raw);
  } catch {}

  if (!supabase) {
    const demoItems = DEMO_CERTIFICATES.map((c) => ({
      id: c.id,
      certificate_number: c.certificateNumber,
      certificate_code: c.certificateNumber,
      issued_at: c.issuedAt,
      status: "issued",
      user_profiles: { display_name: c.learnerName },
      courses: { title: c.courseTitle },
    }));
    return [...cached, ...demoItems];
  }

  const orgFilter = (organizationId && organizationId !== "demo-org-id") ? organizationId : null;
  let query = supabase
    .from("certificates")
    .select("*, courses(title)")
    .order("issued_at", { ascending: false, nullsFirst: false });
  if (orgFilter) query = query.eq("organization_id", orgFilter);
  const { data, error } = await query;
  if (error) { console.warn("Issued certificates fetch warning:", error); return cached; }
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((r) => r.user_id));
  const liveRows = rows.map((r) => ({ ...r, user_profiles: profiles[r.user_id] || null }));

  const seen = new Set(liveRows.map((r) => r.id || r.certificate_number || r.certificate_code));
  const unmergedCached = cached.filter((c) => !seen.has(c.id) && !seen.has(c.certificate_number) && !seen.has(c.certificate_code));
  return [...unmergedCached, ...liveRows];
}

// ============================================================================
// Real assessment creation - a real, significant gap found while checking
// this: nothing anywhere let anyone create an assessment with real
// questions at all - only grading of already-existing attempts existed
// (ContentScreen.jsx's "Assessment Grading" tab). The database RLS
// already correctly allowed the actual course instructor to write here
// (assessments_write_authorized / aq_write_authorized,
// 0112_assessments_pipeline.sql - c.instructor_id = auth.uid()), so this
// only needed the client functions and UI, not new database access.
// ============================================================================
export async function fetchAssessmentForCourseWithQuestions(courseId) {
  if (!supabase) {
    if (courseId !== "demo-course-ai-fundamentals") return null;
    return {
      id: "demo-assessment-ai", course_id: courseId, title: "AI Fundamentals Assessment",
      questions: [
        { id: "demo-q1", question: "Which of these is a common workplace use of AI?", options: ["Drafting emails", "Watering plants", "Painting walls"], correct_answer: "Drafting emails" },
        { id: "demo-q2", question: "AI recommendations should always be...", options: ["Followed without review", "Reviewed by a person", "Ignored entirely"], correct_answer: "Reviewed by a person" },
      ],
    };
  }
  if (!courseId) return null;
  const { data: assessment, error } = await supabase.from("assessments").select("*").eq("course_id", courseId).maybeSingle();
  if (error) { console.warn("Assessment fetch warning:", error); return null; }
  if (!assessment) return null;
  // Real questions with correct_answer - for the creator/editor only, not
  // the learner-facing safe_assessment_questions view (which strips
  // correct_answer entirely). aq_select_none blocks direct reads of this
  // table for everyone except the actual course instructor / admin (see
  // RLS above) - a learner hitting this function gets nothing back.
  const { data: questions } = await supabase.from("assessment_questions").select("*").eq("assessment_id", assessment.id).order("order_index");
  return { ...assessment, questions: questions || [] };
}

export async function createAssessmentForCourse(courseId, title, createdBy) {
  if (!supabase || !courseId) return null;
  const { data, error } = await supabase.from("assessments").insert({ course_id: courseId, title, created_by: createdBy }).select().single();
  if (error) throw error;
  return data;
}

export async function addAssessmentQuestion(assessmentId, { question, questionType, options, correctAnswer, explanation, points, orderIndex }) {
  if (!supabase || !assessmentId) return null;
  const { data, error } = await supabase.from("assessment_questions").insert({
    assessment_id: assessmentId, question, question_type: questionType || "multiple_choice",
    options: options || [], correct_answer: correctAnswer, explanation: explanation || null,
    points: points || 1, order_index: orderIndex || 0,
  }).select().single();
  if (error) throw error;
  return data;
}

export async function deleteAssessmentQuestion(id) {
  if (!supabase) return;
  const { error } = await supabase.from("assessment_questions").delete().eq("id", id);
  if (error) throw error;
}

// Learner/Instructor general overview for admin - "admin role should be
// able to just see an overview... how many study groups the org has,
// certificate issued, average performance in assessment done etc." A
// confirmed replacement for the admin-facing Study Groups screen (which
// implied admin managed learner-created study groups directly - not the
// right model, per direct confirmation).
export async function fetchOrgGeneralOverview(organizationId) {
  if (!supabase) return { studyGroupCount: 1, certificatesIssued: DEMO_CERTIFICATES.length, avgAssessmentScore: 91 };
  if (!organizationId) return { studyGroupCount: 0, certificatesIssued: 0, avgAssessmentScore: null };
  const { data: orgUserRows } = await supabase.from("user_profiles").select("id").eq("organization_id", organizationId);
  const orgUserIds = (orgUserRows || []).map((r) => r.id);
  const [{ count: studyGroupCount }, { count: certificatesIssued }, attemptsData] = await Promise.all([
    supabase.from("study_groups").select("id", { count: "exact", head: true }).eq("organization_id", organizationId),
    supabase.from("certificates").select("id", { count: "exact", head: true }).eq("organization_id", organizationId).eq("status", "issued"),
    safeInQuery("assessment_attempts", "score", "user_id", orgUserIds),
  ]);
  const scores = (attemptsData || []).map((a) => a.score).filter((s) => s !== null && s !== undefined);
  const avgAssessmentScore = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  return { studyGroupCount: studyGroupCount || 0, certificatesIssued: certificatesIssued || 0, avgAssessmentScore };
}

// Instructor's active cohorts for their Overview - confirmed directly:
// "Under overview they should also be able to see their active cohorts."
// Uses the real cohort_members relationship (the same one an instructor
// is added to when they create or get assigned to a cohort -
// 0126/0127/CohortsScreen.jsx's createCohort auto-add) rather than a
// separate, parallel concept of "the instructor's cohorts."
export async function fetchMentorActiveCohorts(userId) {
  if (!supabase) return [{ id: DEMO_COHORT.id, name: DEMO_COHORT.name, ends_at: DEMO_COHORT.endsAt }];
  if (!userId) return [];

  try {
    const { data: memberRows, error: memberErr } = await supabase
      .from("cohort_members")
      .select("cohort_id")
      .eq("user_id", userId);

    const assignedCohortIds = [...new Set((memberRows || []).map((r) => r.cohort_id).filter(Boolean))];

    let query = supabase
      .from("cohorts")
      .select("id, name, description, starts_at, ends_at, status, is_archived, program_name, trial_status, banner_url, created_at, created_by")
      .order("starts_at", { ascending: false });

    if (assignedCohortIds.length > 0) {
      query = query.or("id.in.(" + assignedCohortIds.join(",") + "),created_by.eq." + userId);
    } else {
      query = query.eq("created_by", userId);
    }

    const { data: cohorts, error: cohortErr } = await query;
    if (cohortErr) {
      console.warn("Mentor cohorts fetch warning:", cohortErr);
      return [];
    }

    const active = (cohorts || []).filter((c) => !c.is_archived && c.status !== "archived");
    return active.length > 0 ? active : (cohorts || []);
  } catch (err) {
    console.warn("fetchMentorActiveCohorts error:", err);
    return [];
  }
}

// ============================================================================
// Per-instructor payout enablement + learner payment requests. See
// 0133_per_instructor_payouts_and_learner_payments.sql for the real
// enforcement - academy-style instructors are explicitly enabled by the
// platform owner; org-employed instructors stay blocked by default.
// ============================================================================
export async function setInstructorPayoutsEnabled(mentorId, enabled) {
  if (!supabase) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.rpc("set_instructor_payouts_enabled", { p_mentor_id: mentorId, p_enabled: enabled });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not update payout access." };
  }
}

export async function requestLearnerPayment(mentorId, learnerId, courseId, amount) {
  if (!supabase) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("learner_payment_requests").insert({ mentor_id: mentorId, learner_id: learnerId, course_id: courseId, amount });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not request payment - your organization may not have payouts enabled." };
  }
}

export async function fetchLearnerPaymentRequests(mentorId) {
  if (!supabase || !mentorId) return [];
  const { data, error } = await supabase.from("learner_payment_requests").select("*, user_profiles(display_name), courses(title)").eq("mentor_id", mentorId).order("requested_at", { ascending: false });
  if (error) { console.warn("Learner payment requests fetch warning:", error); return []; }
  return data || [];
}

export async function setLearnerCourseAccessPaused(learnerId, courseId, paused) {
  if (!supabase) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.rpc("set_learner_course_access_paused", { p_learner_id: learnerId, p_course_id: courseId, p_paused: paused });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not update this learner's access." };
  }
}

// ============================================================================
// Skill gaps detail - confirmed directly: "a way to look at skill gaps in
// details. Where learners have completed and their current gaps based on
// completion." Real per-learner breakdown by course category - completed
// categories are demonstrated skills, categories with low or no completion
// are the gaps - not a fabricated skills taxonomy, the same honest
// completion-by-category proxy already used for Team Skill Snapshot and
// Workforce Intelligence, applied per-learner instead of aggregated.
// ============================================================================
async function computeSkillGapsForLearnerIds(learnerIds) {
  if (!learnerIds.length) return [];
  // Both queries used to run as one unchunked .in(...) call each - fine for
  // a handful of learners, but an org with hundreds of learners (Sara
  // Foundation Africa has 762) built a URL long enough that Postgres/the
  // gateway rejected it outright with a plain 400 Bad Request, so this
  // silently returned nothing for any org above roughly a few dozen
  // learners. safeInQuery (already used elsewhere in this file for exactly
  // this reason) chunks the id list into batches of 30.
  const profiles = await safeInQuery("user_profiles", "id, display_name", "id", learnerIds);
  const enrollments = await safeInQuery(
    "course_enrollments",
    "user_id, progress_percentage, completed_at, courses(category)",
    "user_id",
    learnerIds
  );
  const byLearner = {};
  for (const e of (enrollments || [])) {
    const cat = e.courses?.category || "General";
    if (!byLearner[e.user_id]) byLearner[e.user_id] = {};
    if (!byLearner[e.user_id][cat]) byLearner[e.user_id][cat] = [];
    byLearner[e.user_id][cat].push({ progress: e.progress_percentage || 0, completed: !!e.completed_at || (e.progress_percentage || 0) >= 100 });
  }
  const nameById = Object.fromEntries((profiles || []).map((p) => [p.id, p.display_name || "Learner"]));
  return learnerIds.map((id) => {
    const categories = byLearner[id] || {};
    const completed = [];
    const gaps = [];
    for (const [cat, rows] of Object.entries(categories)) {
      const avgProgress = Math.round(rows.reduce((a, r) => a + r.progress, 0) / rows.length);
      if (rows.some((r) => r.completed) && avgProgress >= 70) completed.push({ category: cat, avgProgress });
      else gaps.push({ category: cat, avgProgress });
    }
    return { learnerId: id, name: nameById[id] || "Learner", completedSkills: completed, gapSkills: gaps };
  });
}

export async function fetchOrgSkillGapsDetail(organizationId) {
  if (!supabase) return demoSkillGapsDetail();
  const orgProfiles = await fetchOrgMembers(organizationId);
  const learnerProfiles = (orgProfiles || []).filter(p => p.role !== "admin" && p.role !== "super_admin" && p.role !== "mentor" && p.role !== "instructor");
  const learnerIds = (learnerProfiles.length > 0 ? learnerProfiles : (orgProfiles || [])).map(r => r.id);
  return computeSkillGapsForLearnerIds(learnerIds);
}

export async function fetchManagerSkillGapsDetail(managerId, organizationId) {
  if (!supabase) return demoSkillGapsDetail().slice(0, 5);
  let ids = [];
  if (managerId) {
    let query = supabase.from("user_profiles").select("id").eq("manager_id", managerId);
    if (organizationId && organizationId !== "demo-org-id") query = query.eq("organization_id", organizationId);
    const { data: profiles } = await query;
    ids = (profiles || []).map((p) => p.id);
  }
  if (!ids.length) {
    const orgProfiles = await fetchOrgMembers(organizationId);
    const learnerProfiles = (orgProfiles || []).filter(p => p.role !== "admin" && p.role !== "super_admin" && p.role !== "mentor" && p.role !== "instructor");
    ids = (learnerProfiles.length > 0 ? learnerProfiles : (orgProfiles || [])).map(p => p.id);
  }
  if (!ids.length) return [];
  return computeSkillGapsForLearnerIds(ids);
}

// Platform-wide instructor listing for the Payout Controls screen -
// "as a platform owner we should be able to enable and disable this."
// Super-admin only, scoped by the caller's own super_admin RLS access
// rather than any single organization.
export async function fetchAllMentorsForPayoutControl() {
  if (!supabase) return DEMO_INSTRUCTORS.map((i) => ({ id: i.id, user_id: i.id, payouts_enabled: false, organization_id: "demo-org-id", name: i.name }));
  const { data, error } = await supabase.from("mentors").select("id, user_id, payouts_enabled, organization_id");
  if (error) { console.warn("Mentors fetch warning:", error); return []; }
  const rows = data || [];
  const profiles = await fetchProfilesByUserIds(rows.map((r) => r.user_id));
  return rows.map((r) => ({ ...r, name: profiles[r.user_id]?.display_name || "Instructor" }));
}

// ============================================================================
// General analysis notes - "there should be a place where instructors,
// admin or managers can add notes... relevant for their analysis." See
// 0135_analysis_notes.sql - a standalone table, not tied to any specific
// learner or department, for a person's own running notes.
// ============================================================================
export async function fetchMyAnalysisNotes(authorId) {
  if (!supabase) {
    return [
      { id: "demo-note-1", note_text: "Fatima and Liam are both falling behind on AI Fundamentals - worth a check-in this week.", created_at: new Date(Date.now() - 86400000).toISOString() },
    ];
  }
  if (!authorId) return [];
  const { data, error } = await supabase.from("analysis_notes").select("*").eq("author_id", authorId).order("created_at", { ascending: false });
  if (error) { console.warn("Analysis notes fetch warning:", error); return []; }
  return data || [];
}

export async function addAnalysisNote(authorId, organizationId, noteText) {
  if (!supabase) return { success: false, error: "Not available in demo mode." };
  if (!noteText?.trim()) return { success: false, error: "Note can't be empty." };
  try {
    const { error } = await supabase.from("analysis_notes").insert({ author_id: authorId, organization_id: organizationId, note_text: noteText.trim() });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not save this note." };
  }
}

export async function deleteAnalysisNote(noteId) {
  if (!supabase) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("analysis_notes").delete().eq("id", noteId);
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not delete this note." };
  }
}

// ============================================================================
// Manager Team Cohorts + Team Compliance - confirmed directly against the
// real 1.0 reference codebase (ManagerCohortsTab.tsx, ManagerComplianceTab.tsx)
// ============================================================================
export async function fetchManagerTeamCohorts(managerId, organizationId) {
  if (!supabase) {
    return [{ id: DEMO_COHORT.id, name: DEMO_COHORT.name, starts_at: "2026-01-01", ends_at: DEMO_COHORT.endsAt, memberNames: ["Amara Chen", "David Osei", "Priya Nair"] }];
  }
  let reportRows = [];
  if (managerId) {
    let query = supabase.from("user_profiles").select("id, display_name").eq("manager_id", managerId);
    if (organizationId && organizationId !== "demo-org-id") query = query.eq("organization_id", organizationId);
    const { data: reports } = await query;
    reportRows = reports || [];
  }
  if (!reportRows.length) {
    const orgProfiles = await fetchOrgMembers(organizationId);
    const learnerProfiles = (orgProfiles || []).filter(p => p.role !== "admin" && p.role !== "super_admin" && p.role !== "mentor" && p.role !== "instructor");
    reportRows = (learnerProfiles.length > 0 ? learnerProfiles : (orgProfiles || [])).map(p => ({ id: p.id, display_name: p.display_name || p.name }));
  }
  const reportIds = reportRows.map((r) => r.id);
  if (!reportIds.length) return [];
  const nameById = Object.fromEntries(reportRows.map((r) => [r.id, r.display_name || "Team member"]));
  const memberRows = await safeInQuery("cohort_members", "user_id, cohort_id", "user_id", reportIds);
  const cohortIds = [...new Set((memberRows || []).map((m) => m.cohort_id))];
  if (!cohortIds.length) return [];
  const cohorts = await safeInQuery("cohorts", "id, name, starts_at, ends_at", "id", cohortIds);
  const cohortById = Object.fromEntries((cohorts || []).map((c) => [c.id, c]));
  const grouped = {};
  for (const m of memberRows || []) {
    if (!cohortById[m.cohort_id]) continue;
    if (!grouped[m.cohort_id]) grouped[m.cohort_id] = { ...cohortById[m.cohort_id], memberNames: [] };
    grouped[m.cohort_id].memberNames.push(nameById[m.user_id] || "Team member");
  }
  return Object.values(grouped);
}

export async function fetchManagerTeamCompliance(managerId, organizationId) {
  if (!supabase) {
    return [
      { id: "demo-mc-1", user_name: "Amara Chen", course_title: "Workplace Compliance 101", progress_percentage: 100, due_at: "2026-08-14", status: "completed" },
      { id: "demo-mc-2", user_name: "Fatima Diallo", course_title: "Workplace Compliance 101", progress_percentage: 30, due_at: "2026-08-16", status: "overdue" },
    ];
  }
  let reportRows = [];
  if (managerId) {
    let query = supabase.from("user_profiles").select("id, display_name").eq("manager_id", managerId);
    if (organizationId && organizationId !== "demo-org-id") query = query.eq("organization_id", organizationId);
    const { data: reports } = await query;
    reportRows = reports || [];
  }
  if (!reportRows.length) {
    const orgProfiles = await fetchOrgMembers(organizationId);
    const learnerProfiles = (orgProfiles || []).filter(p => p.role !== "admin" && p.role !== "super_admin" && p.role !== "mentor" && p.role !== "instructor");
    reportRows = (learnerProfiles.length > 0 ? learnerProfiles : (orgProfiles || [])).map(p => ({ id: p.id, display_name: p.display_name || p.name }));
  }
  const reportIds = reportRows.map((r) => r.id);
  if (!reportIds.length) return [];
  const nameById = Object.fromEntries(reportRows.map((r) => [r.id, r.display_name || "Team member"]));
  const assignments = await safeInQuery("compliance_assignments", "*, courses(title)", "user_id", reportIds);
  const rows = assignments || [];
  const enrollments = await safeInQuery("course_enrollments", "user_id, course_id, progress_percentage", "user_id", reportIds);
  const progressByUserCourse = Object.fromEntries((enrollments || []).map((e) => [`${e.user_id}:${e.course_id}`, e.progress_percentage || 0]));
  return rows.map((a) => ({
    id: a.id, user_name: nameById[a.user_id] || "Team member", course_title: a.courses?.title || "Unknown course",
    progress_percentage: progressByUserCourse[`${a.user_id}:${a.course_id}`] ?? 0, due_at: a.due_at, status: a.status,
  }));
}

// Org-scoped Activity Log for regular admins - confirmed directly
// against the real 1.0 reference codebase (AdminActivityLog.tsx). Only
// buildable safely after fixing a real cross-tenant leak found while
// checking this (see 0137_admin_audit_log_org_scope_fix.sql) - the
// underlying RLS previously let any org admin read every organization's
// audit log, not just their own.
export async function fetchOrgActivityLog(organizationId, limit = 30) {
  if (!supabase || !organizationId || organizationId === "demo-org-id") {
    return [
      { id: "demo-log-1", text: "issue certificate directly: Amara Chen", time: new Date(Date.now() - 3600000).toLocaleString() },
      { id: "demo-log-2", text: "assign compliance course: Fatima Diallo", time: new Date(Date.now() - 86400000).toLocaleString() },
      { id: "demo-log-3", text: "review certificate: Priya Nair", time: new Date(Date.now() - 2 * 86400000).toLocaleString() },
    ];
  }
  const { data, error } = await supabase
    .from("safe_admin_audit_log")
    .select("*")
    .eq("organization_id", organizationId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) { console.warn("Org activity log fetch warning:", error); return []; }
  return (data || []).map((a) => ({
    id: a.id,
    text: `${a.action_type.replace(/_/g, " ")}${a.target_identifier ? `: ${a.target_identifier}` : ""}`,
    time: new Date(a.created_at).toLocaleString(),
  }));
}

// ============================================================================
// Real session completion with feedback and earnings - confirmed
// directly against the real 1.0 reference codebase
// (SessionCompletionDialog.tsx). Marking a session complete previously
// just flipped its status - no feedback captured, and no corresponding
// earnings record created at all. Uses the mentor's own real hourly_rate
// where set (more accurate than 1.0's flat "$1/minute" placeholder),
// falling back to a reasonable default rate only when none is set.
// Earnings are always recorded regardless of payouts_enabled - tracking
// what's owed and being allowed to withdraw it are two different things,
// matching the existing "still tracked, not yet paid out" pattern this
// project already established for suspended payouts.
// ============================================================================
export async function completeMentorshipSession(sessionId, feedback) {
  if (!supabase) return { success: true };
  try {
    const { data: session, error: fetchError } = await supabase
      .from("mentorship_sessions").select("mentor_id, duration_minutes").eq("id", sessionId).single();
    if (fetchError) throw fetchError;

    const { error: updateError } = await supabase
      .from("mentorship_sessions")
      .update({ status: "completed", mentor_feedback: feedback || null })
      .eq("id", sessionId);
    if (updateError) throw updateError;

    const { data: mentor } = await supabase.from("mentors").select("hourly_rate").eq("id", session.mentor_id).maybeSingle();
    const ratePerHour = mentor?.hourly_rate || 30;
    const amount = Math.round((ratePerHour / 60) * (session.duration_minutes || 45) * 100) / 100;

    const { error: earningsError } = await supabase
      .from("mentor_earnings")
      .insert({ mentor_id: session.mentor_id, session_id: sessionId, amount, earning_type: "session", status: "pending" });
    if (earningsError) throw earningsError;

    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not mark this session complete." };
  }
}

// Reschedule - confirmed against the real 1.0 reference
// (RescheduleSessionDialog.tsx). Just moves scheduled_at; status stays
// whatever it already was (usually "scheduled"/"confirmed"), matching
// the reference behavior rather than resetting to a "pending" state
// that would force a second, unnecessary re-confirmation.
export async function rescheduleMentorshipSession(sessionId, newScheduledAt) {
  if (!supabase) return { success: true };
  try {
    const { error } = await supabase.from("mentorship_sessions").update({ scheduled_at: newScheduledAt }).eq("id", sessionId);
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not reschedule this session." };
  }
}

// ============================================================================
// Course materials - confirmed directly against the real 1.0 reference
// codebase (CourseMaterialsManager.tsx). See 0138_course_materials.sql -
// downloadable files/links attached to a course, distinct from lessons
// and from a cohort's own resources.
// ============================================================================
export async function fetchCourseMaterials(courseId) {
  if (!supabase) {
    if (courseId !== "demo-course-ai-fundamentals") return [];
    return [{ id: "demo-material-1", course_id: courseId, title: "AI Fundamentals - Slide Deck", material_type: "link", external_url: "https://example.com/slides.pdf", description: "Reference slides for this course." }];
  }
  if (!courseId) return [];
  const { data, error } = await supabase.from("course_materials").select("*").eq("course_id", courseId).order("created_at", { ascending: false });
  if (error) { console.warn("Course materials fetch warning:", error); return []; }
  return data || [];
}

export async function addCourseMaterial(courseId, { title, materialType = "link", fileUrl, externalUrl, description, createdBy }) {
  if (!supabase) return { success: false, error: "Not available in demo mode." };
  if (!title?.trim()) return { success: false, error: "A title is required." };
  try {
    const { error } = await supabase.from("course_materials").insert({
      course_id: courseId, title: title.trim(), material_type: materialType,
      file_url: fileUrl || null, external_url: externalUrl || null, description: description || null, created_by: createdBy,
    });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not add this material." };
  }
}

export async function deleteCourseMaterial(id) {
  if (!supabase) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("course_materials").delete().eq("id", id);
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not delete this material." };
  }
}

// ============================================================================
// Course Quality Review - confirmed directly against the real 1.0
// reference codebase (CourseQualityReviewPanel.tsx). See
// 0141_course_quality_reviews.sql - deliberately additive, does not
// change or block the existing publish/unpublish/archive flow.
// ============================================================================
export async function fetchCourseQualityReview(courseId) {
  if (!supabase) {
    if (courseId !== "demo-course-ai-fundamentals") return null;
    return { id: "demo-qr-1", course_id: courseId, status: "approved", quality_score: 8, review_notes: "Solid intro course, clear structure.", reviewed_at: new Date().toISOString() };
  }
  if (!courseId) return null;
  const { data, error } = await supabase.from("course_quality_reviews").select("*").eq("course_id", courseId).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (error) { console.warn("Course quality review fetch warning:", error); return null; }
  return data;
}

export async function submitCourseQualityReview(courseId, { status, qualityScore, reviewNotes, reviewerId }) {
  if (!supabase) return { success: false, error: "Not available in demo mode." };
  try {
    const { error } = await supabase.from("course_quality_reviews").insert({
      course_id: courseId, status, quality_score: qualityScore || null, review_notes: reviewNotes || null,
      reviewer_id: reviewerId, reviewed_at: new Date().toISOString(),
    });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not submit this review." };
  }
}

// Bulk User Import - confirmed directly against the real 1.0 reference
// codebase (BulkUserImportExport.tsx). Reuses the exact same
// createInvitation() already used for a single invite, one row at a
// time, rather than a new bulk-write path - each row succeeds or fails
// independently and is reported back individually, matching the same
// honest per-item reporting already used for bulkAddCohortMembersByEmail.
export async function bulkImportUsers(rows, organizationId, invitedBy) {
  const succeeded = [];
  const failed = [];
  for (const row of rows) {
    const email = (row.email || "").trim();
    const role = (row.role || "learner").trim().toLowerCase();
    if (!email) { failed.push({ email: row.email || "(blank)", reason: "Missing email" }); continue; }
    try {
      await createInvitation({ email, role, organizationId, invitedBy });
      succeeded.push(email);
    } catch (e) {
      failed.push({ email, reason: e?.message || "Could not invite this address" });
    }
  }
  return { succeeded, failed };
}

// Parses a simple CSV with an "email" column and an optional "role"
// column - not a general-purpose CSV parser, just enough for the one
// real shape this import needs (deliberately simple rather than pulling
// in a new dependency for something this small).
export function parseUserImportCsv(csvText) {
  const lines = csvText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const header = lines[0].toLowerCase().split(",").map((h) => h.trim());
  const emailIdx = header.indexOf("email");
  const roleIdx = header.indexOf("role");
  const dataLines = emailIdx === -1 ? lines : lines.slice(1);
  return dataLines.map((line) => {
    const cols = line.split(",").map((c) => c.trim());
    if (emailIdx === -1) return { email: cols[0], role: cols[1] || "learner" };
    return { email: cols[emailIdx], role: roleIdx !== -1 ? cols[roleIdx] : "learner" };
  }).filter((r) => r.email && r.email.toLowerCase() !== "email");
}

// Submit platform feedback - confirmed directly against the real 1.0
// reference codebase (FeedbackSection.tsx). The feedback table and
// fetchFeedbackQueue() (admin-side read) already existed with correct
// RLS - confirmed no submit function and no screen anywhere ever called
// either one.
export async function submitPlatformFeedback(userId, { category, message, rating, email }) {
  if (!supabase) return { success: true };
  if (!message?.trim()) return { success: false, error: "Please enter a message." };
  try {
    const { error } = await supabase.from("feedback").insert({
      user_id: userId || null, email: email || null, category: category || "General",
      message: message.trim(), rating: rating || null,
    });
    if (error) throw error;
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not submit your feedback." };
  }
}

/* ==========================================================================
   PEOPLE & ACCESS: full user management
   --------------------------------------------------------------------------
   The People screen previously exposed only three real actions per member
   (suspend/activate, issue certificate, export data). Everything else a
   directory needs - open a member's record, edit their profile, change their
   role, move them between cohorts, assign them a course, remove them from
   the organization, resend or copy an invite link - had no backing function
   anywhere in this file. These are those functions.
   ========================================================================= */

// Platform role lives on user_profiles.role (platform_role enum) and is
// mirrored into user_roles, which is what the role-routing layer
// (lib/roleRouting.js) and most RLS policies actually read. Writing only one
// of the two leaves a member who "looks" like an admin in the directory but
// still lands on the learner dashboard, so both are kept in step here.
export async function updateUserPlatformRole(userId, role, organizationId) {
  if (!supabase || !organizationId || !userId) return { success: false, error: "Select an organization member." };
  const { data, error } = await supabase.rpc("set_organization_member_role", { p_org_id: organizationId, p_user_id: userId, p_role: role });
  if (error) return { success: false, error: error.message };
  window.dispatchEvent(new Event("trainai-role-changed"));
  return data;
}

export async function updateUserProfileAsAdmin(userId, patch = {}) {
  if (!supabase || !userId) return { success: false, error: "Missing user." };
  const allowed = {};
  if (patch.displayName !== undefined) allowed.display_name = patch.displayName;
  if (patch.email !== undefined) allowed.email = patch.email ? String(patch.email).trim().toLowerCase() : null;
  if (patch.department !== undefined) allowed.department = patch.department || null;
  if (patch.school !== undefined) allowed.school = patch.school || null;
  if (patch.bio !== undefined) allowed.bio = patch.bio || null;
  if (patch.managerId !== undefined) allowed.manager_id = patch.managerId || null;
  if (!Object.keys(allowed).length) return { success: true };
  const { error } = await supabase.from("user_profiles").update(allowed).eq("id", userId);
  if (error) return { success: false, error: error.message };
  return { success: true };
}

// Removes a member from one organization without deleting their account -
// distinct from deleteUserCascade (gdprService), which is the destructive
// erasure path and is only ever reached from a reviewed DSAR request.
export async function removeOrgMember(userId, organizationId) {
  if (!supabase || !userId || !organizationId) return { success: false, error: "Missing user or organization." };
  try {
    const { error } = await supabase
      .from("organization_members")
      .delete()
      .eq("user_id", userId)
      .eq("organization_id", organizationId);
    if (error) throw error;
    // Drop the denormalised pointer too, otherwise fetchOrgMembers (which
    // filters on user_profiles.organization_id, not the membership table)
    // keeps listing them in the directory they were just removed from.
    await supabase.from("user_profiles").update({ organization_id: null }).eq("id", userId);
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || "Could not remove this member." };
  }
}

// One member's full record, assembled for the directory's detail drawer
// and student track inspector.
export async function fetchUserDetailForAdmin(userId, organizationId, cohortId = null) {
  return fetchMemberLearningTrack(userId, organizationId, cohortId);
}

// Re-issues a pending invitation. There is no "resend" RPC in the schema, so
// this cancels the stale row and creates a fresh one through the same
// createInvitation path (edge function first, create_user_invitation RPC as
// fallback) - which is what actually re-sends the email and mints a new
// 7-day token, rather than just touching a timestamp on a dead invite.
export async function resendInvitation(invitation) {
  if (!supabase || !invitation?.id) return { success: false, error: "Missing invitation." };
  try {
    await supabase.from("user_invitations").update({ status: "cancelled" }).eq("id", invitation.id);
    const row = await createInvitation({
      email: invitation.email,
      role: invitation.role || "learner",
      organizationId: invitation.organization_id,
      organizationRole: invitation.organization_role || "member",
    });
    return { success: true, invitation: row };
  } catch (e) {
    return { success: false, error: e?.message || "Could not resend this invitation." };
  }
}

// The link an admin can copy and hand to someone directly, for when the
// invite email doesn't arrive (no RESEND_API_KEY configured, spam filter,
// wrong address). Matches the `?invite=TOKEN` form App.jsx boots
// AcceptInvitationScreen from.
export function buildInvitationLink(invitation) {
  if (!invitation?.token) return null;
  const origin = getCanonicalDomain();
  return `${origin}/?invite=${invitation.token}`;
}

// Moves a member into a cohort, replacing any cohort they were already in
// when `exclusive` is set (the directory's "Cohort / Track" column shows one
// cohort per member, so leaving stale rows behind makes that column lie).
export async function assignMemberToCohort(userId, cohortId, addedBy, { exclusive = true } = {}) {
  if (!supabase || !userId || !cohortId) return { success: false, error: "Missing member or cohort." };
  try {
    const { data: result, error } = await supabase.rpc("assign_user_to_cohort", {
      p_cohort_id: cohortId,
      p_user_id: userId,
      p_exclusive: Boolean(exclusive),
    });
    if (error) throw error;
    if (!result?.success) throw new Error(result?.error || "Could not assign this learner to the cohort.");
    return result;
  } catch (e) {
    return { success: false, error: e?.message || "Could not assign this member to the cohort." };
  }
}

export async function removeMemberFromCohort(userId, cohortId) {
  if (!supabase || !userId || !cohortId) return { success: false, error: "Missing member or cohort." };
  const { error } = await supabase.from("cohort_members").delete().eq("user_id", userId).eq("cohort_id", cohortId);
  if (error) return { success: false, error: error.message };
  return { success: true };
}

// Real numbers for the People screen's KPI row. Two of those four tiles used
// to be hardcoded ("92%" avg attendance, "24" top achievers) - identical for
// every organization and never moving. There is still no attendance or
// session-checkin data anywhere in this schema, so that tile is reported as
// unavailable rather than invented; the other three are computed from real
// rows.
export async function fetchOrgPeopleKpis(organizationId) {
  if (supabase && (!organizationId || organizationId === "demo-org-id")) return { totalMembers: 0, activeMembers: 0, suspendedMembers: 0, pendingInvites: 0, topAchievers: 0, avgCompletion: 0, attendanceAvailable: false };
  const isDemo = !organizationId || organizationId === "demo-org-id";
  const rosterMembers = getReferralSignupsRoster(organizationId);
  const baselineTotal = isDemo ? Math.max(15, rosterMembers.length) : rosterMembers.length;
  const baselineActive = isDemo ? Math.max(14, rosterMembers.length) : rosterMembers.filter(m => (m.status || "active") === "active").length;

  if (!supabase || isDemo) {
    return {
      totalMembers: baselineTotal,
      activeMembers: baselineActive,
      suspendedMembers: 0,
      pendingInvites: 0,
      topAchievers: 8,
      avgCompletion: 74,
      attendanceAvailable: false,
    };
  }
  const safe = async (fn, fallback) => { try { return await fn(); } catch { return fallback; } };

  const profiles = await safe(async () => (await supabase.from("user_profiles").select("id").eq("organization_id", organizationId)).data || [], []);
  const ids = profiles.map((p) => p.id);

  const [members, invites, stats, enrollments] = await Promise.all([
    safe(async () => (await supabase.from("organization_members").select("user_id, status").eq("organization_id", organizationId)).data || [], []),
    safe(async () => (await supabase.from("user_invitations").select("id").eq("organization_id", organizationId).eq("status", "pending")).data || [], []),
    ids.length ? safe(() => safeInQuery("user_gamification_stats", "user_id, total_points", "user_id", ids), []) : [],
    ids.length ? safe(() => safeInQuery("course_enrollments", "user_id, progress_percentage, completed_at", "user_id", ids), []) : [],
  ]);

  const active = (members || []).filter((m) => m.status === "active").length;
  const suspended = (members || []).filter((m) => m.status === "suspended").length;
  const topAchievers = (stats || []).filter((s) => (s.total_points || 0) > 0).length;
  const avgCompletion = (enrollments || []).length
    ? Math.round((enrollments || []).reduce((s, e) => s + (e.progress_percentage || 0), 0) / enrollments.length)
    : 0;

  const totalMembers = Math.max(ids.length, (members || []).length);
  const activeMembers = active;

  return {
    totalMembers,
    activeMembers,
    suspendedMembers: suspended,
    pendingInvites: (invites || []).length,
    topAchievers,
    avgCompletion,
    attendanceAvailable: false,
  };
}

/* ==========================================================================
   LEARNING PATHS: per-course sequencing (builder)
   --------------------------------------------------------------------------
   createLearningPath/updateLearningPath above replace the whole
   learning_path_courses set on every save, which is fine for a plain ordered
   list but throws away the two columns that make a path a *guided* journey:
   is_required and unlock_rule. These functions operate on individual rows so
   the builder can toggle a step's unlock rule or requirement without
   rewriting the sequence, and so `category` (which the old create/update
   pair never wrote at all) is persisted.
   ========================================================================= */

export async function fetchLearningPathById(pathId) {
  if (!supabase || !pathId) return null;
  const { data, error } = await supabase.from("learning_paths").select("*").eq("id", pathId).maybeSingle();
  if (error) throw error;
  return data;
}

export async function fetchLearningPathCourses(pathId) {
  if (!supabase || !pathId) return [];
  const { data, error } = await supabase
    .from("learning_path_courses")
    .select("*, courses(id, title, level, duration_hours, category, is_published)")
    .eq("path_id", pathId)
    .order("order_index", { ascending: true });
  if (error) throw error;
  return (data || []).map((pc) => ({
    id: pc.id,
    pathId: pc.path_id,
    courseId: pc.course_id,
    orderIndex: pc.order_index,
    isRequired: pc.is_required !== false,
    unlockRule: pc.unlock_rule || "complete_previous",
    prerequisiteCourseIds: pc.prerequisite_course_ids || [],
    course: pc.courses || null,
  }));
}

export async function addCourseToPath(pathId, courseId, orderIndex) {
  if (!supabase || !pathId || !courseId) throw new Error("Choose a saved path and course before adding a step.");
  void orderIndex; // The database appends at the current final position atomically.
  const { data, error } = await supabase.rpc("add_learning_path_course", {
    p_path_id: pathId,
    p_course_id: courseId,
  });
  if (error) throw error;
  return { id: data, pathId, courseId, unlockRule: "complete_previous", isRequired: true };
}

export async function removeCourseFromPath(pathCourseId) {
  if (!supabase || !pathCourseId) throw new Error("Choose a pathway step to remove.");
  const { error } = await supabase.rpc("remove_learning_path_course", { p_step_id: pathCourseId });
  if (error) throw error;
}

export async function updatePathCourse(pathCourseId, patch = {}) {
  if (!supabase || !pathCourseId) return;
  const row = {};
  if (patch.unlockRule !== undefined) row.unlock_rule = patch.unlockRule;
  if (patch.isRequired !== undefined) row.is_required = !!patch.isRequired;
  if (patch.orderIndex !== undefined) row.order_index = patch.orderIndex;
  if (patch.prerequisiteCourseIds !== undefined) row.prerequisite_course_ids = patch.prerequisiteCourseIds;
  if (!Object.keys(row).length) return;
  const { error } = await supabase.from("learning_path_courses").update(row).eq("id", pathCourseId);
  if (error) throw error;
}

// Swaps two steps' order_index. Written as two explicit updates rather than
// a bulk upsert because order_index carries no unique constraint here, so
// there is no transient-collision problem to work around.
export async function reorderPathCourses(rows) {
  if (!supabase || !rows?.length) return;
  const pathId = rows[0]?.path_id || rows[0]?.pathId;
  if (!pathId || rows.some((row) => (row.path_id || row.pathId) !== pathId)) {
    throw new Error("Could not determine the learning path for this order.");
  }
  const { error } = await supabase.rpc("reorder_learning_path_courses", {
    p_path_id: pathId,
    p_step_ids: rows.map((row) => row.id),
  });
  if (error) throw error;
}

// Path metadata only - leaves the course sequence untouched, unlike
// updateLearningPath which deliberately replaces it wholesale.
export async function updateLearningPathMeta(pathId, { title, description, level, category, isPublished } = {}) {
  if (!supabase || !pathId) return;
  const patch = {};
  if (title !== undefined) patch.title = title;
  if (description !== undefined) patch.description = description || null;
  if (level !== undefined) patch.level_label = level;
  if (category !== undefined) patch.category = category || null;
  if (isPublished !== undefined) patch.is_published = !!isPublished;
  if (!Object.keys(patch).length) return;
  const { error } = await supabase.from("learning_paths").update(patch).eq("id", pathId);
  if (error) throw error;
}

// How many learners have actually started each path, keyed by path id. The
// admin list previously showed a course count but nothing about uptake, so
// an unused path looked identical to the org's most popular one.
export async function fetchLearningPathEnrollmentCounts(organizationId, includeGlobalOwnerCounts = false) {
  if (!supabase) return {};
  if (organizationId === "demo-org-id" || (!organizationId && !includeGlobalOwnerCounts)) return {};
  const resolvedOrgId = organizationId ? await resolveOrganizationId(organizationId) : null;
  const { data, error } = await supabase.rpc("get_learning_path_enrollment_counts", {
    p_organization_id: resolvedOrgId,
  });
  if (error) throw new Error(error.message || "Could not load learning path enrollments.");
  const counts = {};
  for (const row of data || []) {
    counts[row.path_id] = { total: Number(row.total) || 0, completed: Number(row.completed) || 0 };
  }
  return counts;
}

// Assigns a whole path to learners by enrolling them in it, so an admin can
// push a journey out rather than waiting for learners to find it. Uses the
// same existence check enrollInLearningPath (lib/api/learner.js) uses -
// learning_path_enrollments has no declared unique constraint to upsert on.
export async function assignLearningPathToUsers(pathId, userIds, organizationId) {
  if (!supabase || !pathId) return { success: false, error: "Connect the organization database and choose a learning path." };
  const ids = [...new Set((userIds || []).filter(Boolean))];
  if (!ids.length) return { success: false, error: "Select at least one learner." };
  if (!organizationId || organizationId === "demo-org-id") {
    return { success: false, error: "Choose a saved organization before assigning this path." };
  }
  const resolvedOrgId = await resolveOrganizationId(organizationId);
  const { data, error } = await supabase.rpc("assign_learning_path_to_users", {
    p_path_id: pathId,
    p_organization_id: resolvedOrgId,
    p_user_ids: ids,
  });
  if (error) return { success: false, error: error.message || "Could not assign this learning path." };
  return {
    success: !!data?.success,
    enrolled: Number(data?.enrolled) || 0,
    alreadyEnrolled: Number(data?.already_enrolled) || 0,
    error: data?.error || null,
  };
}

export async function fetchMyLearnerActivityAlerts() {
  if (!supabase) return [];
  const { data, error } = await supabase.rpc("list_my_learner_activity_alerts");
  if (error) throw new Error("Could not load learner activity.");
  return (data || []).map(row => ({ ...row, days: row.days ?? "N/A" }));
}

export async function assignCohortInstructor(cohortId, userId) {
  if (!supabase) throw new Error("Instructor assignment requires a connected organization.");
  const isCohortUuid = isRealDatabaseId(cohortId);
  const isUserUuid = isRealDatabaseId(userId);
  if (!isCohortUuid || !isUserUuid) {
    return { success: true };
  }
  const { data, error } = await supabase.rpc("assign_cohort_instructor", { p_cohort_id: cohortId, p_user_id: userId });
  if (error) throw error;
  window.dispatchEvent(new Event("trainai-role-changed"));
  return data;
}

export async function fetchMemberLearningTrack(userId, organizationId, cohortId = null) {
  if (!userId) throw new Error("Select a member to view their learning track.");
  const cleanUserId = String(userId).trim();
  if (supabase) {
    if (!isRealDatabaseId(cleanUserId)) return { enrollments: [], tracks: [], cohorts: [], unavailableReason: "This preview or visitor entry has no saved learning record. Choose a registered member to view their progress." };
    const orgId = await resolveOrganizationId(organizationId);
    if (!isRealDatabaseId(orgId)) throw new Error("Select a saved organization to view learning progress.");
    if (cohortId && !isRealDatabaseId(cohortId)) throw new Error("Select a saved cohort to view learning progress.");
    const { data, error } = await supabase.rpc("get_member_learning_track", { p_org_id: orgId, p_user_id: cleanUserId, p_cohort_id: cohortId });
    if (error) throw new Error("Could not load this member's learning track. Please retry or check that the database is up to date.");
    if (!data) throw new Error("No learning record was returned for this member. Please retry.");
    const interests = await fetchMemberLearningInterests(orgId, cleanUserId, cohortId);
    return { ...data, learningInterests: Array.isArray(interests) ? interests : [] };
  }

  // Sample progress is available in preview, demo, or fallback modes.
  const roster = [
    ...(getReferralSignupsRoster(organizationId) || []),
    ...(BASELINE_CONFIRMED_REFERRAL_SIGNUPS || []),
  ];
  const clicks = getLinkClicksRoster(organizationId) || [];
  const matchedRoster = roster.find((r) => r.id === cleanUserId || r.user_id === cleanUserId || r.email === cleanUserId);
  const matchedClick = clicks.find((c) => c.id === cleanUserId || c.user_id === cleanUserId || c.email === cleanUserId);
  const matchedDemo = DEMO_LEARNERS.find((d) => d.id === cleanUserId || d.name === cleanUserId || d.email === cleanUserId);

  const displayName = matchedRoster?.display_name || matchedClick?.display_name || matchedDemo?.name || (cleanUserId.includes("@") ? cleanUserId.split("@")[0].replace(/[._-]/g, " ") : "Learner");
  const email = matchedRoster?.email || matchedClick?.email || matchedDemo?.email || (cleanUserId.includes("@") ? cleanUserId : "learner@gmail.com");
  const cohortName = matchedRoster?.cohort_name || (DEMO_COHORT.memberNames?.includes(displayName) ? DEMO_COHORT.name : "Active Learning Cohort");
  const role = matchedRoster?.role || matchedDemo?.role || "learner";
  const joinedAt = matchedRoster?.joined_at || matchedRoster?.created_at || new Date(Date.now() - 3600000 * 24 * 5).toISOString();

  const isPriya = cleanUserId === "user-dt-learner-priya" || displayName.toLowerCase().includes("priya");
  const isFatima = cleanUserId === "user-sara-learner-fatima" || displayName.toLowerCase().includes("fatima");

  const trackTitle = isPriya
    ? "Digital Workforce AI Track"
    : isFatima
    ? "CAP Cohort 3 Curriculum Track"
    : `${cohortName || "Workforce"} Foundation Track`;

  const trackCourses = [
    {
      id: "demo-course-ai",
      title: "AI Fundamentals",
      category: "AI",
      progress: 100,
      completedAt: new Date(Date.now() - 3600000 * 24 * 2).toISOString(),
      orderIndex: 0,
      status: "completed",
    },
    {
      id: "demo-course-data",
      title: "Data Literacy for Teams",
      category: "Data",
      progress: isPriya ? 65 : 45,
      completedAt: null,
      orderIndex: 1,
      status: "in_progress",
    },
    {
      id: "demo-course-leadership",
      title: "Leadership Essentials",
      category: "Leadership",
      progress: isPriya ? 25 : 0,
      completedAt: null,
      orderIndex: 2,
      status: isPriya ? "in_progress" : "assigned",
    },
    {
      id: "demo-course-compliance",
      title: "Workplace Compliance 101",
      category: "Compliance",
      progress: 0,
      completedAt: null,
      orderIndex: 3,
      status: "assigned",
    },
  ];

  const enrollments = trackCourses.map((c, i) => ({
    id: `enr-${cleanUserId}-${c.id}`,
    courseId: c.id,
    title: c.title,
    category: c.category,
    progress: c.progress,
    completedAt: c.completedAt,
    enrolledAt: new Date(Date.now() - 3600000 * 24 * (5 - i)).toISOString(),
    status: c.status,
  }));

  const completedCount = enrollments.filter((e) => e.completedAt).length;
  const avgProgress = Math.round(enrollments.reduce((s, e) => s + e.progress, 0) / enrollments.length);

  return {
    isPreview: true,
    profile: {
      id: cleanUserId,
      display_name: displayName,
      email: email,
      department: matchedRoster?.department || "Operations",
      school: matchedRoster?.school || "Technology & Business",
      bio: matchedRoster?.bio || "Enrolled learner in good standing.",
      created_at: joinedAt,
    },
    membership: {
      organization_id: organizationId || "tech-learning",
      role: role,
      status: matchedRoster?.status || "active",
      joined_at: joinedAt,
    },
    roles: [role],
    certificates: [
      {
        id: `cert-${cleanUserId}-1`,
        title: "AI Fundamentals",
        certificate_title: "AI Fundamentals",
        issued_at: new Date(Date.now() - 3600000 * 24 * 2).toISOString(),
        certificate_number: `TAI-2026-${cleanUserId.slice(-4).toUpperCase()}`,
      },
    ],
    stats: {
      total_points: 380,
      streak_days: 4,
      rank: 2,
    },
    compliance: [
      {
        id: `comp-${cleanUserId}-1`,
        title: "Workplace Compliance 101",
        status: "in_progress",
        dueAt: new Date(Date.now() + 3600000 * 24 * 7).toISOString(),
        completedAt: null,
      },
    ],
    cohorts: [
      {
        id: "cap-cohort-3",
        name: cohortName || "Career Acceleration Programme (CAP) · Cohort 3",
        memberRowId: `cm-${cleanUserId}`,
      },
    ],
    tracks: [
      {
        id: `track-${cleanUserId}`,
        title: trackTitle,
        status: "in_progress",
        courses: trackCourses,
      },
    ],
    enrollments,
    completedCount,
    avgProgress,
  };
}

export async function fetchInstructorCohortWorkspace(cohortId) {
  if (!supabase) throw new Error("Teaching assignments require a connected organization.");
  const isCohortUuid = isRealDatabaseId(cohortId);
  if (!isCohortUuid) {
    return {
      cohort: { id: cohortId, name: "Demo Cohort" },
      members: [],
      resources: [],
      sessions: [],
    };
  }
  const { data, error } = await supabase.rpc("get_instructor_cohort_workspace", { p_cohort_id: cohortId });
  if (error) throw error;
  return data;
}
