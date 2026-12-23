import { supabase } from "../supabaseClient.js";
import { LEARNER_FEATURE_CATALOG } from "../analyticsTracker.js";

function emptyAnalyticsPayload(days = 30) {
  return {
    summary: {
      totalLearners: 0,
      dau: 0,
      wau: 0,
      mau: 0,
      dormantUsers: 0,
      totalEvents: 0,
      totalLearningMinutes: 0,
      windowDays: days,
    },
    features: LEARNER_FEATURE_CATALOG.map((f) => ({
      ...f,
      uniqueUsers: 0,
      totalUses: 0,
      recentUses: 0,
      adoptionRate: 0,
      lastUsedAt: null,
      status: "unused",
    })),
    dailyTrend: [],
    hourlyActivity: Array.from({ length: 24 }, (_, hour) => ({ hour, events: 0 })),
    learners: [],
    recentEvents: [],
    source: "rpc",
  };
}

function normalizeRpcPayload(raw, days = 30) {
  const base = emptyAnalyticsPayload(days);
  if (!raw || typeof raw !== "object") return base;

  const returnedByKey = new Map(
    (Array.isArray(raw.features) ? raw.features : []).map((f) => [f.key, f])
  );
  const totalLearners = Number(raw.summary?.totalLearners || 0);

  const features = LEARNER_FEATURE_CATALOG.map((meta) => {
    const match = returnedByKey.get(meta.key);
    if (match) {
      return {
        ...meta,
        ...match,
        uniqueUsers: Number(match.uniqueUsers || 0),
        totalUses: Number(match.totalUses || 0),
        recentUses: Number(match.recentUses || 0),
        adoptionRate: Number(match.adoptionRate || 0),
      };
    }
    return {
      ...meta,
      uniqueUsers: 0,
      totalUses: 0,
      recentUses: 0,
      adoptionRate: totalLearners > 0 ? 0 : 0,
      lastUsedAt: null,
      status: "unused",
    };
  });

  // Sort ascending by uniqueUsers then totalUses so most unused features are clear
  features.sort((a, b) => (a.uniqueUsers - b.uniqueUsers) || (a.totalUses - b.totalUses) || a.label.localeCompare(b.label));

  return {
    summary: { ...base.summary, ...(raw.summary || {}) },
    features,
    dailyTrend: Array.isArray(raw.dailyTrend) ? raw.dailyTrend : [],
    hourlyActivity: Array.isArray(raw.hourlyActivity) && raw.hourlyActivity.length ? raw.hourlyActivity : base.hourlyActivity,
    learners: Array.isArray(raw.learners) ? raw.learners : [],
    recentEvents: Array.isArray(raw.recentEvents) ? raw.recentEvents : [],
    source: "rpc",
  };
}

function isMissingRpcError(error) {
  if (!error) return false;
  const code = String(error.code || "");
  const msg = String(error.message || "").toLowerCase();
  return (
    code === "PGRST202" ||
    code === "42883" ||
    msg.includes("get_user_feature_analytics") ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist")
  );
}

/**
 * Fallback direct-table aggregator used strictly when the server RPC migration
 * has not yet been applied to the remote Supabase project. Never fabricates data.
 */
async function fallbackAggregateUserAnalytics(organizationId, days = 30) {
  const cutoffMs = days > 0 ? Date.now() - days * 86400000 : 0;
  const cutoffIso = cutoffMs > 0 ? new Date(cutoffMs).toISOString() : "1970-01-01T00:00:00.000Z";

  // 1. Resolve scoped member user IDs + profile activity timestamps
  const scopedIds = new Set();
  const profileMap = new Map();

  if (organizationId) {
    const [omRes, upRes] = await Promise.allSettled([
      supabase.from("organization_members").select("user_id, status").eq("organization_id", organizationId),
      supabase.from("user_profiles").select("id, display_name, role, last_active_at, created_at").eq("organization_id", organizationId),
    ]);
    const suspendedIds = new Set();
    if (omRes.status === "fulfilled" && Array.isArray(omRes.value.data)) {
      for (const row of omRes.value.data) {
        if (row.status === "suspended") suspendedIds.add(row.user_id);
        else if (row.user_id) scopedIds.add(row.user_id);
      }
    }
    if (upRes.status === "fulfilled" && Array.isArray(upRes.value.data)) {
      for (const row of upRes.value.data) {
        if (row.id && !suspendedIds.has(row.id)) {
          scopedIds.add(row.id);
          profileMap.set(row.id, row);
        }
      }
    }
    const missingProfileIds = [...scopedIds].filter((id) => !profileMap.has(id));
    if (missingProfileIds.length > 0) {
      for (let i = 0; i < missingProfileIds.length; i += 100) {
        const { data } = await supabase
          .from("user_profiles")
          .select("id, display_name, role, last_active_at, created_at")
          .in("id", missingProfileIds.slice(i, i + 100));
        for (const row of data || []) {
          profileMap.set(row.id, row);
        }
      }
    }
  } else {
    const { data, error } = await supabase
      .from("user_profiles")
      .select("id, display_name, role, last_active_at, created_at")
      .limit(2000);
    if (error) throw error;
    for (const row of data || []) {
      scopedIds.add(row.id);
      profileMap.set(row.id, row);
    }
  }

  const totalLearners = scopedIds.size;
  if (totalLearners === 0) return { ...emptyAnalyticsPayload(days), source: "fallback" };

  const inScope = (uid) => !!uid && scopedIds.has(uid);
  const nowMs = Date.now();
  let dau = 0;
  let wau = 0;
  let mau = 0;
  let dormantUsers = 0;

  for (const uid of scopedIds) {
    const p = profileMap.get(uid);
    const ts = p?.last_active_at ? new Date(p.last_active_at).getTime() : 0;
    const ageDays = ts > 0 ? (nowMs - ts) / 86400000 : Infinity;
    if (ageDays <= 1) dau++;
    if (ageDays <= 7) wau++;
    if (ageDays <= 30) mau++;
    if (ageDays > 14) dormantUsers++;
  }

  // Query real engagement tables safely in parallel
  const [
    enrollRes,
    lessonRes,
    aiUsageRes,
    aiConvRes,
    quizRes,
    lpRes,
    cohortMemRes,
    cohortPostRes,
    commRes,
    sgMemRes,
    sgMsgRes,
    mentorSessRes,
    sessReqRes,
    mentorMsgRes,
    assessRes,
    certRes,
    noteRes,
    reviewRes,
    dailyRes,
    forumRes,
    uaRes,
  ] = await Promise.allSettled([
    supabase.from("course_enrollments").select("user_id, enrolled_at").limit(5000),
    supabase.from("lesson_progress").select("user_id, is_completed, completed_at, time_spent_minutes").limit(5000),
    supabase.from("ai_usage_events").select("user_id, feature, created_at").limit(5000),
    supabase.from("ai_conversations").select("user_id, created_at").limit(2000),
    supabase.from("quiz_attempts").select("user_id, started_at, completed_at").limit(3000),
    supabase.from("learning_path_enrollments").select("user_id, enrolled_at").limit(3000),
    supabase.from("cohort_members").select("user_id, added_at").limit(3000),
    supabase.from("cohort_posts").select("author_id, created_at").limit(3000),
    supabase.from("community_posts").select("user_id, created_at").limit(3000),
    supabase.from("study_group_members").select("user_id, joined_at").limit(3000),
    supabase.from("study_group_messages").select("sender_id, created_at").limit(3000),
    supabase.from("mentorship_sessions").select("learner_id, scheduled_at").limit(2000),
    supabase.from("session_requests").select("learner_id, created_at").limit(2000),
    supabase.from("mentor_messages").select("sender_id, created_at").limit(3000),
    supabase.from("assessment_attempts").select("user_id, completed_at").limit(3000),
    supabase.from("certificates").select("user_id, issued_at").limit(3000),
    supabase.from("course_notes").select("user_id, updated_at").limit(2000),
    supabase.from("course_reviews").select("user_id, created_at").limit(2000),
    supabase.from("daily_login_rewards").select("user_id, claimed_date").limit(3000),
    supabase.from("forum_posts").select("author_id, created_at").limit(2000),
    supabase.from("user_analytics").select("id, user_id, activity_type, activity_data, created_at").gte("created_at", cutoffIso).order("created_at", { ascending: false }).limit(2000),
  ]);

  const rowsOf = (res) => (res.status === "fulfilled" && !res.value.error && Array.isArray(res.value.data) ? res.value.data : []);

  const bucket = new Map(
    LEARNER_FEATURE_CATALOG.map((f) => [
      f.key,
      { users: new Set(), totalUses: 0, recentUses: 0, lastUsedAt: null },
    ])
  );

  const recordHit = (featureKey, userId, ts) => {
    if (!inScope(userId)) return;
    const entry = bucket.get(featureKey);
    if (!entry) return;
    entry.users.add(userId);
    entry.totalUses += 1;
    if (ts) {
      const ms = new Date(ts).getTime();
      if (!isNaN(ms)) {
        if (ms >= cutoffMs) entry.recentUses += 1;
        if (!entry.lastUsedAt || ms > new Date(entry.lastUsedAt).getTime()) {
          entry.lastUsedAt = new Date(ms).toISOString();
        }
      }
    }
  };

  for (const r of rowsOf(enrollRes)) recordHit("courses_catalog", r.user_id, r.enrolled_at);

  let totalLearningMinutes = 0;
  for (const r of rowsOf(lessonRes)) {
    if (!inScope(r.user_id)) continue;
    totalLearningMinutes += Number(r.time_spent_minutes || 0);
    if (r.is_completed) recordHit("lesson_player", r.user_id, r.completed_at);
  }

  for (const r of rowsOf(aiConvRes)) recordHit("ai_coach", r.user_id, r.created_at);
  for (const r of rowsOf(aiUsageRes)) {
    const fk = r.feature === "ai_quiz" || r.feature === "quiz_generator" ? "ai_quiz_generator" : "ai_coach";
    recordHit(fk, r.user_id, r.created_at);
  }
  for (const r of rowsOf(quizRes)) recordHit("ai_quiz_generator", r.user_id, r.completed_at || r.started_at);
  for (const r of rowsOf(lpRes)) recordHit("learning_paths", r.user_id, r.enrolled_at);
  for (const r of rowsOf(cohortMemRes)) recordHit("cohorts", r.user_id, r.added_at);
  for (const r of rowsOf(cohortPostRes)) recordHit("cohorts", r.author_id, r.created_at);
  for (const r of rowsOf(commRes)) recordHit("community_feed", r.user_id, r.created_at);
  for (const r of rowsOf(sgMemRes)) recordHit("study_groups", r.user_id, r.joined_at);
  for (const r of rowsOf(sgMsgRes)) recordHit("study_groups", r.sender_id, r.created_at);
  for (const r of rowsOf(mentorSessRes)) recordHit("mentorship_sessions", r.learner_id, r.scheduled_at);
  for (const r of rowsOf(sessReqRes)) recordHit("mentorship_sessions", r.learner_id, r.created_at);
  for (const r of rowsOf(mentorMsgRes)) recordHit("direct_messages", r.sender_id, r.created_at);
  for (const r of rowsOf(assessRes)) recordHit("course_assessments", r.user_id, r.completed_at);
  for (const r of rowsOf(certRes)) recordHit("certificates", r.user_id, r.issued_at);
  for (const r of rowsOf(noteRes)) recordHit("course_notes", r.user_id, r.updated_at);
  for (const r of rowsOf(reviewRes)) recordHit("course_reviews", r.user_id, r.created_at);
  for (const r of rowsOf(dailyRes)) recordHit("daily_rewards", r.user_id, r.claimed_date);
  for (const r of rowsOf(forumRes)) recordHit("forums", r.author_id, r.created_at);

  const uaRows = rowsOf(uaRes).filter((r) => inScope(r.user_id));
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, events: 0 }));
  for (const r of uaRows) {
    const fk = r.activity_data?.feature || r.activity_type;
    recordHit(fk, r.user_id, r.created_at);
    const h = new Date(r.created_at).getUTCHours();
    if (!isNaN(h) && hourly[h]) hourly[h].events += 1;
  }

  const features = LEARNER_FEATURE_CATALOG.map((meta) => {
    const stats = bucket.get(meta.key);
    const uniqueUsers = stats.users.size;
    const adoptionRate = totalLearners > 0 ? Math.round((uniqueUsers / totalLearners) * 1000) / 10 : 0;
    let status = "popular";
    if (uniqueUsers === 0 && stats.totalUses === 0) status = "unused";
    else if (adoptionRate < 10) status = "underutilized";
    else if (adoptionRate < 40) status = "moderate";
    return {
      ...meta,
      uniqueUsers,
      totalUses: stats.totalUses,
      recentUses: stats.recentUses,
      adoptionRate,
      lastUsedAt: stats.lastUsedAt,
      status,
    };
  }).sort((a, b) => (a.uniqueUsers - b.uniqueUsers) || (a.totalUses - b.totalUses) || a.label.localeCompare(b.label));

  // Daily trend over min(days, 14) days
  const trendDays = days > 0 ? Math.min(Math.max(days, 7), 30) : 14;
  const dayMap = new Map();
  for (let i = trendDays - 1; i >= 0; i--) {
    const d = new Date(nowMs - i * 86400000);
    const key = d.toISOString().slice(0, 10);
    dayMap.set(key, {
      date: key,
      label: d.toLocaleDateString(undefined, { month: "short", day: "2-digit" }),
      activeSet: new Set(),
      events: 0,
    });
  }
  const addDaily = (ts, uid) => {
    if (!ts || !inScope(uid)) return;
    const key = new Date(ts).toISOString().slice(0, 10);
    const entry = dayMap.get(key);
    if (entry) {
      entry.activeSet.add(uid);
      entry.events += 1;
    }
  };
  for (const r of uaRows) addDaily(r.created_at, r.user_id);
  for (const r of rowsOf(enrollRes)) addDaily(r.enrolled_at, r.user_id);
  for (const r of rowsOf(lessonRes)) if (r.completed_at) addDaily(r.completed_at, r.user_id);
  for (const r of rowsOf(quizRes)) addDaily(r.started_at, r.user_id);
  for (const r of rowsOf(commRes)) addDaily(r.created_at, r.user_id);

  const dailyTrend = [...dayMap.values()].map((d) => ({
    date: d.date,
    label: d.label,
    activeUsers: d.activeSet.size,
    events: d.events,
  }));

  // Learner breakdown
  const learnerInteraction = new Map();
  const incLearner = (uid, key) => {
    if (!inScope(uid)) return;
    const cur = learnerInteraction.get(uid) || { enrollments: 0, lessonsCompleted: 0, trackedEvents: 0 };
    cur[key] += 1;
    learnerInteraction.set(uid, cur);
  };
  for (const r of rowsOf(enrollRes)) incLearner(r.user_id, "enrollments");
  for (const r of rowsOf(lessonRes)) if (r.is_completed) incLearner(r.user_id, "lessonsCompleted");
  for (const r of uaRows) incLearner(r.user_id, "trackedEvents");

  const learners = [...scopedIds].map((uid) => {
    const p = profileMap.get(uid);
    const counts = learnerInteraction.get(uid) || { enrollments: 0, lessonsCompleted: 0, trackedEvents: 0 };
    const ts = p?.last_active_at ? new Date(p.last_active_at).getTime() : 0;
    const isDormant = !ts || (nowMs - ts) / 86400000 > 14;
    return {
      id: uid,
      name: p?.display_name || "Learner",
      email: null,
      role: p?.role || "learner",
      lastActiveAt: p?.last_active_at || null,
      sessions: 0,
      enrollments: counts.enrollments,
      lessonsCompleted: counts.lessonsCompleted,
      trackedEvents: counts.trackedEvents,
      topFeature: null,
      isDormant,
    };
  })
    .sort((a, b) => (b.trackedEvents + b.lessonsCompleted + b.enrollments) - (a.trackedEvents + a.lessonsCompleted + a.enrollments))
    .slice(0, 60);

  const recentEvents = uaRows.slice(0, 20).map((r) => ({
    id: r.id,
    userName: profileMap.get(r.user_id)?.display_name || "Learner",
    activityType: r.activity_type,
    feature: r.activity_data?.feature || r.activity_type,
    createdAt: r.created_at,
  }));

  return {
    summary: {
      totalLearners,
      dau,
      wau,
      mau,
      dormantUsers,
      totalEvents: uaRows.length,
      totalLearningMinutes: Math.round(totalLearningMinutes * 10) / 10,
      windowDays: days,
    },
    features,
    dailyTrend,
    hourlyActivity: hourly,
    learners,
    recentEvents,
    source: "fallback",
  };
}

/**
 * Fetches comprehensive learner activity, feature adoption, and most unused
 * features analytics for either a single organization (`organizationId`) or the
 * entire platform (`organizationId = null`, Platform Owner only).
 */
export async function fetchUserFeatureAnalytics(organizationId = null, days = 30) {
  if (!supabase || organizationId === "demo-org-id") {
    return emptyAnalyticsPayload(days);
  }
  const cleanOrgId = organizationId && String(organizationId).trim() ? String(organizationId).trim() : null;
  const { data, error } = await supabase.rpc("get_user_feature_analytics", {
    p_organization_id: cleanOrgId,
    p_days: days,
  });

  if (!error && data && typeof data === "object") {
    return normalizeRpcPayload(data, days);
  }

  if (isMissingRpcError(error)) {
    return fallbackAggregateUserAnalytics(cleanOrgId, days);
  }

  throw error || new Error("Could not load user analytics.");
}
