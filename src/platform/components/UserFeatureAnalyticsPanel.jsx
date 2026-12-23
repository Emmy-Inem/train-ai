import React, { useMemo, useState } from "react";
import {
  Activity,
  AlertCircle,
  BarChart3,
  Clock,
  Download,
  RefreshCw,
  Search,
  Sparkles,
  TrendingDown,
  TrendingUp,
  UserCheck,
  UserX,
  Users,
} from "lucide-react";
import { ProgressBar, Tag, exportRowsAsCsv } from "./PlatformUI.jsx";
import { Skeleton } from "../../components/common/Skeleton.jsx";
import { useSupabaseQuery } from "../../lib/useSupabaseQuery.js";
import { fetchUserFeatureAnalytics } from "../../lib/api/userAnalytics.js";
import { formatFeatureLabel } from "../../lib/analyticsTracker.js";

const STATUS_BADGE = {
  unused: { tone: "danger", label: "Unused (0%)" },
  underutilized: { tone: "warning", label: "Underutilized (<10%)" },
  moderate: { tone: "primary", label: "Moderate (10-39%)" },
  popular: { tone: "success", label: "Popular (40%+)" },
};

const WINDOW_OPTIONS = [
  { value: 7, label: "Last 7 Days" },
  { value: 30, label: "Last 30 Days" },
  { value: 90, label: "Last 90 Days" },
  { value: 0, label: "All Time" },
];

export function UserFeatureAnalyticsPanel({
  orgId = null,
  showToast,
  scopeTitle = "Learner Activity & Feature Usage",
}) {
  const [days, setDays] = useState(30);
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [sortOrder, setSortOrder] = useState("unused_first"); // unused_first | popular_first
  const [featureSearch, setFeatureSearch] = useState("");
  const [trendMetric, setTrendMetric] = useState("activeUsers"); // activeUsers | events
  const [learnerTab, setLearnerTab] = useState("active"); // active | dormant

  const analyticsQuery = useSupabaseQuery(
    async () => fetchUserFeatureAnalytics(orgId || null, days),
    [orgId || "platform", days],
    { blocksPage: false }
  );

  const payload = analyticsQuery.data;
  const summary = payload?.summary || {
    totalLearners: 0,
    dau: 0,
    wau: 0,
    mau: 0,
    dormantUsers: 0,
    totalEvents: 0,
    totalLearningMinutes: 0,
    windowDays: days,
  };
  const allFeatures = payload?.features || [];
  const dailyTrend = payload?.dailyTrend || [];
  const learners = payload?.learners || [];
  const recentEvents = payload?.recentEvents || [];

  const categories = useMemo(() => {
    const set = new Set(allFeatures.map((f) => f.category).filter(Boolean));
    return ["all", ...set];
  }, [allFeatures]);

  const unusedAndLowFeatures = useMemo(() => {
    return allFeatures
      .filter((f) => f.status === "unused" || f.status === "underutilized")
      .sort((a, b) => (a.adoptionRate - b.adoptionRate) || (a.totalUses - b.totalUses));
  }, [allFeatures]);

  const unusedZeroCount = useMemo(
    () => allFeatures.filter((f) => f.status === "unused").length,
    [allFeatures]
  );
  const underutilizedCount = useMemo(
    () => allFeatures.filter((f) => f.status === "underutilized").length,
    [allFeatures]
  );

  const filteredFeatures = useMemo(() => {
    const q = featureSearch.trim().toLowerCase();
    const list = allFeatures.filter((f) => {
      if (categoryFilter !== "all" && f.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        f.label.toLowerCase().includes(q) ||
        f.category.toLowerCase().includes(q) ||
        f.description.toLowerCase().includes(q)
      );
    });
    return [...list].sort((a, b) => {
      if (sortOrder === "popular_first") {
        return (b.uniqueUsers - a.uniqueUsers) || (b.totalUses - a.totalUses);
      }
      return (a.uniqueUsers - b.uniqueUsers) || (a.totalUses - b.totalUses);
    });
  }, [allFeatures, categoryFilter, featureSearch, sortOrder]);

  const filteredLearners = useMemo(() => {
    if (learnerTab === "dormant") {
      return learners.filter((l) => l.isDormant);
    }
    return learners.filter((l) => !l.isDormant);
  }, [learners, learnerTab]);

  const maxTrendVal = useMemo(() => {
    if (!dailyTrend.length) return 1;
    return Math.max(
      1,
      ...dailyTrend.map((d) => (trendMetric === "activeUsers" ? (d.activeUsers || 0) : (d.events || 0)))
    );
  }, [dailyTrend, trendMetric]);

  const totalLearningHours = Math.round(((summary.totalLearningMinutes || 0) / 60) * 10) / 10;
  const activePct = summary.totalLearners > 0
    ? Math.min(100, Math.round((summary.wau / summary.totalLearners) * 100))
    : 0;
  const dormantPct = summary.totalLearners > 0
    ? Math.min(100, Math.round((summary.dormantUsers / summary.totalLearners) * 100))
    : 0;

  function handleExportFeaturesCsv() {
    if (!filteredFeatures.length) return;
    exportRowsAsCsv(
      `trainai-user-feature-analytics-${days || "all"}d.csv`,
      filteredFeatures.map((f) => ({
        feature: f.label,
        category: f.category,
        status: STATUS_BADGE[f.status]?.label || f.status,
        adoptionRatePct: f.adoptionRate,
        uniqueLearners: f.uniqueUsers,
        totalUsersInScope: summary.totalLearners,
        totalUses: f.totalUses,
        recentUsesInWindow: f.recentUses,
        lastUsedAt: f.lastUsedAt ? new Date(f.lastUsedAt).toISOString() : "Never",
      }))
    );
    showToast?.("Exported user & feature analytics CSV.");
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      {/* Header & Controls Card */}
      <div className="ta-card" style={{ padding: "16px 20px", borderRadius: 10 }}>
        <div className="ta-row ta-between" style={{ gap: 12, flexWrap: "wrap" }}>
          <div>
            <div className="ta-row ta-gap8">
              <BarChart3 size={17} color="var(--primary)" />
              <div className="ta-title" style={{ fontSize: 16 }}>{scopeTitle}</div>
            </div>
            <div className="ta-sub" style={{ fontSize: 12, marginTop: 2 }}>
              Live telemetry combining database interactions and in-app feature tracking to surface active learner patterns and most unused features.
            </div>
          </div>

          <div className="ta-row ta-gap8" style={{ flexWrap: "wrap" }}>
            <select
              className="ta-select"
              style={{ width: "auto", minWidth: 135, height: 34, fontSize: 12 }}
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
              aria-label="Analytics time range"
            >
              {WINDOW_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>

            <button
              type="button"
              className="ta-btn ta-btn-outline ta-btn-sm"
              onClick={() => analyticsQuery.refetch()}
              disabled={analyticsQuery.loading}
            >
              <RefreshCw size={13} /> Refresh
            </button>

            <button
              type="button"
              className="ta-btn ta-btn-outline ta-btn-sm"
              onClick={handleExportFeaturesCsv}
              disabled={!filteredFeatures.length}
            >
              <Download size={13} /> Export Report CSV
            </button>
          </div>
        </div>
      </div>

      {analyticsQuery.error && (
        <div className="ta-card" role="alert" style={{ padding: 14, borderColor: "var(--danger)" }}>
          <div className="ta-row ta-between" style={{ gap: 12, flexWrap: "wrap" }}>
            <span style={{ color: "var(--danger)", fontSize: 12.5 }}>
              Could not load user &amp; feature analytics: {analyticsQuery.error}
            </span>
            <button type="button" className="ta-btn ta-btn-outline ta-btn-sm" onClick={analyticsQuery.refetch}>
              Retry
            </button>
          </div>
        </div>
      )}

      {!analyticsQuery.loading && !analyticsQuery.error && payload?.source === "fallback" && (
        <div className="ta-card" style={{ padding: "10px 14px", borderColor: "var(--warning)", background: "var(--surface-2)" }}>
          <div style={{ fontSize: 12, color: "var(--text-2)" }}>
            <strong>Partial telemetry mode:</strong> Showing admin-accessible database tables. Run the latest SQL migration (<code>202612230001_user_analytics_and_feature_usage.sql</code>) on Supabase to enable full server-side RPC aggregation across <code>user_analytics</code> and private learner activity tables.
          </div>
        </div>
      )}

      {/* 4 KPI Summary Cards */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 210px), 1fr))", gap: 14 }}>
        <div className="ta-card" style={{ padding: "16px 18px", background: "var(--surface)" }}>
          <div className="ta-row ta-between">
            <span style={{ fontSize: 11.5, fontWeight: 700, color: "var(--text-3)", textTransform: "uppercase" }}>Weekly Active (WAU)</span>
            <UserCheck size={16} color="var(--success)" />
          </div>
          <div style={{ fontSize: 24, fontWeight: 600, color: "var(--text)", margin: "6px 0 4px" }}>
            {analyticsQuery.loading ? "..." : (summary.wau || 0).toLocaleString()}
          </div>
          <div style={{ fontSize: 11.5, color: "var(--text-2)" }}>
            {activePct}% of {summary.totalLearners.toLocaleString()} learners • DAU: {summary.dau} • MAU: {summary.mau}
          </div>
        </div>

        <div className="ta-card" style={{ padding: "16px 18px", background: "var(--surface)" }}>
          <div className="ta-row ta-between">
            <span style={{ fontSize: 11.5, fontWeight: 700, color: "var(--text-3)", textTransform: "uppercase" }}>Dormant (14d+ Inactive)</span>
            <UserX size={16} color="var(--warning)" />
          </div>
          <div style={{ fontSize: 24, fontWeight: 600, color: summary.dormantUsers > 0 ? "var(--warning)" : "var(--text)", margin: "6px 0 4px" }}>
            {analyticsQuery.loading ? "..." : (summary.dormantUsers || 0).toLocaleString()}
          </div>
          <div style={{ fontSize: 11.5, color: "var(--text-2)" }}>
            {dormantPct}% inactive for 2+ weeks
          </div>
        </div>

        <div className="ta-card" style={{ padding: "16px 18px", background: "var(--surface)" }}>
          <div className="ta-row ta-between">
            <span style={{ fontSize: 11.5, fontWeight: 700, color: "var(--text-3)", textTransform: "uppercase" }}>Feature Events &amp; Study Time</span>
            <Activity size={16} color="var(--primary)" />
          </div>
          <div style={{ fontSize: 24, fontWeight: 600, color: "var(--primary)", margin: "6px 0 4px" }}>
            {analyticsQuery.loading ? "..." : (summary.totalEvents || 0).toLocaleString()}
          </div>
          <div style={{ fontSize: 11.5, color: "var(--text-2)" }}>
            Tracked screen &amp; action events • {totalLearningHours}h lesson time
          </div>
        </div>

        <div className="ta-card" style={{ padding: "16px 18px", background: "var(--surface)" }}>
          <div className="ta-row ta-between">
            <span style={{ fontSize: 11.5, fontWeight: 700, color: "var(--text-3)", textTransform: "uppercase" }}>Most Unused Features</span>
            <TrendingDown size={16} color="var(--danger)" />
          </div>
          <div style={{ fontSize: 24, fontWeight: 600, color: unusedZeroCount > 0 ? "var(--danger)" : "var(--text)", margin: "6px 0 4px" }}>
            {analyticsQuery.loading ? "..." : `${unusedZeroCount} unused`}
          </div>
          <div style={{ fontSize: 11.5, color: "var(--text-2)" }}>
            +{underutilizedCount} underutilized (&lt;10% adoption) of {allFeatures.length} features
          </div>
        </div>
      </div>

      {/* Most Unused Features Spotlight + Daily Learner Activity Chart */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))", gap: 18 }}>
        {/* Most Unused & Underutilized Features Card */}
        <div className="ta-card" style={{ padding: 20 }}>
          <div className="ta-row ta-between" style={{ paddingBottom: 12, borderBottom: "1px solid var(--border)", gap: 8, flexWrap: "wrap" }}>
            <div>
              <div className="ta-title" style={{ fontSize: 15 }}>Most Unused &amp; Underutilized Features</div>
              <div className="ta-sub" style={{ fontSize: 11.5, marginTop: 2 }}>
                Lowest adoption features first — prioritize onboarding nudges or streamline UI
              </div>
            </div>
            <Tag tone={unusedZeroCount > 0 ? "danger" : "warning"}>
              {unusedAndLowFeatures.length} Flagged
            </Tag>
          </div>

          {analyticsQuery.loading && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 14 }}>
              <Skeleton height="42px" borderRadius="8px" />
              <Skeleton height="42px" borderRadius="8px" />
              <Skeleton height="42px" borderRadius="8px" />
            </div>
          )}

          {!analyticsQuery.loading && unusedAndLowFeatures.length === 0 && (
            <div className="ta-empty" style={{ padding: "28px 0" }}>
              Every tracked feature has 10%+ learner adoption in this scope.
            </div>
          )}

          {!analyticsQuery.loading && unusedAndLowFeatures.length > 0 && (
            <div className="ta-col ta-gap10" style={{ marginTop: 14 }}>
              {unusedAndLowFeatures.slice(0, 7).map((f) => {
                const badge = STATUS_BADGE[f.status] || STATUS_BADGE.underutilized;
                return (
                  <div
                    key={f.key}
                    style={{
                      padding: "10px 12px",
                      borderRadius: 8,
                      background: "var(--surface-2)",
                      border: "1px solid var(--border)",
                    }}
                  >
                    <div className="ta-row ta-between" style={{ gap: 8, flexWrap: "wrap" }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="ta-row ta-gap6" style={{ flexWrap: "wrap" }}>
                          <span style={{ fontWeight: 600, fontSize: 13, color: "var(--text)" }}>{f.label}</span>
                          <Tag tone="neutral">{f.category}</Tag>
                        </div>
                        <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 2 }}>
                          {f.uniqueUsers} / {summary.totalLearners} learners ({f.adoptionRate}%) • {f.totalUses} total uses •{" "}
                          {f.lastUsedAt ? `Last used ${new Date(f.lastUsedAt).toLocaleDateString()}` : "Never used"}
                        </div>
                      </div>
                      <Tag tone={badge.tone}>{badge.label}</Tag>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Daily Learner Activity Trend */}
        <div className="ta-card" style={{ padding: 20 }}>
          <div className="ta-row ta-between" style={{ paddingBottom: 12, borderBottom: "1px solid var(--border)", gap: 8, flexWrap: "wrap" }}>
            <div>
              <div className="ta-title" style={{ fontSize: 15 }}>Daily Learner Activity Trend</div>
              <div className="ta-sub" style={{ fontSize: 11.5, marginTop: 2 }}>
                Daily active learners &amp; combined feature interactions
              </div>
            </div>
            <div className="ta-row ta-gap6">
              {[
                { key: "activeUsers", label: "Active Users" },
                { key: "events", label: "Interactions" },
              ].map((m) => (
                <button
                  key={m.key}
                  type="button"
                  className={`ta-btn ta-btn-sm ${trendMetric === m.key ? "ta-btn-primary" : "ta-btn-outline"}`}
                  style={{ height: 28, fontSize: 11, padding: "0 9px" }}
                  onClick={() => setTrendMetric(m.key)}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          {analyticsQuery.loading && (
            <div style={{ height: 180, display: "flex", alignItems: "flex-end", gap: 8, marginTop: 18 }}>
              {Array.from({ length: 7 }).map((_, i) => (
                <Skeleton key={i} height={`${35 + (i % 4) * 28}px`} borderRadius="6px" style={{ flex: 1 }} />
              ))}
            </div>
          )}

          {!analyticsQuery.loading && (!dailyTrend.length || dailyTrend.every((d) => (trendMetric === "activeUsers" ? d.activeUsers : d.events) === 0)) && (
            <div className="ta-empty" style={{ padding: "36px 0" }}>
              No daily learner interactions recorded in this window yet. Activity is tracked automatically as learners use the app.
            </div>
          )}

          {!analyticsQuery.loading && dailyTrend.some((d) => (trendMetric === "activeUsers" ? d.activeUsers : d.events) > 0) && (
            <div style={{ height: 190, display: "flex", alignItems: "flex-end", gap: 6, marginTop: 18, overflowX: "auto", paddingBottom: 4 }}>
              {dailyTrend.slice(-14).map((d) => {
                const val = trendMetric === "activeUsers" ? (d.activeUsers || 0) : (d.events || 0);
                const pct = Math.max(val > 0 ? Math.round((val / maxTrendVal) * 100) : 4, 4);
                return (
                  <div key={d.date} style={{ flex: 1, minWidth: 26, height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "flex-end" }}>
                    <span style={{ fontSize: 10, fontWeight: 600, color: "var(--primary)", marginBottom: 4 }}>{val}</span>
                    <div
                      title={`${d.label}: ${d.activeUsers} active learners, ${d.events} interactions`}
                      style={{
                        width: "100%",
                        maxWidth: 28,
                        height: `${pct}%`,
                        background: val > 0 ? "var(--primary)" : "var(--surface-3)",
                        borderRadius: "4px 4px 0 0",
                      }}
                    />
                    <span style={{ fontSize: 9.5, color: "var(--text-3)", marginTop: 5, whiteSpace: "nowrap" }}>
                      {d.label}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Complete Feature Adoption Matrix (All 20 Features) */}
      <div className="ta-card" style={{ padding: 20 }}>
        <div className="ta-row ta-between" style={{ paddingBottom: 14, borderBottom: "1px solid var(--border)", gap: 10, flexWrap: "wrap" }}>
          <div>
            <div className="ta-title" style={{ fontSize: 15 }}>All Platform Features Adoption Matrix ({filteredFeatures.length})</div>
            <div className="ta-sub" style={{ fontSize: 11.5, marginTop: 2 }}>
              Every learner feature ranked from least adopted (unused) to most popular
            </div>
          </div>

          <div className="ta-row ta-gap8" style={{ flexWrap: "wrap" }}>
            <div style={{ position: "relative", minWidth: 180 }}>
              <Search size={13} style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-3)" }} />
              <input
                type="text"
                className="ta-input"
                style={{ paddingLeft: 28, height: 32, fontSize: 12, width: "100%" }}
                placeholder="Search feature..."
                value={featureSearch}
                onChange={(e) => setFeatureSearch(e.target.value)}
              />
            </div>

            <select
              className="ta-select"
              style={{ width: "auto", height: 32, fontSize: 12 }}
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              aria-label="Filter by feature category"
            >
              {categories.map((c) => (
                <option key={c} value={c}>{c === "all" ? "All Categories" : c}</option>
              ))}
            </select>

            <button
              type="button"
              className={`ta-btn ta-btn-sm ${sortOrder === "unused_first" ? "ta-btn-primary" : "ta-btn-outline"}`}
              style={{ height: 32, fontSize: 11.5 }}
              onClick={() => setSortOrder("unused_first")}
            >
              <TrendingDown size={12} /> Most Unused First
            </button>
            <button
              type="button"
              className={`ta-btn ta-btn-sm ${sortOrder === "popular_first" ? "ta-btn-primary" : "ta-btn-outline"}`}
              style={{ height: 32, fontSize: 11.5 }}
              onClick={() => setSortOrder("popular_first")}
            >
              <TrendingUp size={12} /> Most Used First
            </button>
          </div>
        </div>

        <div className="ta-table-wrap" style={{ marginTop: 12 }}>
          <table className="ta-table">
            <thead>
              <tr>
                <th>Feature</th>
                <th>Category</th>
                <th>Adoption %</th>
                <th>Unique Learners</th>
                <th>Total Uses</th>
                <th>Recent ({days ? `${days}d` : "All"})</th>
                <th>Last Used</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {analyticsQuery.loading && (
                <tr>
                  <td colSpan={8} className="ta-empty">Loading feature adoption metrics...</td>
                </tr>
              )}
              {!analyticsQuery.loading && filteredFeatures.length === 0 && (
                <tr>
                  <td colSpan={8} className="ta-empty">No features match the current filters.</td>
                </tr>
              )}
              {!analyticsQuery.loading && filteredFeatures.map((f) => {
                const badge = STATUS_BADGE[f.status] || STATUS_BADGE.moderate;
                return (
                  <tr key={f.key}>
                    <td>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{f.label}</div>
                      <div style={{ fontSize: 11, color: "var(--text-3)" }}>{f.description}</div>
                    </td>
                    <td><Tag tone="neutral">{f.category}</Tag></td>
                    <td style={{ minWidth: 120 }}>
                      <div className="ta-row ta-gap8" style={{ alignItems: "center" }}>
                        <div style={{ flex: 1 }}>
                          <ProgressBar value={Math.min(100, Math.round(f.adoptionRate))} />
                        </div>
                        <span style={{ fontSize: 11.5, fontWeight: 600, minWidth: 38 }}>{f.adoptionRate}%</span>
                      </div>
                    </td>
                    <td style={{ fontWeight: 600 }}>
                      {f.uniqueUsers.toLocaleString()} <span style={{ fontSize: 11, color: "var(--text-3)", fontWeight: 400 }}>/ {summary.totalLearners.toLocaleString()}</span>
                    </td>
                    <td>{f.totalUses.toLocaleString()}</td>
                    <td>{f.recentUses.toLocaleString()}</td>
                    <td style={{ fontSize: 11.5, color: f.lastUsedAt ? "var(--text-2)" : "var(--text-3)" }}>
                      {f.lastUsedAt ? new Date(f.lastUsedAt).toLocaleDateString() : "Never"}
                    </td>
                    <td><Tag tone={badge.tone}>{badge.label}</Tag></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Learner Activity Breakdown & Live Activity Stream */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))", gap: 18 }}>
        {/* Learner Activity Leaderboard & Dormant Users */}
        <div className="ta-card" style={{ padding: 20 }}>
          <div className="ta-row ta-between" style={{ paddingBottom: 12, borderBottom: "1px solid var(--border)", gap: 8, flexWrap: "wrap" }}>
            <div>
              <div className="ta-title" style={{ fontSize: 15 }}>Learner Activity Breakdown</div>
              <div className="ta-sub" style={{ fontSize: 11.5, marginTop: 2 }}>
                Inspect active engagement vs dormant accounts
              </div>
            </div>
            <div className="ta-row ta-gap6">
              <button
                type="button"
                className={`ta-btn ta-btn-sm ${learnerTab === "active" ? "ta-btn-primary" : "ta-btn-outline"}`}
                style={{ height: 28, fontSize: 11 }}
                onClick={() => setLearnerTab("active")}
              >
                <Users size={11} /> Active ({learners.filter((l) => !l.isDormant).length})
              </button>
              <button
                type="button"
                className={`ta-btn ta-btn-sm ${learnerTab === "dormant" ? "ta-btn-primary" : "ta-btn-outline"}`}
                style={{ height: 28, fontSize: 11 }}
                onClick={() => setLearnerTab("dormant")}
              >
                <AlertCircle size={11} /> Dormant ({learners.filter((l) => l.isDormant).length})
              </button>
            </div>
          </div>

          <div className="ta-table-wrap" style={{ marginTop: 12 }}>
            <table className="ta-table">
              <thead>
                <tr>
                  <th>Learner</th>
                  <th>Enrollments</th>
                  <th>Lessons Done</th>
                  <th>Top Feature</th>
                  <th>Last Active</th>
                </tr>
              </thead>
              <tbody>
                {analyticsQuery.loading && (
                  <tr><td colSpan={5} className="ta-empty">Loading learner activity...</td></tr>
                )}
                {!analyticsQuery.loading && filteredLearners.length === 0 && (
                  <tr><td colSpan={5} className="ta-empty">No {learnerTab} learners recorded yet.</td></tr>
                )}
                {!analyticsQuery.loading && filteredLearners.slice(0, 15).map((l) => (
                  <tr key={l.id}>
                    <td>
                      <div style={{ fontWeight: 600, fontSize: 12.5 }}>{l.name}</div>
                      {l.email && <div style={{ fontSize: 11, color: "var(--text-3)" }}>{l.email}</div>}
                    </td>
                    <td>{l.enrollments}</td>
                    <td>{l.lessonsCompleted}</td>
                    <td style={{ fontSize: 11.5 }}>{l.topFeature ? formatFeatureLabel(l.topFeature) : "—"}</td>
                    <td style={{ fontSize: 11.5, color: l.isDormant ? "var(--warning)" : "var(--text-2)" }}>
                      {l.lastActiveAt ? new Date(l.lastActiveAt).toLocaleDateString() : "Never"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Recent Live User Activity Events */}
        <div className="ta-card" style={{ padding: 20 }}>
          <div className="ta-row ta-between" style={{ paddingBottom: 12, borderBottom: "1px solid var(--border)", gap: 8, flexWrap: "wrap" }}>
            <div>
              <div className="ta-title" style={{ fontSize: 15 }}>Live User Activity Stream</div>
              <div className="ta-sub" style={{ fontSize: 11.5, marginTop: 2 }}>
                Latest tracked feature visits &amp; actions from user_analytics
              </div>
            </div>
            <Tag tone="primary"><Sparkles size={11} /> Live Telemetry</Tag>
          </div>

          <div className="ta-col ta-gap8" style={{ marginTop: 12 }}>
            {analyticsQuery.loading && (
              <div className="ta-empty">Loading live activity stream...</div>
            )}
            {!analyticsQuery.loading && recentEvents.length === 0 && (
              <div className="ta-empty" style={{ padding: "28px 0" }}>
                No tracked screen or action events yet. New learner sessions will appear here in real time.
              </div>
            )}
            {!analyticsQuery.loading && recentEvents.slice(0, 12).map((ev) => (
              <div
                key={ev.id}
                className="ta-row ta-between"
                style={{
                  padding: "9px 11px",
                  borderRadius: 8,
                  background: "var(--surface-2)",
                  border: "1px solid var(--border)",
                  gap: 8,
                }}
              >
                <div className="ta-row ta-gap8" style={{ minWidth: 0, flex: 1 }}>
                  <Clock size={13} color="var(--primary)" style={{ flexShrink: 0 }} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {ev.userName} • {formatFeatureLabel(ev.feature)}
                    </div>
                    <div style={{ fontSize: 10.5, color: "var(--text-3)" }}>
                      {ev.activityType === "screen_view" ? "Visited feature" : ev.activityType.replace(/_/g, " ")}
                    </div>
                  </div>
                </div>
                <span style={{ fontSize: 10.5, color: "var(--text-3)", flexShrink: 0 }}>
                  {ev.createdAt ? new Date(ev.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
