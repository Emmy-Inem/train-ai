import { supabase } from "./supabaseClient.js";

/**
 * Canonical catalog of learner-facing features on Train AI.
 * Keeping every feature listed here ensures zero-usage features appear
 * prominently in Admin "Most Unused Features" telemetry instead of being
 * silently omitted from aggregate event queries.
 */
export const LEARNER_FEATURE_CATALOG = [
  { key: "courses_catalog", label: "Courses Catalog & Enrollments", category: "Core Learning", description: "Browsing courses and enrolling into training programs" },
  { key: "lesson_player", label: "Video Lessons & Completions", category: "Core Learning", description: "Watching lessons and marking modules complete" },
  { key: "ai_coach", label: "AI Coach Tutor", category: "AI Tools", description: "1-on-1 conversational tutoring with Train AI Coach" },
  { key: "ai_quiz_generator", label: "AI Quiz Generator", category: "AI Tools", description: "Generating and completing AI practice quizzes" },
  { key: "learning_paths", label: "Structured Learning Paths", category: "Core Learning", description: "Following multi-course career pathway tracks" },
  { key: "cohorts", label: "Cohort Hub & Sessions", category: "Community & Peer", description: "Participating in cohort updates, schedule, and live sessions" },
  { key: "community_feed", label: "Community Feed & Posts", category: "Community & Peer", description: "Publishing updates, questions, comments, and reactions" },
  { key: "study_groups", label: "Peer Study Groups", category: "Community & Peer", description: "Joining study groups and posting group study messages" },
  { key: "mentorship_sessions", label: "1-on-1 Mentorship Booking", category: "Community & Peer", description: "Requesting and attending sessions with instructors/mentors" },
  { key: "direct_messages", label: "Direct Messaging", category: "Community & Peer", description: "One-on-one chat messages with instructors and peers" },
  { key: "course_assessments", label: "Course Assessments & Exams", category: "Assessments & Credentials", description: "Completing graded end-of-course assessments" },
  { key: "certificates", label: "Certificates & Credentials", category: "Assessments & Credentials", description: "Earning, viewing, or requesting verified completion certificates" },
  { key: "course_notes", label: "Course & Lesson Notes", category: "Core Learning", description: "Saving study notes inside courses or timestamped video lessons" },
  { key: "course_reviews", label: "Course Ratings & Reviews", category: "Assessments & Credentials", description: "Submitting star ratings and course reviews" },
  { key: "bookmarks", label: "Saved Course Bookmarks", category: "Core Learning", description: "Bookmarking courses for later study" },
  { key: "daily_rewards", label: "Daily Login Rewards", category: "Retention & Account", description: "Claiming daily login streak rewards" },
  { key: "leaderboard", label: "Leaderboard & Ranks", category: "Retention & Account", description: "Checking XP rankings against cohort/org peers" },
  { key: "forums", label: "Discussion Forums & Q&A", category: "Community & Peer", description: "Posting threads and replies inside topic forums" },
  { key: "notifications", label: "Notifications Center", category: "Retention & Account", description: "Checking in-app activity alerts and announcements" },
  { key: "learning_goals", label: "Weekly Study Goals & Profile", category: "Retention & Account", description: "Setting weekly learning targets and profile preferences" },
];

export const FEATURE_CATALOG_BY_KEY = Object.fromEntries(
  LEARNER_FEATURE_CATALOG.map((item) => [item.key, item])
);

const SESSION_KEY = "ta_analytics_session_id_v1";
const DEDUPE_WINDOW_MS = 30_000;
const _recentScreenHits = new Map();

export function getAnalyticsSessionId() {
  if (typeof window === "undefined") return "ssr-session";
  try {
    let existing = window.sessionStorage?.getItem(SESSION_KEY);
    if (!existing) {
      existing = `ses_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
      window.sessionStorage?.setItem(SESSION_KEY, existing);
    }
    return existing;
  } catch {
    return `ses_${Date.now().toString(36)}`;
  }
}

export function mapLearnerScreenToFeature(screen, params = {}, aiTab = "coach", communityTab = "summary") {
  if (!screen) return "courses_catalog";
  if (screen === "courses" || screen === "courseDetail" || screen === "myProgress") return "courses_catalog";
  if (screen === "lesson") return "lesson_player";
  if (screen === "ai") return aiTab === "quiz" ? "ai_quiz_generator" : "ai_coach";
  if (screen === "aiQuiz") return "ai_quiz_generator";
  if (screen === "learningPaths") return "learning_paths";
  if (screen === "cohort" || screen === "schedule") return "cohorts";
  if (screen === "community" || screen === "communityFeed" || screen === "feed") {
    const tab = params?.tab || communityTab;
    if (tab === "forums") return "forums";
    if (tab === "studyGroup" || tab === "groups") return "study_groups";
    if (tab === "mentors") return "mentorship_sessions";
    if (tab === "leaderboard") return "leaderboard";
    return "community_feed";
  }
  if (screen === "studyGroup") return "study_groups";
  if (screen === "mentors") return "mentorship_sessions";
  if (screen === "messages") return "direct_messages";
  if (screen === "leaderboard") return "leaderboard";
  if (screen === "achievements") return "certificates";
  if (screen === "notifications") return "notifications";
  if (screen === "settings" || screen === "profile") return "learning_goals";
  if (screen === "home") return "daily_rewards";
  return String(screen);
}

/**
 * Records an authenticated learner activity/feature event into `user_analytics`
 * via the `track_user_activity` Postgres RPC. Safe/non-blocking in offline or SSR contexts.
 */
export async function trackUserActivity(activityType, data = {}, options = {}) {
  try {
    if (!supabase || typeof supabase.rpc !== "function") return;
    if (!activityType) return;

    const featureKey = data?.feature || activityType;
    if (activityType === "screen_view" && !options.force) {
      const now = Date.now();
      const dedupeKey = `${featureKey}:${data?.screen || ""}:${data?.sub_tab || ""}`;
      const last = _recentScreenHits.get(dedupeKey) || 0;
      if (now - last < DEDUPE_WINDOW_MS) return;
      _recentScreenHits.set(dedupeKey, now);
    }

    const payload = {
      ...data,
      feature: featureKey,
      session_id: getAnalyticsSessionId(),
      tracked_at: new Date().toISOString(),
    };

    await supabase.rpc("track_user_activity", {
      p_activity_type: String(activityType).slice(0, 120),
      p_activity_data: payload,
    });
  } catch {
    // Telemetry must never interrupt learner UX
  }
}

export function formatFeatureLabel(key) {
  if (!key) return "General Activity";
  if (FEATURE_CATALOG_BY_KEY[key]) return FEATURE_CATALOG_BY_KEY[key].label;
  return String(key).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
