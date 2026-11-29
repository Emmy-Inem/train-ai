import { LoadingSkeleton } from "./../../components/common/PageLoadingBoundary.jsx";
import React, { useState, useContext, useEffect } from "react";
import { TopBar, ToastContext, Switch } from "../components/PlatformUI.jsx";
import { Plus } from "lucide-react";
import { useSupabaseQuery } from "../../lib/useSupabaseQuery.js";
import { fetchPlatformSettings, upsertPlatformSetting } from "../../lib/api/platform.js";

import { Database, Trash2, RefreshCw, CheckCircle2, Server } from "lucide-react";
import { SUPABASE_PROJECTS } from "../../services/supabaseClient.js";

const PROJECT_LABELS = {
  [SUPABASE_PROJECTS.ORGANIZATION_DB]: "Train AI 2.0 Organization Database (Platform Owner, Digital Users & B2B Orgs)",
  [SUPABASE_PROJECTS.SARA_FOUNDATION]: "Train AI 2.0 Sara Foundation (Dedicated)",
};

const PROJECT_KEYS = [
  SUPABASE_PROJECTS.ORGANIZATION_DB,
  SUPABASE_PROJECTS.SARA_FOUNDATION,
];

// Real `platform_settings` table (setting_key unique, setting_value text,
// setting_type, description, is_public) - see 0004_community_gamification_admin.sql:638
// and the ps_write_super_admin RLS policy in 0006_rls_policies.sql (super
// admin only, which is exactly who reaches this screen).
const ALLOW_REGISTRATION_KEY = "allow_self_registration";

export function PlatformSettingsScreen({ activeProject, projectSessionStatus, onSwitchProject }) {
  const showToast = useContext(ToastContext);
  const settingsQuery = useSupabaseQuery(async () => fetchPlatformSettings(), []);
  const settings = settingsQuery.data || [];

  const registrationRow = settings.find((s) => s.setting_key === ALLOW_REGISTRATION_KEY);
  const [allowRegistration, setAllowRegistration] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (registrationRow) setAllowRegistration(registrationRow.setting_value !== "false");
  }, [registrationRow?.setting_value]);

  async function handleSaveRegistrationFlag() {
    setSaving(true);
    try {
      await upsertPlatformSetting({
        key: ALLOW_REGISTRATION_KEY,
        value: String(allowRegistration),
        type: "boolean",
        description: "Whether new users can self-register on the platform",
        isPublic: true,
      });
      showToast("Platform settings saved");
      settingsQuery.refetch();
    } catch (err) {
      showToast(err.message || "Could not save setting");
    } finally {
      setSaving(false);
    }
  }

  // --- Generic key/value settings management (every other row in the table) ---
  const otherSettings = settings.filter((s) => s.setting_key !== ALLOW_REGISTRATION_KEY);
  const [formOpen, setFormOpen] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [creating, setCreating] = useState(false);

  async function handleAddSetting() {
    if (!newKey.trim()) return;
    setCreating(true);
    try {
      await upsertPlatformSetting({ key: newKey.trim(), value: newValue, type: "string", description: newDescription.trim() || "" });
      showToast("Setting saved");
      setFormOpen(false);
      setNewKey("");
      setNewValue("");
      setNewDescription("");
      settingsQuery.refetch();
    } catch (err) {
      showToast(err.message || "Could not save setting");
    } finally {
      setCreating(false);
    }
  }

  async function handleUpdateSettingValue(row, value) {
    try {
      await upsertPlatformSetting({ key: row.setting_key, value, type: row.setting_type || "string", description: row.description || "", isPublic: row.is_public });
      showToast(`"${row.setting_key}" updated`);
      settingsQuery.refetch();
    } catch (err) {
      showToast(err.message || "Could not save setting");
    }
  }

  return (
    <div className="ta-fade">
      <TopBar title="Platform Settings" sub="Global system configuration" />
      <div className="ta-content" style={{ maxWidth: 900, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
        {/* =========================================================================
            PLATFORM SETTINGS HERO BANNER
            ========================================================================= */}
        <div className="ta-hero-banner ta-hero-dark anim-fluid-entrance">
          <div className="tai-glow-cobalt" />
          <div className="ta-hero-inner">
            <div className="ta-hero-text">
              <h1 className="ta-hero-title">
                Platform Architecture &amp; Settings
              </h1>
              <p className="ta-hero-desc">
                Manage platform configuration and feature availability.
              </p>
            </div>
          </div>
        </div>

        {settingsQuery.loading && <div className="ta-empty"><LoadingSkeleton label="Loading platform settings..." rows={3} /></div>}
        {settingsQuery.error && <div className="ta-empty">Couldn't load platform settings: {settingsQuery.error}</div>}

        {!settingsQuery.loading && (
          <>
            {/* Database & Mock Data Management Card */}
            <div className="ta-card"><div className="ta-title">Platform data</div><p className="ta-sub">Workspaces display saved platform records. Sample courses and demo-data controls are disabled.</p></div>

            <div className="ta-card" style={{ borderRadius: 10 }}>
              <div className="ta-title">Global Feature Flags</div>
              <div className="ta-row ta-between ta-mt16">
                <span>Allow self-registration</span>
                <Switch on={allowRegistration} onChange={() => setAllowRegistration((v) => !v)} />
              </div>
              <button className="ta-btn ta-btn-primary ta-mt16" onClick={handleSaveRegistrationFlag} disabled={saving}>
                {saving ? "Saving..." : "Save global settings"}
              </button>
            </div>

            <div className="ta-card ta-mt20" style={{ borderRadius: 10 }}>
              <div className="ta-row ta-between">
                <div className="ta-title">Other settings</div>
                <button className="ta-btn ta-btn-outline ta-btn-sm" onClick={() => setFormOpen((v) => !v)}>
                  <Plus size={13} /> New setting
                </button>
              </div>

              {formOpen && (
                <div className="ta-col ta-gap10 ta-mt16 anim-slide-down">
                  <input className="ta-input" placeholder="Setting key (e.g. max_upload_size_mb)" value={newKey} onChange={(e) => setNewKey(e.target.value)} />
                  <input className="ta-input" placeholder="Value" value={newValue} onChange={(e) => setNewValue(e.target.value)} />
                  <input className="ta-input" placeholder="Description (optional)" value={newDescription} onChange={(e) => setNewDescription(e.target.value)} />
                  <div className="ta-row ta-gap8">
                    <button className="ta-btn ta-btn-primary ta-btn-sm" onClick={handleAddSetting} disabled={creating || !newKey.trim()}>
                      {creating ? "Saving..." : "Save"}
                    </button>
                    <button className="ta-btn ta-btn-outline ta-btn-sm" onClick={() => setFormOpen(false)}>Cancel</button>
                  </div>
                </div>
              )}

              <div className="ta-col ta-gap10 ta-mt16 anim-stagger">
                {otherSettings.length === 0 && !formOpen && (
                  <div className="ta-empty">No other platform settings configured yet.</div>
                )}
                {otherSettings.map((row) => (
                  <div key={row.setting_key} className="ta-row ta-between ta-gap10" style={{ flexWrap: "wrap" }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{row.setting_key}</div>
                      {row.description && <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 2 }}>{row.description}</div>}
                    </div>
                    <input
                      className="ta-input"
                      style={{ width: 160, flexShrink: 0 }}
                      defaultValue={row.setting_value || ""}
                      onBlur={(e) => { if (e.target.value !== (row.setting_value || "")) handleUpdateSettingValue(row, e.target.value); }}
                    />
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
