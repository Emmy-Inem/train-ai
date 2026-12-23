import React, { useContext, useState } from "react";
import { TopBar, ToastContext } from "../components/PlatformUI.jsx";
import { UserFeatureAnalyticsPanel } from "../components/UserFeatureAnalyticsPanel.jsx";
import { Building2 } from "lucide-react";

export function UserAnalyticsScreen({ orgSelector, onNavigate }) {
  const showToast = useContext(ToastContext);
  const orgs = orgSelector?.orgs || [];
  const [scopeOrgId, setScopeOrgId] = useState(""); // "" = All organizations platform-wide

  const selectedOrg = orgs.find((o) => o.id === scopeOrgId) || null;
  const scopeLabel = selectedOrg ? `${selectedOrg.name} — Learner Activity & Unused Features` : "All Organizations (Platform-Wide) — Learner Activity & Unused Features";

  return (
    <div className="ta-fade">
      <TopBar
        title="User & Feature Analytics"
        sub="Monitor learner engagement trends, session patterns, and most unused platform features"
        orgSelector={orgSelector}
        onNavigate={onNavigate}
      />

      <div className="ta-content" style={{ display: "flex", flexDirection: "column", gap: 20 }}>
        {/* Hero Banner */}
        <div
          className="ta-card ta-hero-banner ta-hero-dark anim-fluid-entrance"
          style={{ borderRadius: 14, padding: "clamp(18px, 2.5vw, 24px)", position: "relative", overflow: "hidden" }}
        >
          <div className="tai-glow-purple" />
          <div className="ta-hero-inner" style={{ position: "relative", zIndex: 1 }}>
            <div className="ta-hero-text">
              <h1 className="ta-hero-title" style={{ fontSize: "clamp(20px, 2.5vw, 25px)", fontWeight: 600, letterSpacing: "-0.025em", margin: "0 0 4px", lineHeight: 1.2 }}>
                Platform-Wide User &amp; Feature Analytics
              </h1>
              <p className="ta-hero-desc" style={{ fontSize: 13, margin: 0, maxWidth: 680, lineHeight: 1.5 }}>
                Identify active vs. dormant learners, compare daily engagement patterns, and pinpoint the most unused features across Train AI or within any tenant organization.
              </p>
            </div>

            <div className="ta-hero-actions" style={{ gap: 8, flexWrap: "wrap" }}>
              <div className="ta-row ta-gap8" style={{ background: "rgba(255,255,255,0.08)", padding: "6px 10px", borderRadius: 8, border: "1px solid rgba(255,255,255,0.16)" }}>
                <Building2 size={14} color="#93C5FD" />
                <select
                  className="ta-select"
                  style={{
                    width: "auto",
                    minWidth: 210,
                    height: 30,
                    fontSize: 12,
                    background: "transparent",
                    color: "#FFFFFF",
                    border: "none",
                  }}
                  value={scopeOrgId}
                  onChange={(e) => setScopeOrgId(e.target.value)}
                  aria-label="Filter analytics by organization"
                >
                  <option value="" style={{ color: "#0F172A" }}>All Organizations (Platform-Wide)</option>
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id} style={{ color: "#0F172A" }}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        </div>

        <UserFeatureAnalyticsPanel
          orgId={scopeOrgId || null}
          showToast={showToast}
          scopeTitle={scopeLabel}
        />
      </div>
    </div>
  );
}
