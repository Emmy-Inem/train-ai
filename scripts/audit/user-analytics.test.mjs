import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { mapLearnerScreenToFeature, LEARNER_FEATURE_CATALOG, formatFeatureLabel } from "../../src/lib/analyticsTracker.js";

test("fetchUserFeatureAnalytics uses RPC, propagates auth errors, and falls back when RPC is undeployed", async () => {
  const source = fs.readFileSync("src/lib/api/userAnalytics.js", "utf8")
    .replace(/^import .*$/gm, "")
    .replace(/export async function /g, "async function ");

  const runWithSupabase = (supabaseMock) => {
    const context = { supabase: supabaseMock, LEARNER_FEATURE_CATALOG, console };
    vm.createContext(context);
    vm.runInContext(source + "; globalThis.fetchUserFeatureAnalytics = fetchUserFeatureAnalytics;", context);
    return context.fetchUserFeatureAnalytics;
  };

  // 1. Auth errors must propagate (never mask 42501 / permission denied)
  const fetchDenied = runWithSupabase({
    rpc: async () => ({ data: null, error: { code: "42501", message: "Not authorized" } }),
  });
  await assert.rejects(fetchDenied("org-1", 30), /Not authorized/);

  // 2. Missing RPC (PGRST202) triggers direct-table fallback cleanly
  const makeTableQuery = (rows) => {
    const q = {
      select: () => q,
      eq: () => q,
      in: () => q,
      gte: () => q,
      order: () => q,
      limit: () => q,
      then: (res) => Promise.resolve({ data: rows, error: null }).then(res),
    };
    return q;
  };
  const fetchFallback = runWithSupabase({
    rpc: async (name) => {
      if (name === "get_user_feature_analytics") {
        return { data: null, error: { code: "PGRST202", message: "Could not find the function public.get_user_feature_analytics in the schema cache" } };
      }
      return { data: [{ user_id: "u1", email: "u1@gmail.com", member_status: "active" }], error: null };
    },
    from: (table) => {
      if (table === "organization_members") return makeTableQuery([{ user_id: "u1", status: "active" }, { user_id: "u2", status: "active" }]);
      if (table === "user_profiles") {
        return makeTableQuery([
          { id: "u1", display_name: "Alice", role: "learner", last_active_at: new Date().toISOString() },
          { id: "u2", display_name: "Bob", role: "learner", last_active_at: null },
        ]);
      }
      if (table === "ai_usage_events") return makeTableQuery([{ user_id: "u1", feature: "ai_coach", created_at: new Date().toISOString() }]);
      return makeTableQuery([]);
    },
  });
  const fbRes = await fetchFallback("org-1", 30);
  assert.equal(fbRes.source, "fallback");
  assert.equal(fbRes.summary.totalLearners, 2);
  assert.equal(fbRes.summary.dormantUsers, 1);
  assert.equal(fbRes.features.find((f) => f.key === "ai_coach").uniqueUsers, 1);
  assert.equal(fbRes.features.find((f) => f.key === "study_groups").status, "unused");
});

test("mapLearnerScreenToFeature maps every learner screen to canonical feature keys", () => {
  assert.equal(mapLearnerScreenToFeature("courses"), "courses_catalog");
  assert.equal(mapLearnerScreenToFeature("lesson"), "lesson_player");
  assert.equal(mapLearnerScreenToFeature("ai", {}, "coach"), "ai_coach");
  assert.equal(mapLearnerScreenToFeature("ai", {}, "quiz"), "ai_quiz_generator");
  assert.equal(mapLearnerScreenToFeature("aiQuiz"), "ai_quiz_generator");
  assert.equal(mapLearnerScreenToFeature("learningPaths"), "learning_paths");
  assert.equal(mapLearnerScreenToFeature("studyGroup"), "study_groups");
  assert.equal(mapLearnerScreenToFeature("mentors"), "mentorship_sessions");
  assert.equal(mapLearnerScreenToFeature("messages"), "direct_messages");
  assert.equal(mapLearnerScreenToFeature("leaderboard"), "leaderboard");
  assert.equal(mapLearnerScreenToFeature("notifications"), "notifications");
  assert.equal(mapLearnerScreenToFeature("settings"), "learning_goals");
  assert.equal(mapLearnerScreenToFeature("community", { tab: "forums" }), "forums");
  assert.ok(LEARNER_FEATURE_CATALOG.length >= 19);
  assert.equal(formatFeatureLabel("ai_coach"), "AI Coach Tutor");
});

test("User analytics migration replays cleanly, tracks activity, enforces multi-tenant auth, and identifies unused features", async () => {
  const db = new PGlite({ extensions: { pgcrypto } });
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls; create role authenticator;
      create schema auth; create schema extensions; create schema storage;
      create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb default '{}', created_at timestamptz default now());
      create table auth.mfa_factors(user_id uuid, status text);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      create function auth.role() returns text language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'authenticated') $$;
      create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}') $$;
      create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, metadata jsonb);
      alter table storage.objects enable row level security;
      grant usage on schema public, auth, storage to anon, authenticated, service_role;
      alter default privileges in schema public grant select, insert, update, delete on tables to authenticated;
      alter default privileges in schema public grant all on tables to service_role;
      alter default privileges in schema public grant usage, select on sequences to authenticated, service_role;
    `);

    const skip = new Set([
      "202611200001_remove_demo_and_test_data.sql",
      "202611280001_remove_demo_organizations.sql",
      "202611280003_ensure_sara_foundation_organization.sql",
    ]);
    for (const file of fs.readdirSync("supabase/migrations").filter((x) => x.endsWith(".sql")).sort()) {
      if (skip.has(file)) continue;
      let sql = fs.readFileSync("supabase/migrations/" + file, "utf8");
      if (file === "202611290001_strict_multi_tenant_isolation_and_sara_cleanup.sql") {
        sql = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION")).replace(/COMMIT;\s*$/, "");
      }
      await db.exec(sql);
    }

    const ownerId = "40000000-0000-4000-8000-000000000001";
    const orgA = "40000000-0000-4000-8000-000000000010";
    const orgB = "40000000-0000-4000-8000-000000000011";
    const adminA = "40000000-0000-4000-8000-000000000002";
    const learnerA = "40000000-0000-4000-8000-000000000003";
    const learnerB = "40000000-0000-4000-8000-000000000004";

    const baselineCount = (await db.query("select count(*)::int as c from user_profiles")).rows[0].c;

    for (const id of [orgA, orgB]) {
      await db.query("insert into organizations(id, name, slug) values($1, $2, $3)", [id, id, id]);
    }
    for (const [id, email, orgId, role] of [
      [ownerId, "trainailtd@gmail.com", orgA, "super_admin"],
      [adminA, "admina@example.invalid", orgA, "admin"],
      [learnerA, "learnera@example.invalid", orgA, "learner"],
      [learnerB, "learnerb@example.invalid", orgB, "learner"],
    ]) {
      await db.query("insert into auth.users(id, email) values($1, $2)", [id, email]);
      await db.query(
        `insert into user_profiles(id, display_name, organization_id, role, last_active_at)
         values($1, $2, $3, $4, now() - interval '20 days')
         on conflict (id) do update set
           display_name = excluded.display_name,
           organization_id = excluded.organization_id,
           role = excluded.role,
           last_active_at = excluded.last_active_at`,
        [id, email, orgId, role]
      );
      await db.query("insert into user_roles(user_id, role) values($1, $2) on conflict do nothing", [id, role]);
      await db.query("insert into organization_members(organization_id, user_id, role, status) values($1, $2, $3, 'active') on conflict do nothing", [orgId, id, role === "admin" ? "admin" : "member"]);
    }

    const setActor = async (uid, roleName = "authenticated") => {
      await db.exec("reset role");
      await db.query("select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', $2, false)", [
        uid || "",
        JSON.stringify({ sub: uid, role: roleName, aal: "aal2" }),
      ]);
      await db.exec(`set role ${roleName}`);
    };

    // 1. Learner A records screen_view on AI Coach via track_user_activity
    await setActor(learnerA);
    await db.query("select track_user_activity('screen_view', $1::jsonb)", [
      JSON.stringify({ feature: "ai_coach", screen: "ai", session_id: "ses_test_1" }),
    ]);

    // 2. Authorization checks: learners cannot query analytics; Org A admin cannot query Org B or platform-wide
    await assert.rejects(db.query("select get_user_feature_analytics($1, 30)", [orgA]), /Not authorized/);
    await setActor(adminA);
    await assert.rejects(db.query("select get_user_feature_analytics($1, 30)", [orgB]), /Not authorized/);
    await assert.rejects(db.query("select get_user_feature_analytics(null, 30)"), /Platform Owner/);

    // 3. Org A admin gets Org A analytics: AI Coach used by learnerA, study_groups completely unused
    const orgARes = (await db.query("select get_user_feature_analytics($1, 30) as payload", [orgA])).rows[0].payload;
    assert.equal(orgARes.summary.totalLearners, 3); // ownerId, adminA, learnerA in orgA
    assert.equal(orgARes.summary.totalEvents, 1);
    const aiCoach = orgARes.features.find((f) => f.key === "ai_coach");
    const studyGroups = orgARes.features.find((f) => f.key === "study_groups");
    assert.equal(aiCoach.uniqueUsers, 1);
    assert.equal(aiCoach.totalUses, 1);
    assert.equal(studyGroups.uniqueUsers, 0);
    assert.equal(studyGroups.status, "unused");
    assert.equal(orgARes.recentEvents.length, 1);
    assert.equal(orgARes.recentEvents[0].feature, "ai_coach");

    // 4. Platform Owner gets platform-wide analytics across both Org A and Org B
    await setActor(ownerId);
    const platformRes = (await db.query("select get_user_feature_analytics(null, 30) as payload")).rows[0].payload;
    assert.equal(platformRes.summary.totalLearners, baselineCount + 4);
    assert.ok(platformRes.summary.totalEvents >= 1);
  } finally {
    await db.close();
  }
});
