import React, { useContext, useState, useEffect, useRef } from "react";
import {
  Building2, GraduationCap, ShieldCheck, LayoutDashboard, Users, BookOpen, BarChart3,
  Layers, Plug, Briefcase, Settings, Calendar, CalendarCheck, MessageSquare, MessagesSquare, Map, Mail, Trophy, CheckSquare,
  Repeat, LogOut, Search, Bell, Menu, X, ArrowUpRight, ArrowDownRight, ChevronRight, ChevronDown, Flag, Palette, Rocket, Brain, LifeBuoy,
  Armchair,
  PanelLeftClose, PanelLeftOpen, Check, CheckCircle2, Sun, Moon, MoreVertical
} from "lucide-react";
import { supabase } from "../../lib/supabaseClient.js";
import { performGlobalSignOut } from "../../services/authService.js";
import { DASHBOARD_META } from "../../lib/roleRouting.js";
import { useSupabaseQuery } from "../../lib/useSupabaseQuery.js";
import { fetchCurrentUserProfile, fetchOrgMembers, fetchUsersInOrg, fetchCourses, fetchCohorts } from "../../lib/api/platform.js";
import { PortalModal } from "../../components/common/PortalModal.jsx";

export const MobileMenuContext = React.createContext(() => {});
export const ToastContext = React.createContext(() => {});
export const NavigationContext = React.createContext(null);
export const WorkspaceContext = React.createContext("admin");
export const ActiveDashboardContext = React.createContext(true);
export const SignOutContext = React.createContext(null);
export const WorkspaceProfileContext = React.createContext(null);

export function getStoredThemeDark() {
  try {
    return localStorage.getItem("trainai_theme_dark") === "true" ||
      (typeof document !== "undefined" && document.documentElement.classList.contains("dark"));
  } catch {
    return false;
  }
}

export function setGlobalThemeDark(isDark) {
  try {
    localStorage.setItem("trainai_theme_dark", isDark ? "true" : "false");
    if (isDark) {
      document.documentElement.classList.add("dark");
    } else {
      document.documentElement.classList.remove("dark");
    }
    window.dispatchEvent(new CustomEvent("trainai-theme-change", { detail: { isDark } }));
  } catch {}
}

export const TOKENS = `
  .ta * { box-sizing: border-box; }
  .ta {
    --bg: #F8FAFC;
    --surface: #FFFFFF;
    --surface-2: #F1F5F9;
    --surface-3: #F8FAFC;
    --primary: #2563EB;
    --primary-dark: #1D4ED8;
    --primary-light: #3B82F6;
    --primary-tint: #EFF6FF;
    --grad: linear-gradient(135deg, #2563EB 0%, #3B82F6 100%);
    --grad-subtle: linear-gradient(135deg, #EFF6FF 0%, #F5F3FF 100%);
    --text: #0F172A;
    --text-2: #475569;
    --text-3: #94A3B8;
    --border: #E2E8F0;
    --border-subtle: #F1F5F9;
    --success: #10B981;
    --success-bg: #ECFDF5;
    --success-border: #A7F3D0;
    --warning: #F59E0B;
    --warning-bg: #FFFBEB;
    --warning-border: #FDE68A;
    --danger: #EF4444;
    --danger-bg: #FEF2F2;
    --danger-border: #FECACA;
    --sidebar-w: 260px;
    --radius: 18px;
    --radius-sm: 12px;
    --shadow-card: 0 1px 3px 0 rgba(15, 23, 42, 0.04), 0 4px 14px -2px rgba(15, 23, 42, 0.03);
    --shadow-hover: 0 8px 24px -4px rgba(37, 99, 235, 0.12), 0 2px 6px -1px rgba(15, 23, 42, 0.04);
    --shadow-btn: 0 4px 14px -2px rgba(37, 99, 235, 0.32);
    --font: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    font-family: var(--font);
    color: var(--text);
    background: var(--bg);
    min-height: 100vh; min-height: 100dvh;
    transition: background .25s ease, color .25s ease;
  }
  .ta.dark, html.dark .ta, html.dark body, html.dark {
    --bg: #090D1A;
    --surface: #121829;
    --surface-2: #1B243B;
    --surface-3: #161D31;
    --text: #F8FAFC;
    --text-2: #94A3B8;
    --text-3: #64748B;
    --border: rgba(255, 255, 255, 0.1);
    --border-subtle: rgba(255, 255, 255, 0.06);
    --success-bg: rgba(16, 185, 129, 0.18);
    --success-border: rgba(16, 185, 129, 0.35);
    --warning-bg: rgba(245, 158, 11, 0.18);
    --warning-border: rgba(245, 158, 11, 0.35);
    --danger-bg: rgba(239, 68, 68, 0.18);
    --danger-border: rgba(239, 68, 68, 0.35);
    --primary-tint: rgba(59, 130, 246, 0.2);
  }
  .ta.dark .ta-sidebar, html.dark .ta-sidebar {
    background: #0D1222;
    border-right-color: rgba(255, 255, 255, 0.08);
  }
  .ta.dark .ta-topbar, html.dark .ta-topbar {
    background: #0D1222;
    border-bottom-color: rgba(255, 255, 255, 0.08);
  }
  .ta.dark .ta-table-wrap, html.dark .ta-table-wrap {
    background: #121829;
    border-color: rgba(255, 255, 255, 0.08);
  }
  .ta.dark .ta-search, html.dark .ta-search {
    background: #161D31;
    border-color: rgba(255, 255, 255, 0.1);
    color: var(--text);
  }
  .ta.dark .ta-search:focus-within, html.dark .ta-search:focus-within {
    background: #121829;
  }
  .ta-shell { display: flex; min-height: 100vh; min-height: 100dvh; }
  /* position: fixed rather than sticky - sticky depends on none of its
     ancestors setting transform/filter/contain/overflow in a way that
     creates a new containing block, which is easy to accidentally trip
     with this many shared style layers in play, and empirically has (see
     the DashboardSwitcher note below) actually resolved to position: static
     when this app, the learner app, and the owner app are all mounted at
     once (App.jsx keeps all three mounted, toggling display none/block).
     Fixed is anchored to the viewport unconditionally, so it can't be
     broken the same way - this is what keeps the sidebar "long" (always
     the full viewport height) and never scrolling with the page. .ta-main
     below carries the matching margin-left. */
  .ta-sidebar {
    width: var(--sidebar-w); flex-shrink: 0;
    background: var(--surface);
    border-right: 1px solid var(--border);
    display: flex; flex-direction: column; padding: 18px 14px;
    position: fixed; top: 0; left: 0; height: 100vh; height: 100dvh;
    color: var(--text); box-shadow: 2px 0 16px -8px rgba(15,23,42,0.04);
    transition: width .2s ease, padding .2s ease;
    z-index: 30; overflow: hidden;
  }
  .ta-sidebar-nav {
    display: flex; flex-direction: column; gap: 4px; flex: 1; overflow-y: auto;
    padding-right: 4px; margin: 4px 0 8px; -webkit-overflow-scrolling: touch;
  }
  .ta-sidebar-nav::-webkit-scrollbar { width: 4px; }
  .ta-sidebar-nav::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.4); border-radius: 4px; }
  .ta-sidebar.ta-sidebar-minimized {
    width: 76px; padding: 18px 8px;
  }
  .ta-sidebar.ta-sidebar-minimized .ta-brand-name,
  .ta-sidebar.ta-sidebar-minimized .ta-brand-tag,
  .ta-sidebar.ta-sidebar-minimized .ta-nav-section-title,
  .ta-sidebar.ta-sidebar-minimized .ta-group-header span,
  .ta-sidebar.ta-sidebar-minimized .ta-group-header svg,
  .ta-sidebar.ta-sidebar-minimized .ta-nav-item span,
  .ta-sidebar.ta-sidebar-minimized .ta-ws-item span,
  .ta-sidebar.ta-sidebar-minimized .ta-nav-item svg:last-child {
    display: none !important;
  }
  .ta-sidebar.ta-sidebar-minimized .ta-nav-item,
  .ta-sidebar.ta-sidebar-minimized .ta-ws-item {
    justify-content: center; padding: 10px 0; gap: 0; border-left: none !important;
  }
  .ta-sidebar.ta-sidebar-minimized .ta-nav-item.active {
    background: var(--primary-tint); color: var(--primary);
  }
  .ta-sidebar.ta-sidebar-minimized .ta-brand {
    justify-content: center; padding: 0 0 12px;
  }
  .ta-sidebar.ta-sidebar-minimized .ta-group-header {
    padding: 6px 0; justify-content: center;
  }
  .ta-brand { display: flex; align-items: center; gap: 12px; padding: 4px 6px 12px; }
  .ta-brand-mark {
    width: 36px; height: 36px; border-radius: 10px; background: var(--grad);
    display:flex; align-items:center; justify-content:center; flex-shrink:0;
    box-shadow: 0 4px 12px rgba(37, 99, 235,0.3);
  }
  .ta-brand-name { font-weight: 600; font-size: 17px; letter-spacing: -0.02em; color: var(--text); }
  .ta-brand-tag { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: .08em; background: var(--primary-tint); color: var(--primary); padding: 3px 8px; border-radius: 6px; }
  .ta-nav-section-title {
    font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: .08em; color: var(--text-3);
    padding: 10px 8px 4px; margin-top: 4px;
  }
  .ta-nav-group { display: flex; flex-direction: column; }
  .ta-group-header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 8px 10px; border-radius: 8px; cursor: pointer;
    font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: .08em;
    color: var(--text-3); user-select: none; transition: all .15s ease; margin-top: 6px;
  }
  .ta-group-header:hover { color: var(--text); background: var(--surface-2); }
  .ta-group-header.has-active { color: var(--primary); }
  .ta-group-items { display: flex; flex-direction: column; gap: 2px; }
  .ta-iconbtn {
    display: inline-flex; align-items: center; justify-content: center;
    width: 30px; height: 30px; flex-shrink: 0;
    border-radius: 9px; border: 1px solid var(--border); background: var(--surface);
    color: var(--text-2); cursor: pointer; font-size: 13px; line-height: 1;
    transition: all .15s ease; padding: 0;
  }
  .ta-iconbtn:hover:not(:disabled) { background: var(--surface-2); color: var(--text); border-color: var(--text-3); }
  .ta-iconbtn:active:not(:disabled) { transform: scale(.94); }
  .ta-iconbtn:disabled { opacity: .4; cursor: not-allowed; }
  .ta-nav-item {
    display: flex; align-items: center; gap: 11px; padding: 9px 12px; border-radius: 10px; cursor: pointer;
    font-size: 13px; font-weight: 600; color: var(--text-2); transition: all .16s ease;
  }
  .ta-nav-item:hover { background: var(--surface-2); color: var(--text); transform: translateX(2px); }
  .ta-nav-item.active {
    background: var(--surface-2);
    color: var(--primary); font-weight: 700; border-left: 3px solid var(--primary); padding-left: 9px;
  }
  .ta-nav-divider { height: 1px; background: var(--border); margin: 8px 4px; }
  .ta-workspace-card {
    background: var(--surface-3); border: 1px solid var(--border); border-radius: 12px; padding: 4px;
    margin-bottom: 8px; display: flex; flex-direction: column; gap: 2px;
  }
  .ta-ws-item {
    display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 8px; cursor: pointer;
    font-size: 12.5px; font-weight: 600; color: var(--text-2); transition: all .14s ease;
  }
  .ta-ws-item:hover { background: var(--surface-2); color: var(--text); }
  .ta-ws-item.active { background: var(--grad); color: #FFFFFF; font-weight: 700; box-shadow: 0 4px 12px rgba(37, 99, 235,0.25); }
  .ta-nav-footer { display:flex; flex-direction:column; gap:6px; margin-top: auto; padding-top: 10px; border-top: 1px solid var(--border); flex-shrink: 0; }
  .ta-toggle-btn {
    display: flex; align-items: center; justify-content: center; width: 100%; height: 34px; border-radius: 9px;
    border: 1px solid var(--border); background: var(--surface-2); color: var(--text-2); cursor: pointer;
    transition: all .15s ease;
  }
  .ta-toggle-btn:hover { background: var(--surface-3); color: var(--primary); border-color: var(--primary-light); }
  .ta-nav-switcher-btn {
    background: var(--primary-tint); color: var(--primary); border: 1px solid rgba(59, 130, 246, 0.2); font-weight: 700;
  }
  .ta-nav-switcher-btn:hover {
    background: rgba(59, 130, 246, 0.15); color: var(--primary-dark);
  }
  .ta-main { flex: 1; min-width: 0; margin-left: var(--sidebar-w); transition: margin-left .2s ease; }
  .ta-sidebar.ta-sidebar-minimized + .ta-main { margin-left: 76px; }
  .ta-topbar {
    min-height: 58px; border-bottom: 1px solid var(--border); background: var(--surface);
    display: flex; align-items: center; justify-content: space-between; padding: 0 clamp(14px, 2vw, 28px); position: sticky; top: 0; z-index: 50;
    box-shadow: 0 1px 3px rgba(0,0,0,0.03); box-sizing: border-box; width: 100%;
  }
  .ta-topbar-left { display: flex; align-items: center; gap: 12px; flex: 1; min-width: 0; padding-right: 10px; }
  .ta-topbar-right { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
  .ta-search { display:flex; align-items:center; gap:8px; background: var(--surface-3); border: 1px solid var(--border); border-radius: 10px; padding: 6px 12px; width: clamp(140px, 15vw, 210px); color: var(--text-3); font-size: 12.5px; transition: all .15s ease; flex-shrink: 0; }
  .ta-search:focus-within { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12); background: #fff; }
  .ta-content { padding: 18px clamp(14px, 2vw, 28px) calc(76px + env(safe-area-inset-bottom)); max-width: 1560px; margin: 0 auto; width: 100%; box-sizing: border-box; }
  .ta-h1 { font-size: 17px; font-weight: 600; letter-spacing: -0.02em; margin: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text); line-height: 1.2; }
  .ta-sub { font-size: 11.5px; color: var(--text-2); margin: 2px 0 0; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.2; }
  @media (min-width: 900px) {
    .ta-menu-btn, .ta-sidebar-close { display: none !important; }
    .ta-header-mobile-only { display: none !important; }
    .ta-bottom-nav { display: none !important; }
    .ta-content { padding: 20px clamp(16px, 2.2vw, 32px) 24px; }
  }
  .ta-hero-banner {
    border-radius: 14px;
    background: linear-gradient(135deg, rgba(15,23,42,0.96) 0%, rgba(30,27,75,0.92) 100%);
    color: #FFFFFF;
    padding: clamp(18px, 1.8vw, 24px) clamp(20px, 2vw, 28px);
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.25);
    border: 1px solid rgba(59, 130, 246, 0.35);
    position: relative;
    overflow: hidden;
    width: 100%;
    box-sizing: border-box;
  }
  .ta-hero-inner {
    position: relative;
    z-index: 1;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 20px;
    width: 100%;
    box-sizing: border-box;
  }
  .ta-hero-text {
    min-width: 0;
    flex: 1;
  }
  .ta-hero-title {
    font-size: clamp(22px, 2vw, 28px);
    font-weight: 600;
    letter-spacing: -0.025em;
    margin: 0 0 6px;
    color: #FFFFFF;
    line-height: 1.25;
  }
  .ta-hero-desc {
    font-size: clamp(13px, 1vw, 14.5px);
    color: rgba(255, 255, 255, 0.85);
    margin: 0;
    max-width: 680px;
    line-height: 1.5;
  }
  .ta-hero-actions {
    display: flex;
    gap: 12px;
    flex-shrink: 0;
    align-items: center;
  }
  .ta-hero-banner .ta-tag {
    font-weight: 700;
    border-radius: 8px;
    padding: 5px 12px;
    font-size: 12px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    backdrop-filter: blur(8px);
  }
  .ta-tag-success {
    background: rgba(16, 185, 129, 0.25) !important;
    color: #34D399 !important;
    border: 1px solid rgba(16, 185, 129, 0.5) !important;
  }
  .ta-tag-info {
    background: rgba(59, 130, 246, 0.25) !important;
    color: #93C5FD !important;
    border: 1px solid rgba(59, 130, 246, 0.5) !important;
  }
  .ta-tag-warning {
    background: rgba(245, 158, 11, 0.25) !important;
    color: #FBBF24 !important;
    border: 1px solid rgba(245, 158, 11, 0.5) !important;
  }

  @media (max-width: 899px) {
    .ta-menu-btn {
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      width: 38px !important;
      height: 38px !important;
      border-radius: 10px !important;
      background: var(--surface) !important;
      border: 1.5px solid var(--border) !important;
      color: var(--text) !important;
      cursor: pointer !important;
      flex-shrink: 0 !important;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.06) !important;
      transition: all .15s ease !important;
    }
    .ta-menu-btn:hover { background: var(--surface-2) !important; }
    .ta-menu-btn svg { color: var(--text) !important; stroke: var(--text) !important; }
    .ta-search { display: none; }
    /* The sidebar is an off-canvas drawer here (translateX(-100%) unless
       .mobile-open), so content must never be pushed over for it. */
    .ta-main, .ta-sidebar.ta-sidebar-minimized + .ta-main { margin-left: 0; }
    /* The theme toggle, notifications bell, per-screen quick-action, and
       Sign Out button all get hidden here rather than shrunk - crammed
       together as icons they still read as "crowded" no matter how small.
       Each one (except the purely-decorative bell) is replicated inside the
       single "more" menu (.ta-header-mobile-only) instead, so nothing is
       actually lost - it's consolidated into one tap target. */
    .ta-header-full-only { display: none !important; }
    .ta-header-mobile-only { display: block; }
    .ta-topbar {
      padding: 0 12px; height: 52px; min-height: 52px; max-height: 52px;
      display: flex; align-items: center; justify-content: space-between;
      box-sizing: border-box; width: 100%; position: sticky; top: 0; z-index: 50; background: var(--surface);
    }
    .ta-topbar-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; padding-right: 6px; }
    .ta-topbar-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
    .ta-profile-pill { padding: 3px !important; }
    .ta-content { padding: 14px 14px calc(88px + env(safe-area-inset-bottom)); width: 100%; box-sizing: border-box; }
    .ta-sidebar,
    .ta-sidebar.ta-sidebar-minimized {
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      bottom: 0 !important;
      z-index: 1000 !important;
      width: min(300px, 86vw) !important;
      transform: translateX(-100%) !important;
      transition: transform .22s cubic-bezier(0.16, 1, 0.3, 1) !important;
      box-shadow: 6px 0 28px rgba(15,23,42,.22) !important;
    }
    .ta-sidebar.mobile-open,
    .ta-sidebar.ta-sidebar-minimized.mobile-open {
      transform: translateX(0) !important;
    }
    .ta-sidebar.ta-sidebar-minimized .ta-brand-name,
    .ta-sidebar.ta-sidebar-minimized .ta-brand-tag,
    .ta-sidebar.ta-sidebar-minimized .ta-nav-section-title,
    .ta-sidebar.ta-sidebar-minimized .ta-group-header span,
    .ta-sidebar.ta-sidebar-minimized .ta-group-header svg,
    .ta-sidebar.ta-sidebar-minimized .ta-nav-item span,
    .ta-sidebar.ta-sidebar-minimized .ta-ws-item span,
    .ta-sidebar.ta-sidebar-minimized .ta-nav-item svg:last-child {
      display: inline !important;
    }
    .ta-sidebar.ta-sidebar-minimized .ta-nav-item,
    .ta-sidebar.ta-sidebar-minimized .ta-ws-item {
      justify-content: flex-start !important;
      padding: 10px 14px !important;
    }
    .ta-sidebar.ta-sidebar-minimized .ta-brand {
      justify-content: flex-start !important;
      padding: 16px 14px !important;
    }
    .ta-sidebar .ta-toggle-btn { display: none !important; }
    .ta-sidebar-close {
      display: flex !important; align-items: center; justify-content: center;
      width: 36px; height: 36px; border-radius: 9px; border: 1.5px solid var(--border); background: var(--surface-2); cursor: pointer; color: var(--text) !important;
      transition: all .15s ease;
    }
    .ta-sidebar-close:hover { background: var(--surface-3); color: var(--danger) !important; }
    .ta-sidebar-close svg { color: var(--text) !important; stroke: var(--text) !important; }
    .ta-scrim { position: fixed; inset: 0; background: rgba(15,23,42,.5); z-index: 990; animation: fadeInScale .15s ease; backdrop-filter: blur(2px); }
    .ta-profile-pill-name { max-width: 80px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ta-org-selector { display: none !important; }
    .ta-h1 { font-size: 15px !important; font-weight: 600 !important; line-height: 1.25 !important; white-space: normal !important; word-break: normal !important; overflow-wrap: anywhere !important; }
    .ta-sub { display: block !important; font-size: 11.5px !important; color: var(--text-3) !important; margin-top: 2px !important; line-height: 1.3 !important; white-space: normal !important; word-break: normal !important; overflow-wrap: anywhere !important; }
    .ta-table-wrap .ta-table { min-width: 680px; }
    .ta-grid-5, .ta-grid-4, .ta-grid-3 { grid-template-columns: repeat(2, 1fr); gap: 12px; }

    /* Dropdown card - avoid mobile full-width squash */
    .ta-dropdown-card {
      width: 230px !important;
      min-width: 230px !important;
      max-width: calc(100vw - 28px) !important;
      padding: 8px 6px !important;
      border-radius: 12px !important;
      box-sizing: border-box !important;
      background: var(--surface) !important;
      border: 1px solid var(--border) !important;
      box-shadow: 0 14px 36px -8px rgba(15, 23, 42, 0.3) !important;
    }
    .ta-dropdown-item {
      white-space: nowrap !important;
      display: flex !important;
      align-items: center !important;
      gap: 8px !important;
    }

    /* Fixed mobile bottom navigation for platform / admin view */
    .ta-bottom-nav {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      width: 100vw;
      max-width: 100%;
      height: 60px;
      background: var(--surface);
      border-top: 1px solid var(--border);
      display: flex !important;
      justify-content: space-around;
      align-items: center;
      padding: 4px 6px max(6px, env(safe-area-inset-bottom));
      z-index: 950;
      box-shadow: 0 -4px 18px rgba(15, 23, 42, 0.08);
      box-sizing: border-box;
    }
    .ta.dark .ta-bottom-nav, html.dark .ta-bottom-nav {
      background: var(--surface);
      border-top: 1px solid var(--border);
      box-shadow: 0 -4px 22px rgba(0, 0, 0, 0.5);
    }
    .ta-bottom-nav-item {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      flex: 1;
      height: 100%;
      background: transparent;
      border: none;
      outline: none;
      color: var(--text-3);
      cursor: pointer;
      padding: 4px 0;
      gap: 2px;
      transition: color 0.18s ease, transform 0.18s ease;
      font-family: var(--font);
    }
    .ta-bottom-nav-item:active {
      transform: scale(0.94);
    }
    .ta-bottom-nav-item.active {
      color: var(--primary);
    }
    .ta-bottom-nav-icon {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      border-radius: 8px;
      transition: background 0.18s ease;
    }
    .ta-bottom-nav-item.active .ta-bottom-nav-icon {
      background: var(--primary-tint);
    }
    .ta-bottom-nav-label {
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: -0.01em;
      line-height: 1;
      white-space: nowrap;
    }

    /* Clean mobile scrolling for tabs and filter pills */
    .ta-tabs, .ta-pills-row {
      overflow-x: auto !important;
      -webkit-overflow-scrolling: touch;
      flex-wrap: nowrap !important;
      scrollbar-width: none;
      padding-bottom: 2px;
    }
    .ta-tabs::-webkit-scrollbar, .ta-pills-row::-webkit-scrollbar { display: none; }
    .ta-tab, .ta-pill { flex-shrink: 0 !important; white-space: nowrap !important; }

    /* Responsive hero layout for all dashboards */
    .ta-hero-banner {
      padding: 16px 14px !important;
      border-radius: 16px !important;
    }
    .ta-hero-inner {
      flex-direction: column !important;
      align-items: flex-start !important;
      gap: 12px !important;
    }
    .ta-hero-text {
      width: 100% !important;
      flex: none !important;
    }
    .ta-hero-title {
      font-size: 18px !important;
      line-height: 1.3 !important;
      margin-bottom: 5px !important;
    }
    .ta-hero-desc {
      font-size: 12.5px !important;
      line-height: 1.45 !important;
      max-width: 100% !important;
    }
    .ta-hero-actions {
      width: 100% !important;
      flex-wrap: wrap !important;
      gap: 8px !important;
    }
    .ta-hero-actions .ta-btn, .ta-hero-actions button {
      padding: 8px 16px !important;
      font-size: 12.5px !important;
      border-radius: 10px !important;
    }
  }
  @media (max-width: 640px) {
    .ta-topbar { padding: 0 14px; min-height: 56px; }
    .ta-content { padding: 14px 14px calc(86px + env(safe-area-inset-bottom)); width: 100%; box-sizing: border-box; }
    .ta-card:not(.ta-dropdown-card) { padding: 18px 16px; border-radius: 16px; width: 100%; box-sizing: border-box; }
    .ta-h1 { font-size: 15px; }
    .ta-btn { padding: 7px 13px !important; font-size: 12px !important; border-radius: 9px !important; white-space: nowrap !important; }
    .ta-btn-sm { padding: 4px 9px !important; font-size: 11px !important; }
    .ta-grid, .ta-grid-5, .ta-grid-4, .ta-grid-3, .ta-grid-2 { grid-template-columns: 1fr !important; gap: 14px !important; width: 100% !important; }
  }
  .ta-btn { border: none; cursor: pointer; border-radius: 10px; font-weight: 700; font-size: 13px; padding: 8px 16px; min-height: 36px; white-space: nowrap; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; gap: 8px; transition: all .18s cubic-bezier(0.16, 1, 0.3, 1); font-family: var(--font); }
  /* Let page copy use the full row, independently of the mobile controls. */
  @media (max-width: 899px) {
    .ta-topbar {
      display: grid; grid-template-columns: minmax(0, 1fr) auto;
      height: auto; max-height: none; gap: 10px 8px;
      padding-block: 10px !important;
    }
    .ta-topbar-left { display: contents; }
    .ta-topbar-left > .ta-menu-btn { grid-column: 1; grid-row: 1; }
    .ta-topbar-heading { grid-column: 1 / -1; grid-row: 2; }
    .ta-topbar-right { grid-column: 2; grid-row: 1; min-width: 0; }
    .ta-topbar .ta-h1 { font-size: 17px !important; overflow: visible; overflow-wrap: break-word !important; }
    .ta-topbar .ta-sub { font-size: 12px !important; overflow: visible; overflow-wrap: break-word !important; }
    .ta-topbar .ta-btn { white-space: normal !important; max-width: 100%; }
    .ta-org-selector select { width: 100%; min-width: 0; }
    .ta-hero-actions > * { max-width: 100%; white-space: normal !important; height: auto !important; }
  }
  @media (max-width: 480px) {
    .ta-topbar .ta-profile-pill-text { display: none; }
  }
  .ta-btn:active { transform: scale(.96); }
  .ta-btn-primary { background: var(--grad); color: #fff; box-shadow: 0 4px 14px rgba(37, 99, 235, 0.32); }
  .ta-btn-primary:hover { box-shadow: 0 8px 22px -2px rgba(37, 99, 235,0.48); transform: translateY(-2px); }
  .ta-btn-outline { background: var(--surface); border: 1.5px solid var(--border); color: var(--text); }
  .ta-btn-outline:hover { background: var(--surface-2); border-color: rgba(59, 130, 246, 0.3); transform: translateY(-1px); }
  .ta-btn-ghost { background: var(--surface-2); color: var(--primary); font-weight: 700; }
  .ta-btn-ghost:hover { background: #DBEAFE; transform: translateY(-1px); }
  .ta-btn-sm { padding: 5px 11px; font-size: 11.5px; min-height: 28px; border-radius: 8px; }
  .ta-btn-danger { background: var(--danger-bg); color: var(--danger); border: 1px solid var(--danger-border); }
  
  /* Card surface for Platform - no backdrop-filter: this app is dense with
     stacked/nested cards and tables, and a blur costs real scroll/render
     performance for near-zero visible benefit on flat backgrounds. */
  /* Card surface for Platform */
  .ta-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 22px;
    box-shadow: 0 4px 20px -2px rgba(15, 23, 42, 0.04), inset 0 1px 0 0 rgba(255, 255, 255, 0.8);
    transition: transform .24s cubic-bezier(0.16, 1, 0.3, 1),
                box-shadow .24s cubic-bezier(0.16, 1, 0.3, 1),
                border-color .24s ease,
                background .2s ease;
  }
  .ta.dark .ta-card, html.dark .ta-card, html.dark .ta .ta-card {
    background: var(--surface) !important;
    border-color: rgba(255, 255, 255, 0.1) !important;
    box-shadow: 0 8px 28px -4px rgba(0, 0, 0, 0.45), inset 0 1px 0 0 rgba(255, 255, 255, 0.06) !important;
  }
  .ta-card-hover {
    cursor: pointer;
  }
  .ta-card-hover:hover {
    box-shadow: 0 16px 36px -6px rgba(37, 99, 235, 0.12), inset 0 1px 0 0 rgba(255, 255, 255, 0.9);
    border-color: rgba(59, 130, 246, 0.35);
    transform: translateY(-3px) scale(1.006);
  }
  .ta.dark .ta-card-hover:hover, html.dark .ta .ta-card-hover:hover {
    box-shadow: 0 18px 40px -6px rgba(0, 0, 0, 0.65), 0 0 20px -2px rgba(59, 130, 246, 0.2), inset 0 1px 0 0 rgba(255, 255, 255, 0.12) !important;
    border-color: rgba(96, 165, 250, 0.35) !important;
    transform: translateY(-3px) scale(1.006);
  }
  .ta-grid { display: grid; gap: 20px; }
  .ta-grid-5 { grid-template-columns: repeat(5, minmax(0, 1fr)); }
  .ta-grid-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .ta-grid-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .ta-grid-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  @media (min-width: 641px) and (max-width: 1080px) {
    .ta-grid-5, .ta-grid-4, .ta-grid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; gap: 16px !important; }
  }
  /* Main content + sidebar layout: keeps the main column dominant instead of
     splitting 50/50 once both tracks clear an auto-fit minmax threshold */
  .ta-sidebar-layout { display: grid; grid-template-columns: 1fr; gap: 20px; align-items: start; }
  @media (min-width: 900px) {
    .ta-sidebar-layout { grid-template-columns: minmax(0, 2fr) minmax(320px, 380px); gap: 24px; }
  }
  .ta-row { display: flex; align-items: center; }
  .ta-between { justify-content: space-between; }
  .ta-col { display: flex; flex-direction: column; }
  .ta-gap4 { gap: 4px; } .ta-gap6 { gap: 6px; } .ta-gap8 { gap: 8px; } .ta-gap10 { gap: 10px; } .ta-gap12 { gap: 12px; } .ta-gap14 { gap: 14px; } .ta-gap16 { gap: 16px; } .ta-gap20 { gap: 20px; } .ta-gap24 { gap: 24px; }
  .ta-mt4 { margin-top: 4px; } .ta-mt6 { margin-top: 6px; } .ta-mt8 { margin-top: 8px; } .ta-mt10 { margin-top: 10px; } .ta-mt12 { margin-top: 12px; } .ta-mt14 { margin-top: 14px; } .ta-mt16 { margin-top: 16px; } .ta-mt18 { margin-top: 18px; } .ta-mt20 { margin-top: 20px; } .ta-mt24 { margin-top: 24px; } .ta-mt28 { margin-top: 28px; }
  .ta-label { font-size: 11px; font-weight: 700; color: var(--text-3); text-transform: uppercase; letter-spacing: .06em; }
  .ta-title { font-size: 16px; font-weight: 600; letter-spacing: -0.01em; color: var(--text); }
  .ta-body { font-size: 13.5px; color: var(--text-2); line-height: 1.5; }
  .ta-avatar { border-radius: 50%; background: var(--grad); color: #fff; display: flex; align-items: center; justify-content: center; font-weight: 700; flex-shrink: 0; box-shadow: 0 2px 6px rgba(37, 99, 235,0.25); }
  .ta-tag { padding: 4px 10px; border-radius: 8px; font-size: 11.5px; font-weight: 700; background: var(--surface-2); color: var(--primary); display:inline-flex; align-items:center; gap:4px; }
  .ta-divider { height: 1px; background: var(--border); border: none; margin: 16px 0; }
  .ta-table { width: 100%; border-collapse: collapse; }
  .ta-table-wrap {
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    border-radius: 12px;
    border: 1px solid var(--border);
    background: var(--surface);
    scrollbar-width: thin;
    scrollbar-color: rgba(148, 163, 184, 0.6) rgba(15, 23, 42, 0.04);
  }
  .ta-table-wrap::-webkit-scrollbar {
    height: 9px;
    width: 9px;
  }
  .ta-table-wrap::-webkit-scrollbar-track {
    background: rgba(15, 23, 42, 0.03);
    border-radius: 99px;
  }
  .ta-table-wrap::-webkit-scrollbar-thumb {
    background: #CBD5E1;
    border-radius: 99px;
  }
  .ta-table-wrap::-webkit-scrollbar-thumb:hover {
    background: #94A3B8;
  }
  .ta.dark .ta-table-wrap, html.dark .ta-table-wrap {
    scrollbar-color: rgba(148, 163, 184, 0.45) rgba(255, 255, 255, 0.04);
  }
  .ta.dark .ta-table-wrap::-webkit-scrollbar-track, html.dark .ta-table-wrap::-webkit-scrollbar-track {
    background: rgba(255, 255, 255, 0.04);
  }
  .ta.dark .ta-table-wrap::-webkit-scrollbar-thumb, html.dark .ta-table-wrap::-webkit-scrollbar-thumb {
    background: #475569;
  }
  .ta.dark .ta-table-wrap::-webkit-scrollbar-thumb:hover, html.dark .ta-table-wrap::-webkit-scrollbar-thumb:hover {
    background: #64748B;
  }
  .ta-table-wrap .ta-table { min-width: 680px; }
  .ta-table th { text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--text-3); font-weight: 700; padding: 12px 16px; border-bottom: 1px solid var(--border); background: var(--surface-3); }
  .ta-table td { padding: 14px 16px; font-size: 13.5px; border-bottom: 1px solid var(--border); color: var(--text); }
  .ta-table tr:last-child td { border-bottom: none; }
  .ta-table tr:hover td { background: var(--surface-2); }
  .ta-progress-track { width: 100%; height: 7px; border-radius: 99px; background: var(--surface-2); overflow: hidden; }
  .ta-progress-fill { height: 100%; border-radius: 99px; background: var(--grad); transition: width .3s ease; }
  .ta-tabs { display: flex; gap: 8px; border-bottom: 1px solid var(--border); overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: thin; margin-bottom: 20px; }
  .ta-tab { padding: 11px 8px; margin-right: 14px; font-size: 14px; font-weight: 700; color: var(--text-2); cursor: pointer; border-bottom: 2.5px solid transparent; white-space: nowrap; flex-shrink: 0; transition: all .15s ease; }
  button.ta-tab { appearance: none; background: transparent; border-top: 0; border-right: 0; border-left: 0; font-family: inherit; }
  button.ta-tab:focus-visible { outline: 2px solid var(--primary); outline-offset: -3px; }
  .ta-tab:hover { color: var(--text); }
  .ta-tab.active { color: var(--primary); border-color: var(--primary); }
  .ta-pill { padding: 6px 14px; border-radius: 999px; font-size: 12.5px; font-weight: 700; cursor: pointer; border: 1px solid var(--border); color: var(--text-2); background: var(--surface); transition: all .14s ease; }
  .ta-pill:hover { background: var(--surface-2); color: var(--text); }
  .ta-pill.active { background: var(--primary); color: #fff; border-color: var(--primary); box-shadow: 0 2px 8px rgba(37, 99, 235,0.3); }
  .ta-switch { width: 42px; height: 24px; border-radius: 99px; background: var(--surface-2); position: relative; cursor: pointer; flex-shrink: 0; transition: background .15s ease; border: 1px solid var(--border); }
  .ta-switch.on { background: var(--primary); border-color: var(--primary); }
  .ta-switch-knob { width: 18px; height: 18px; border-radius: 50%; background: #fff; position: absolute; top: 2px; left: 2px; transition: left .15s ease; box-shadow: 0 1px 3px rgba(0,0,0,.2); }
  .ta-switch.on .ta-switch-knob { left: 20px; }
  .ta-input { width: 100%; border-radius: 12px; border: 1px solid var(--border); background: var(--surface); padding: 11px 14px; font-size: 13.5px; color: var(--text); font-family: var(--font); transition: all .15s ease; }
  .ta-input:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.15); }
  .ta-empty { text-align: center; padding: 36px 18px; color: var(--text-2); font-size: 13.5px; }
  .ta-fade { animation: fadeIn .18s ease-out both; }
  @keyframes taDropdownIn { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: translateY(0); } }
  .anim-slide-down { animation: taDropdownIn .16s ease both; transform-origin: top; }
  .ta-dropdown-item { padding: 9px 12px; border-radius: 9px; font-size: 13px; font-weight: 600; color: var(--text-2); cursor: pointer; transition: all .14s ease; }
  .ta-dropdown-item:hover { background: var(--surface-2); color: var(--text); }
  @keyframes taStaggerIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
  .anim-stagger > * { opacity: 0; animation: taStaggerIn .3s ease both; }
  .anim-stagger > *:nth-child(1) { animation-delay: .02s; }
  .anim-stagger > *:nth-child(2) { animation-delay: .06s; }
  .anim-stagger > *:nth-child(3) { animation-delay: .10s; }
  .anim-stagger > *:nth-child(4) { animation-delay: .14s; }
  .anim-stagger > *:nth-child(5) { animation-delay: .18s; }
  .anim-stagger > *:nth-child(6) { animation-delay: .22s; }
  .anim-stagger > *:nth-child(n+7) { animation-delay: .26s; }
`;

// `src` support added so the directory can show a member's real avatar_url
// where one is set and fall back to initials otherwise. Without it the
// People screen had no way to render a real avatar at all, which is why it
// was previously generating throwaway stock-photo URLs per table row.
export function isDemoOrStockAvatar(src) {
  return typeof src === "string" && /(?:unsplash\.com|pexels\.com|pravatar\.cc|randomuser\.me|picsum\.photos|ui-avatars\.com|dicebear\.com)/i.test(src);
}

export function Avatar({ initials, size = 36, style = {}, src }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  const isStockPhoto = isDemoOrStockAvatar(src);
  if (src && !isStockPhoto && !failed) {
    return (
      <img
        className="ta-avatar"
        src={src}
        alt={initials || "Member"}
        onError={() => setFailed(true)}
        style={{ width: size, height: size, objectFit: "cover", flexShrink: 0, ...style }}
      />
    );
  }
  return <div className="ta-avatar" style={{ width: size, height: size, fontSize: size * 0.36, background: "var(--surface-2)", color: "var(--text-2)", ...style }}>{initials}</div>;
}

export function ProgressBar({ value, height = 7 }) {
  return <div className="ta-progress-track" style={{ height }}><div className="ta-progress-fill" style={{ width: `${Math.min(100, Math.max(0, value))}%`, height }} /></div>;
}

export function Tag({ children, tone, icon: Icon }) {
  const bg = tone === "success" ? "var(--success-bg)" : tone === "warning" ? "var(--warning-bg)" : tone === "danger" ? "var(--danger-bg)" : "var(--primary-tint)";
  const color = tone === "success" ? "var(--success)" : tone === "warning" ? "var(--warning)" : tone === "danger" ? "var(--danger)" : "var(--primary)";
  const border = tone === "success" ? "var(--success-border)" : tone === "warning" ? "var(--warning-border)" : tone === "danger" ? "var(--danger-border)" : "transparent";
  return (
    <span className="ta-tag" style={{ background: bg, color, border: `1px solid ${border}` }}>
      {Icon && <Icon size={12} />}
      {children}
    </span>
  );
}

export function Switch({ on, onChange }) {
  return (
    <div
      className={`ta-switch ${on ? "on" : ""}`}
      onClick={onChange}
      role="switch"
      aria-checked={on}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onChange?.(e);
        }
      }}
    >
      <div className="ta-switch-knob" />
    </div>
  );
}

export function StatCard({ stat }) {
  const Icon = stat.icon;
  return (
    <div className="ta-card ta-card-hover" style={{ width: "100%", boxSizing: "border-box", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
      <div>
        <div className="ta-row ta-between" style={{ gap: 8, alignItems: "center" }}>
          <span className="ta-label" style={{ minWidth: 0, fontSize: 12, fontWeight: 500, letterSpacing: "0.04em", lineHeight: 1.3, wordBreak: "break-word" }}>{stat.label}</span>
          {Icon && (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", color: "var(--primary)", flexShrink: 0 }}>
              <Icon size={18} />
            </div>
          )}
        </div>
        <div className="ta-row ta-between ta-mt12" style={{ alignItems: "baseline", flexWrap: "wrap", gap: 8 }}>
          <div style={{ fontSize: "clamp(22px, 3.5vw, 26px)", fontWeight: 600, letterSpacing: "-0.02em", color: "var(--text)", lineHeight: 1 }}>{stat.value}</div>
          {stat.delta && (
            <div className="ta-row ta-gap4" style={{ fontSize: 11.5, fontWeight: 500, color: stat.up ? "var(--success)" : "var(--danger)", background: stat.up ? "var(--success-bg)" : "var(--danger-bg)", border: `1px solid ${stat.up ? "var(--success-border)" : "var(--danger-border)"}`, padding: "2px 8px", borderRadius: 6, flexShrink: 0 }}>
              {stat.up ? <ArrowUpRight size={13} /> : <ArrowDownRight size={13} />}
              {stat.delta}
            </div>
          )}
        </div>
      </div>
      {stat.sub && <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 8, fontWeight: 500, lineHeight: 1.4 }}>{stat.sub}</div>}
    </div>
  );
}

const WORKSPACES = [
  { key: "admin", label: "Admin", subtitle: "Northwind Academy", icon: Building2, roles: ["admin", "super_admin"] },
  { key: "mentor", label: "Instructor View", subtitle: "Instructor Portal", icon: GraduationCap, roles: ["mentor", "admin", "super_admin"] },
  { key: "manager", label: "Manager View", subtitle: "Team Manager", icon: Users, roles: ["manager", "admin", "super_admin"] },
  // "superadmin" removed from here on purpose - Platform Owner is no longer
  // a workspace tab sharing this dashboard's sidebar. It is its own
  // top-level dashboard now (src/platform/PlatformOwnerApp.jsx), reached
  // through the Dashboard Switcher below, not through this list.
];

// The admin sidebar is grouped into labelled sections rather than one flat
// list of thirteen items. Sections and their contents mirror the reference
// app's AdminShell (Workspace / Analytics / Learning / People / Operations /
// Platform) - notably Operations, which had no equivalent here at all, and
// which is where Email Center and Payouts now live.
const ADMIN_NAV = [
  {
    section: "Workspace",
    items: [
      { key: "dashboard", label: "Dashboard", icon: LayoutDashboard },
      { key: "demos", label: "Demo Requests", icon: CalendarCheck },
      { key: "workforce", label: "Workforce Intelligence", icon: Brain },
    ],
  },
  {
    section: "Learning",
    items: [
      { key: "content", label: "Courses", icon: BookOpen },
      { key: "paths", label: "Learning Paths", icon: Map },
      { key: "cohorts", label: "Cohorts", icon: Layers },
      { key: "compliance", label: "Learner Progress", icon: ShieldCheck },
      { key: "studygroups", label: "Study Groups", icon: Users },
      { key: "leaderboard", label: "Leaderboard & Ranks", icon: Trophy },
      { key: "assessments", label: "Assessments & Quizzes", icon: CheckSquare },
    ],
  },
  {
    section: "People",
    items: [
      { key: "people", label: "Users & Access", icon: Users },
      { key: "roleaccess", label: "Role & Access Control", icon: ShieldCheck },
    ],
  },
  {
    section: "Operations",
    items: [
      { key: "emails", label: "Email Center", icon: Mail },
      { key: "seats", label: "Seats & Licensing", icon: Armchair },
      { key: "payouts", label: "Payouts", icon: Briefcase },
      { key: "integrations", label: "Integrations", icon: Plug },
      { key: "moderation", label: "Content Moderation", icon: Flag },
    ],
  },
  {
    section: "Insights",
    items: [
      { key: "analytics", label: "Analytics Hub", icon: BarChart3 },
    ],
  },
  {
    section: "Platform",
    items: [
      { key: "settings", label: "Settings Hub", icon: Settings },
    ],
  },
];

const MENTOR_NAV = [
  { key: "dashboard", label: "Instructor Overview", icon: LayoutDashboard },
  { key: "schedule", label: "Availability & Sessions", icon: Calendar },
  { key: "cohorts", label: "My Cohorts", icon: Layers },
  { key: "content", label: "My Courses", icon: BookOpen },
  { key: "studygroups", label: "My Study Groups", icon: Users },
  { key: "community", label: "Learner Community View", icon: MessagesSquare },
  { key: "leaderboard", label: "Learner Leaderboard", icon: Trophy },
  { key: "assessments", label: "Assessments & Grading", icon: CheckSquare },
  { key: "mentees", label: "My Learners", icon: Users },
  { key: "messages", label: "Direct Messages", icon: MessageSquare },
  { key: "discussions", label: "Learner Q&A", icon: MessagesSquare },
  { key: "analytics", label: "My Performance", icon: BarChart3 },
  { key: "admin", label: "Earnings & Payouts", icon: Briefcase },
  { key: "settings", label: "Instructor Settings", icon: Settings },
];

export const SUPERADMIN_NAV = [
  { key: "overview", label: "Overview", icon: LayoutDashboard },
  { key: "analytics", label: "User Analytics", icon: BarChart3 },
  { key: "demos", label: "Demo Requests", icon: CalendarCheck },
  { key: "orgs", label: "Organizations", icon: Building2 },
  { key: "onboarding", label: "Org Onboarding", icon: Rocket },
  { key: "branding", label: "Branding", icon: Palette },
  { key: "settings", label: "Platform Settings", icon: Settings },
  { key: "tracks", label: "Learning Tracks", icon: Map },
  { key: "emails", label: "Platform Emails", icon: Mail },
  { key: "support", label: "Support Queue", icon: LifeBuoy },
  { key: "access", label: "Access Control", icon: ShieldCheck },
];

const MANAGER_NAV = [
  { key: "dashboard", label: "Manager View", icon: Users },
  { key: "workforce", label: "Workforce Intelligence", icon: Brain },
];

const NAV_BY_WORKSPACE = { admin: ADMIN_NAV, mentor: MENTOR_NAV, manager: MANAGER_NAV, superadmin: SUPERADMIN_NAV };

// Owner's own sidebar - deliberately NOT the same Sidebar component the
// Organisation dashboard uses. That one always renders a "Workspaces"
// section (Admin/Instructor/HR/Manager to switch between); Owner has no
// such sub-workspaces to switch between - it is one dashboard, which is
// the entire point of pulling it out of that shared component in the first
// place rather than passing it an empty workspace list.
export function BrandLogo({ height = 22, isMinimized = false, style = {} }) {
  const isDark = typeof document !== "undefined" && (document.documentElement.classList.contains("dark") || localStorage.getItem("trainai_theme_dark") === "true");
  const src = isDark ? "/logo-dark.png" : "/train-ai-logo.png";
  return (
    <img
      src={src}
      alt="Train AI"
      style={{
        height: isMinimized ? Math.round(height * 0.72) : height,
        width: "auto",
        objectFit: "contain",
        display: "block",
        ...style
      }}
    />
  );
}

export function OwnerSidebar({ screen, setScreen, mobileOpen, onClose, onOpenDashboardSwitcher, onSignOut }) {
  const [isMinimized, setIsMinimized] = useState(() => localStorage.getItem("ta_owner_sidebar_minimized") === "true");
  const [isDarkTheme, setIsDarkTheme] = useState(() => getStoredThemeDark());

  useEffect(() => {
    const syncTheme = () => setIsDarkTheme(getStoredThemeDark());
    window.addEventListener("storage", syncTheme);
    window.addEventListener("trainai-theme-change", syncTheme);
    return () => {
      window.removeEventListener("storage", syncTheme);
      window.removeEventListener("trainai-theme-change", syncTheme);
    };
  }, []);

  const toggleMinimized = () => {
    setIsMinimized(prev => {
      const next = !prev;
      localStorage.setItem("ta_owner_sidebar_minimized", String(next));
      return next;
    });
  };

  const effectiveMinimized = isMinimized && !mobileOpen;

  return (
    <>
      {mobileOpen && (
        <div
          className="ta-scrim ta-scrim-sidebar"
          onClick={onClose}
        />
      )}
      <aside className={`ta-sidebar ${mobileOpen ? "mobile-open" : ""} ${effectiveMinimized ? "ta-sidebar-minimized" : ""}`}>
        <div className="ta-row ta-between" style={{ padding: effectiveMinimized ? "0 0 12px" : "0 2px 14px", flexShrink: 0 }}>
          <div className="ta-brand" style={{ padding: 0, display: "flex", alignItems: "center", gap: 10 }}>
            <BrandLogo height={22} isMinimized={effectiveMinimized} />
            {!effectiveMinimized && (
              <span className="ta-brand-tag" style={{ marginLeft: "auto", background: "linear-gradient(135deg, #F59E0B, #EF4444)", color: "#FFFFFF" }}>OWNER</span>
            )}
          </div>
          <button className="ta-sidebar-close" onClick={onClose} aria-label="Close menu"><X size={20} color="var(--text)" /></button>
        </div>

        {/* Quick Search Shortcut in Sidebar */}
        {!effectiveMinimized ? (
          <div
            className="ta-sidebar-search-btn"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              background: "var(--surface-3)",
              border: "1px solid var(--border)",
              borderRadius: 9,
              padding: "7px 10px",
              fontSize: 12.5,
              color: "var(--text-3)",
              cursor: "pointer",
              margin: "2px 0 10px",
              transition: "all 0.15s ease"
            }}
            onClick={() => {
              window.dispatchEvent(new CustomEvent("trainai-open-search"));
              onClose();
            }}
            title="Search platform (⌘K)"
          >
            <Search size={14} color="var(--text-3)" />
            <span style={{ flex: 1, fontSize: 12, color: "var(--text-3)" }}>Search platform...</span>
            <span style={{ fontSize: 9.5, fontWeight: 500, background: "var(--surface)", color: "var(--text-2)", padding: "1px 5px", borderRadius: 4, border: "1px solid var(--border)" }}>⌘K</span>
          </div>
        ) : (
          <div
            className="ta-nav-item"
            onClick={() => window.dispatchEvent(new CustomEvent("trainai-open-search"))}
            title="Search platform (⌘K)"
            style={{ justifyContent: "center", margin: "2px 0 8px" }}
          >
            <Search size={16} />
          </div>
        )}

        <div className="ta-sidebar-nav">
          {!effectiveMinimized && <div className="ta-nav-section-title">Platform Owner</div>}
          {SUPERADMIN_NAV.map(s => {
            const Icon = s.icon;
            const isActive = screen === s.key;
            return (
              <div
                key={s.key}
                className={`ta-nav-item ${isActive ? "active" : ""}`}
                onClick={() => { setScreen(s.key); onClose(); }}
                title={s.label}
              >
                <Icon size={17} />
                <span style={{ flex: 1 }}>{s.label}</span>
              </div>
            );
          })}
        </div>

        <div className="ta-nav-footer ta-sidebar-tools" role="group" aria-label="Workspace controls">
          <button type="button" className="ta-sidebar-tool" onClick={() => {
            const next = !isDarkTheme; setIsDarkTheme(next); setGlobalThemeDark(next);
          }} title={isDarkTheme ? "Switch to Light Mode" : "Switch to Dark Mode"} aria-label={isDarkTheme ? "Switch to Light Mode" : "Switch to Dark Mode"}>
            {isDarkTheme ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          <button type="button" className="ta-sidebar-tool" onClick={toggleMinimized}
            title={isMinimized ? "Expand sidebar" : "Minimize to icons"} aria-label={isMinimized ? "Expand sidebar" : "Minimize to icons"}>
            {isMinimized ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
          </button>
          {onOpenDashboardSwitcher && <button type="button" className="ta-sidebar-tool ta-nav-switcher-btn"
            onClick={() => { onOpenDashboardSwitcher(); onClose(); }} title="Switch Dashboard" aria-label="Switch Dashboard">
            <Repeat size={18} />
          </button>}
          <button type="button" className="ta-sidebar-tool" style={{ color: "var(--danger)" }} title="Sign Out" aria-label="Sign Out"
            onClick={() => { onClose(); if (onSignOut) onSignOut(); else performGlobalSignOut(); }}>
            <LogOut size={18} />
          </button>
        </div>
      </aside>
    </>
  );
}

export function Sidebar({ workspace, setWorkspace, screen, setScreen, mobileOpen, onClose, onOpenDashboardSwitcher, userRoles = [], onSignOut }) {
  const [isMinimized, setIsMinimized] = useState(() => localStorage.getItem("ta_sidebar_minimized") === "true");
  const [collapsedSections, setCollapsedSections] = useState({});
  const [isDarkTheme, setIsDarkTheme] = useState(() => getStoredThemeDark());

  useEffect(() => {
    const syncTheme = () => setIsDarkTheme(getStoredThemeDark());
    window.addEventListener("storage", syncTheme);
    window.addEventListener("trainai-theme-change", syncTheme);
    return () => {
      window.removeEventListener("storage", syncTheme);
      window.removeEventListener("trainai-theme-change", syncTheme);
    };
  }, []);

  const allowedWorkspaces = WORKSPACES.filter(w => w.roles.some(r => userRoles.includes(r)));
  const rawNav = NAV_BY_WORKSPACE[workspace] || MENTOR_NAV;
  const navSections = Array.isArray(rawNav) && rawNav.length && rawNav[0].items
    ? rawNav
    : [{ section: "Navigation", items: rawNav }];

  const toggleSection = (sectionName) => {
    setCollapsedSections(prev => ({
      ...prev,
      [sectionName]: !prev[sectionName]
    }));
  };

  const toggleMinimized = () => {
    setIsMinimized(prev => {
      const next = !prev;
      localStorage.setItem("ta_sidebar_minimized", String(next));
      return next;
    });
  };

  const effectiveMinimized = isMinimized && !mobileOpen;

  return (
    <>
      {mobileOpen && (
        <div
          className="ta-scrim ta-scrim-sidebar"
          onClick={onClose}
        />
      )}
      <aside className={`ta-sidebar ${mobileOpen ? "mobile-open" : ""} ${effectiveMinimized ? "ta-sidebar-minimized" : ""}`}>
        <div className="ta-row ta-between" style={{ padding: effectiveMinimized ? "0 0 12px" : "0 2px 14px", flexShrink: 0 }}>
          <div className="ta-brand" style={{ padding: 0, display: "flex", alignItems: "center", gap: 10 }}>
            <BrandLogo height={22} isMinimized={effectiveMinimized} />
            {!effectiveMinimized && <span className="ta-brand-tag" style={{ marginLeft: "auto" }}>PRO</span>}
          </div>
          <button className="ta-sidebar-close" onClick={onClose} aria-label="Close menu"><X size={20} color="var(--text)" /></button>
        </div>

        {/* Quick Search Shortcut in Sidebar */}
        {!effectiveMinimized ? (
          <div
            className="ta-sidebar-search-btn"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              background: "var(--surface-3)",
              border: "1px solid var(--border)",
              borderRadius: 9,
              padding: "7px 10px",
              fontSize: 12.5,
              color: "var(--text-3)",
              cursor: "pointer",
              margin: "2px 0 10px",
              transition: "all 0.15s ease"
            }}
            onClick={() => {
              window.dispatchEvent(new CustomEvent("trainai-open-search"));
              onClose();
            }}
            title="Search platform (⌘K)"
          >
            <Search size={14} color="var(--text-3)" />
            <span style={{ flex: 1, fontSize: 12, color: "var(--text-3)" }}>Search platform...</span>
            <span style={{ fontSize: 9.5, fontWeight: 500, background: "var(--surface)", color: "var(--text-2)", padding: "1px 5px", borderRadius: 4, border: "1px solid var(--border)" }}>⌘K</span>
          </div>
        ) : (
          <div
            className="ta-nav-item"
            onClick={() => window.dispatchEvent(new CustomEvent("trainai-open-search"))}
            title="Search platform (⌘K)"
            style={{ justifyContent: "center", margin: "2px 0 8px" }}
          >
            <Search size={16} />
          </div>
        )}

        <div className="ta-sidebar-nav">
          {!effectiveMinimized && <div className="ta-nav-section-title">Workspaces</div>}
          <div className="ta-workspace-card">
            {allowedWorkspaces.map(w => {
              const Icon = w.icon;
              const isActive = workspace === w.key;
              return (
                <div
                  key={w.key}
                  className={`ta-ws-item ${isActive ? "active" : ""}`}
                  onClick={() => { setWorkspace(w.key); onClose(); }}
                  title={w.label}
                >
                  <Icon size={16} />
                  <div style={{ display: "flex", flexDirection: "column", lineHeight: 1.25, flex: 1, minWidth: 0 }}>
                    <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{w.label}</span>
                  </div>
                </div>
              );
            })}
          </div>

          {navSections.map(group => {
            const isGroupCollapsed = !effectiveMinimized && !!collapsedSections[group.section];
            const hasActiveItem = group.items.some(i => i.key === screen);
            return (
              <div key={group.section} className="ta-nav-group">
                {group.section !== "Navigation" && !effectiveMinimized ? (
                  <div
                    className={`ta-group-header ${hasActiveItem ? "has-active" : ""}`}
                    onClick={() => toggleSection(group.section)}
                    title={`${isGroupCollapsed ? "Expand" : "Collapse"} ${group.section}`}
                  >
                    <span>{group.section}</span>
                    {isGroupCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  </div>
                ) : (
                  !effectiveMinimized && <div className="ta-nav-section-title">{group.section}</div>
                )}
                {!isGroupCollapsed && (
                  <div className="ta-group-items">
                    {group.items.map(item => {
                      const Icon = item.icon;
                      const isActive = screen === item.key;
                      return (
                        <div
                          key={item.key}
                          className={`ta-nav-item ${isActive ? "active" : ""}`}
                          onClick={() => { setScreen(item.key); onClose(); }}
                          title={item.label}
                        >
                          <Icon size={17} />
                          <span style={{ flex: 1 }}>{item.label}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="ta-nav-footer ta-sidebar-tools" role="group" aria-label="Workspace controls">
          <button type="button" className="ta-sidebar-tool" onClick={() => {
            const next = !isDarkTheme; setIsDarkTheme(next); setGlobalThemeDark(next);
          }} title={isDarkTheme ? "Switch to Light Mode" : "Switch to Dark Mode"} aria-label={isDarkTheme ? "Switch to Light Mode" : "Switch to Dark Mode"}>
            {isDarkTheme ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          <button type="button" className="ta-sidebar-tool" onClick={toggleMinimized}
            title={isMinimized ? "Expand sidebar" : "Minimize to icons"} aria-label={isMinimized ? "Expand sidebar" : "Minimize to icons"}>
            {isMinimized ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
          </button>
          {onOpenDashboardSwitcher && <button type="button" className="ta-sidebar-tool ta-nav-switcher-btn"
            onClick={() => { onOpenDashboardSwitcher(); onClose(); }} title="Switch Dashboard" aria-label="Switch Dashboard">
            <Repeat size={18} />
          </button>}
          <button type="button" className="ta-sidebar-tool" style={{ color: "var(--danger)" }} title="Sign Out" aria-label="Sign Out"
            onClick={() => { onClose(); if (onSignOut) onSignOut(); else performGlobalSignOut(); }}>
            <LogOut size={18} />
          </button>
        </div>
      </aside>
    </>
  );
}

// ============================================================================
// The Dashboard Switcher - matching the reference design directly (title,
// role badge, "open another dashboard without changing your saved role"
// framing, one row per option). This is the actual mechanism for "three
// separate dashboards, not one with a tab hidden inside it" - clicking an
// option here re-mounts an entirely different top-level app component in
// App.jsx (TrainAILearnerApp / TrainAIPlatformApp / PlatformOwnerApp), not
// a screen change inside the current one.
// ============================================================================
const DASHBOARD_ICONS = {
  learner: GraduationCap,
  organisation: Building2,
  owner: ShieldCheck,
};

export function DashboardSwitcher({ currentDashboard, availableDashboards, roleLabel, onSwitch, onClose }) {
  return (
    <PortalModal
      isOpen={true}
      onClose={onClose}
      maxWidth={480}
      zIndex={9999}
    >
      <div className="ta-row ta-between">
        <div className="ta-row ta-gap8">

          <div className="ta-title" style={{ fontSize: 18 }}>Dashboard Switcher</div>
        </div>
        <div className="ta-row ta-gap8">
          {roleLabel && <Tag tone="warning">{roleLabel}</Tag>}
          <button className="ta-btn ta-btn-ghost ta-btn-sm" onClick={onClose}><X size={16} /></button>
        </div>
      </div>
      <div style={{ fontSize: 13, color: "var(--text-2)", marginTop: 6, marginBottom: 18 }}>
        Switch between your authorized dashboard workspaces without changing your saved account role.
      </div>
      <div className="ta-col ta-gap10">
        {availableDashboards.map((key) => {
          const Icon = DASHBOARD_ICONS[key];
          const meta = DASHBOARD_META[key];
          const isActive = key === currentDashboard;
          return (
            <div
              key={key}
              className={`ta-ws-item ${isActive ? "active" : ""}`}
              style={{ padding: "14px 16px", borderRadius: 14, cursor: isActive ? "default" : "pointer" }}
              onClick={() => { if (!isActive) onSwitch(key); }}
            >
              <Icon size={20} />
              <div style={{ display: "flex", flexDirection: "column", lineHeight: 1.3, flex: 1, minWidth: 0 }}>
                <span style={{ fontWeight: 700, fontSize: 14.5 }}>{meta.label}</span>
                <span style={{ fontSize: 12, opacity: 0.8 }}>{meta.subtitle}</span>
              </div>
              {isActive && <Check size={18} />}
            </div>
          );
        })}
      </div>
    </PortalModal>
  );
}

// Static jump-to-section shortcuts, clearly labeled "Navigation" in the
// results popover below and combined with real live-data matches (students,
// courses, cohorts - see the *Query hooks inside TopBar). Every entry below
// just deep links to a real screen in this app; it never lists fabricated
// learner names, course titles or cohort names.
const SEARCH_DATABASE = [
  { type: "Navigation", name: "People & Access Control", detail: "Manage users, roles & invitations", targetScreen: "people", icon: Users },
  { type: "Navigation", name: "Content & Courses", detail: "Manage published courses & lessons", targetScreen: "content", icon: BookOpen },
  { type: "Navigation", name: "Cohorts & Batches", detail: "Manage cohorts & enrolled students", targetScreen: "cohorts", icon: Layers },
  { type: "Navigation", name: "My Mentees", detail: "Search & message your actual mentees", targetScreen: "mentees", icon: Users },
  { type: "Navigation", name: "Compliance & Auditing", detail: "Participation metrics & CSV exports", targetScreen: "compliance", icon: ShieldCheck },
  { type: "Navigation", name: "Integrations & Webhooks", detail: "Configure API keys & integrations", targetScreen: "integrations", icon: Plug },
  { type: "Navigation", name: "Analytics Hub", detail: "Platform KPIs & adoption reports", targetScreen: "analytics", icon: BarChart3 },
  { type: "Navigation", name: "Settings Hub", detail: "Organization settings & security", targetScreen: "settings", icon: Settings },
];

const searchGroupLabelStyle = { padding: "8px 14px 4px", fontSize: 11, fontWeight: 700, color: "var(--text-3)", textTransform: "uppercase", letterSpacing: ".05em" };
const searchRowStyle = { padding: "9px 14px", display: "flex", alignItems: "center", gap: 12, cursor: "pointer", transition: "background 0.12s ease" };

function SearchResultRow({ icon: Icon, name, detail, type, onClick }) {
  return (
    <div
      onMouseDown={(e) => {
        e.preventDefault();
        if (onClick) onClick();
      }}
      onClick={onClick}
      style={searchRowStyle}
      onMouseEnter={(e) => e.currentTarget.style.background = "var(--surface-2)"}
      onMouseLeave={(e) => e.currentTarget.style.background = "transparent"}
    >
      <div className="ta-decoration-icon" style={{ width: 32, height: 32, borderRadius: 8, background: "var(--surface-2)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <Icon size={16} color="var(--primary)" />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 600, fontSize: 13, color: "var(--text)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {name}
        </div>
        <div style={{ fontSize: 11, color: "var(--text-3)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {detail}
        </div>
      </div>
      <span style={{ fontSize: 10, fontWeight: 500, padding: "2px 7px", borderRadius: 6, background: "var(--surface-3)", color: "var(--text-2)", border: "1px solid var(--border)", flexShrink: 0 }}>
        {type}
      </span>
    </div>
  );
}

export function TopBar({ title, sub, right, orgSelector, profileQuery: providedProfileQuery, onNavigate, onSignOut }) {
  const workspaceProfileQuery = useContext(WorkspaceProfileContext);
  const profileQuery = providedProfileQuery || workspaceProfileQuery;
  const openMenu = useContext(MobileMenuContext);
  const navFromContext = useContext(NavigationContext);
  const currentWorkspace = useContext(WorkspaceContext);
  const dashboardIsActive = useContext(ActiveDashboardContext);
  const workspaceNav = currentWorkspace === "owner" ? SUPERADMIN_NAV : (NAV_BY_WORKSPACE[currentWorkspace] || []);
  const availableScreens = workspaceNav.flatMap(group => group.items || [group]);
  const canNavigateTo = target => availableScreens.some(item => item.key === target);
  const contextSignOut = useContext(SignOutContext);
  const handleNavigate = onNavigate || navFromContext;
  const handleSignOut = onSignOut || contextSignOut || performGlobalSignOut;
  // Screens that pass their own `onNavigate` (almost always their workspace's
  // own `setScreen`) are known to stay inside a workspace that actually has a
  // "settings" screen. The bare NavigationContext fallback instead resolves
  // "settings" by a hardcoded target-screen allowlist that doesn't recognize
  // plain "settings" for hr/manager/mentor workspaces and would silently drop
  // the caller into the unrelated Admin workspace - so the profile pill below
  // only becomes clickable where the destination is actually known-good.
  const canOpenOwnSettings = !!onNavigate;
  const [searchValue, setSearchValue] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const searchRef = useRef(null);
  const [isDarkTheme, setIsDarkTheme] = useState(() => getStoredThemeDark());

  useEffect(() => {
    const syncTheme = () => {
      setIsDarkTheme(getStoredThemeDark());
    };
    window.addEventListener("storage", syncTheme);
    window.addEventListener("trainai-theme-change", syncTheme);
    return () => {
      window.removeEventListener("storage", syncTheme);
      window.removeEventListener("trainai-theme-change", syncTheme);
    };
  }, []);

  const userDisplayName = profileQuery?.data?.display_name || "Member";
  const userInitials = userDisplayName.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase() || "AU";

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchValue.trim()), 300);
    return () => clearTimeout(t);
  }, [searchValue]);

  const searchActive = debouncedSearch.length >= 2;
  const q = debouncedSearch.toLowerCase();

  const needOwnProfile = searchActive && !profileQuery?.data?.organization_id;
  const ownProfileQuery = useSupabaseQuery(async () => {
    if (!needOwnProfile || !supabase) return null;
    const { data } = await supabase.auth.getUser();
    const uid = data?.user?.id;
    if (!uid) return null;
    return fetchCurrentUserProfile(uid);
  }, [needOwnProfile]);

  const scopedOrgId = orgSelector?.selectedOrgId || profileQuery?.data?.organization_id || ownProfileQuery.data?.organization_id || null;

  const studentsQuery = useSupabaseQuery(async () => {
    if (!searchActive || !canNavigateTo("people")) return [];
    return scopedOrgId ? fetchUsersInOrg(scopedOrgId) : fetchOrgMembers();
  }, [searchActive, scopedOrgId, currentWorkspace]);

  const coursesQuery = useSupabaseQuery(async () => {
    if (!searchActive || !canNavigateTo("content")) return [];
    return fetchCourses();
  }, [searchActive, currentWorkspace]);

  const cohortsQuery = useSupabaseQuery(async () => {
    if (!searchActive || !scopedOrgId || !canNavigateTo("cohorts")) return [];
    return fetchCohorts(scopedOrgId);
  }, [searchActive, scopedOrgId, currentWorkspace]);

  const studentResults = !searchActive || !canNavigateTo("people") ? [] : (studentsQuery.data || [])
    .map(m => ({ id: m.id || m.user_id, name: m.name || m.display_name || "Unnamed user", sub: m.role || m.title || "Member" }))
    .filter(m => m.name.toLowerCase().includes(q) || (m.sub || "").toLowerCase().includes(q))
    .slice(0, 5);

  const courseResults = !searchActive || !canNavigateTo("content") ? [] : (coursesQuery.data || [])
    .filter(c => (c.title || "").toLowerCase().includes(q) || (c.category || "").toLowerCase().includes(q))
    .slice(0, 5);

  const cohortResults = !searchActive || !canNavigateTo("cohorts") ? [] : (cohortsQuery.data || [])
    .filter(c => (c.name || "").toLowerCase().includes(q) || (c.description || "").toLowerCase().includes(q))
    .slice(0, 5);

  const realResultsLoading = searchActive && (studentsQuery.loading || coursesQuery.loading || (!!scopedOrgId && cohortsQuery.loading));
  const totalRealResults = studentResults.length + courseResults.length + cohortResults.length;

  const navigationItems = currentWorkspace === "owner"
    ? availableScreens.map(item => ({ type: "Navigation", name: item.label, detail: "Platform owner workspace", targetScreen: item.key, icon: item.icon }))
    : [...SEARCH_DATABASE.filter(item => canNavigateTo(item.targetScreen)), ...availableScreens.filter(item => !SEARCH_DATABASE.some(existing => existing.targetScreen === item.key)).map(item => ({ type: "Navigation", name: item.label, detail: "Open this page", targetScreen: item.key, icon: item.icon }))];
  const navResults = searchValue.trim() === "" ? [] : navigationItems.filter(item =>
    (item.name || "").toLowerCase().includes(searchValue.toLowerCase()) ||
    (item.detail || "").toLowerCase().includes(searchValue.toLowerCase()) ||
    (item.type || "").toLowerCase().includes(searchValue.toLowerCase())
  );

  function handleSelectResult(item) {
    setIsSearchOpen(false);
    setSearchValue("");
    if (handleNavigate) {
      handleNavigate(item.targetScreen, null, { courseId: item.courseId });
    }
  }

  useEffect(() => {
    function handleKeyDown(e) {
      if ((e.metaKey || e.ctrlKey) && (e.key || "").toLowerCase() === "k") {
        e.preventDefault();
        setIsSearchOpen(prev => !prev);
      }
    }
    function handleOpenSearchCustom() {
      setIsSearchOpen(true);
    }
    if (!dashboardIsActive) { setIsSearchOpen(false); return; }
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("trainai-open-search", handleOpenSearchCustom);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("trainai-open-search", handleOpenSearchCustom);
    };
  }, [dashboardIsActive]);

  return (
    <>
      <div className="ta-topbar">
        <div className="ta-topbar-left">
          <button
            type="button"
            className="ta-menu-btn"
            onClick={openMenu}
            aria-label="Open menu"
            style={{
              color: "var(--text)",
              background: "var(--surface)",
              border: "1.5px solid var(--border)",
              boxShadow: "0 1px 3px rgba(15,23,42,0.06)"
            }}
          >
            <Menu size={22} color="var(--text)" strokeWidth={2.3} />
          </button>
          <div className="ta-topbar-heading" style={{ minWidth: 0, flex: 1 }}>
            <div className="ta-h1">{title}</div>
            {sub && <div className="ta-sub">{sub}</div>}
          </div>
        </div>

        <div className="ta-topbar-right">
          {/* Tenant Organization Context Selector */}
          {orgSelector && (
            <div className="ta-row ta-gap8 ta-org-selector" style={{
              background: "var(--surface)",
              padding: "4px 10px",
              borderRadius: 10,
              border: "1px solid var(--border)",
              boxShadow: "0 1px 3px rgba(15,23,42,0.04)",
            }}>
              <Building2 size={15} color="var(--primary)" />
              <div className="ta-col" style={{ lineHeight: 1 }}>
                <span style={{ fontSize: 9.5, fontWeight: 500, color: "var(--text-3)", textTransform: "uppercase", letterSpacing: ".05em" }}>Tenant</span>
                <select
                  value={orgSelector.selectedOrgId || ""}
                  onChange={(e) => orgSelector.onSelectOrg(e.target.value)}
                  style={{
                    padding: "1px 0 0",
                    fontSize: 11.5,
                    fontWeight: 500,
                    border: "none",
                    background: "transparent",
                    color: "var(--text)",
                    cursor: "pointer",
                    outline: "none"
                  }}
                >
                  <option value="">All Organizations (Global)</option>
                  {(orgSelector.orgs || []).map((o) => (
                    <option key={o.id} value={o.id}>{o.name}</option>
                  ))}
                </select>
              </div>
              <ChevronRight size={13} color="var(--text-3)" style={{ transform: "rotate(90deg)" }} />
            </div>
          )}

          {/* Notification Bell Icon */}
          <div
            className="ta-header-bell"
            style={{
              width: 36,
              height: 36,
              borderRadius: 10,
              background: "var(--surface-3)",
              border: "1px solid var(--border)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              cursor: "pointer",
              position: "relative"
            }}
            title="Notifications"
            onClick={() => {
              if (onNavigate) onNavigate("emails");
            }}
          >
            <Bell size={16} color="var(--text-2)" />
            <span style={{
              position: "absolute",
              top: 8,
              right: 8,
              width: 6,
              height: 6,
              borderRadius: "50%",
              background: "var(--primary)"
            }} />
          </div>

          {/* Primary Header Quick Action */}
          <div className="ta-header-full-only">
            {right}
          </div>

          {/* User Profile Pill - opens the real Settings Hub */}
          <div
            className="ta-row ta-gap8 ta-profile-pill"
            style={{ background: "var(--surface)", padding: "4px 10px 4px 4px", borderRadius: 12, border: "1px solid var(--border)", cursor: canOpenOwnSettings ? "pointer" : "default", flexShrink: 0 }}
            onClick={() => canOpenOwnSettings && onNavigate("settings")}
          >
            <Avatar initials={userInitials} size={32} />
            <div className="ta-col ta-profile-pill-text" style={{ lineHeight: 1.2, paddingRight: 4 }}>
              <span className="ta-profile-pill-name" style={{ fontSize: 12, fontWeight: 500 }}>{userDisplayName.split(" ")[0]}</span>
              <span className="ta-profile-pill-name" style={{ fontSize: 10, color: "var(--text-3)", textTransform: "capitalize" }}>{profileQuery?.data?.role || "Member"}</span>
            </div>
          </div>

          {/* Sign Out Action */}
          <button
            className="ta-btn ta-btn-ghost ta-btn-sm ta-header-full-only"
            onClick={handleSignOut}
            title="Sign Out"
            aria-label="Sign out"
            style={{ color: "var(--danger)", display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <LogOut size={15} />
            <span>Sign Out</span>
          </button>
        </div>
      </div>

      {/* Centered Universal Search Modal Dialog */}
      {isSearchOpen && (
        <PortalModal
          isOpen={true}
          onClose={() => {
            setIsSearchOpen(false);
            setSearchValue("");
          }}
          maxWidth={540}
          zIndex={9999}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, background: "var(--surface-3)", padding: "10px 14px", borderRadius: 12, border: "1.5px solid var(--primary)" }}>
              <Search size={18} color="var(--primary)" />
              <input
                autoFocus
                type="text"
                placeholder="Search students, courses, cohorts, and navigation..."
                value={searchValue}
                onChange={(e) => setSearchValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setIsSearchOpen(false);
                    setSearchValue("");
                  }
                }}
                style={{ border: "none", background: "transparent", width: "100%", fontSize: 14, color: "var(--text)", outline: "none", fontFamily: "var(--font)", fontWeight: 600 }}
              />
              {searchValue && (
                <X size={16} color="var(--text-3)" style={{ cursor: "pointer" }} onClick={() => setSearchValue("")} />
              )}
            </div>

            <div style={{ maxHeight: "55vh", overflowY: "auto", display: "flex", flexDirection: "column" }}>
              {searchValue.trim() === "" && (
                <div style={{ padding: "12px 14px", fontSize: 12.5, color: "var(--text-3)" }}>
                  Type keywords to search across students, courses, cohorts, and settings.
                </div>
              )}

              {debouncedSearch.length === 1 && (
                <div style={{ padding: "10px 14px", fontSize: 12, color: "var(--text-3)" }}>
                  Keep typing: 2+ characters searches real students, courses &amp; cohorts too.
                </div>
              )}

              {realResultsLoading && (
                <div style={{ padding: "10px 14px", fontSize: 12, color: "var(--text-3)" }}>
                  Searching students, courses &amp; cohorts…
                </div>
              )}

              {!realResultsLoading && searchValue.trim() !== "" && totalRealResults === 0 && navResults.length === 0 && (
                <div className="ta-empty" style={{ padding: 24, fontSize: 13.5 }}>
                  No matches found for "{searchValue}"
                </div>
              )}

              {studentResults.length > 0 && (
                <>
                  <div style={searchGroupLabelStyle}>Students ({studentResults.length})</div>
                  {studentResults.map(s => (
                    <SearchResultRow
                      key={`student-${s.id}`}
                      icon={Users}
                      name={s.name}
                      detail={s.sub}
                      type="Student"
                      onClick={() => handleSelectResult({ targetScreen: "people" })}
                    />
                  ))}
                </>
              )}

              {courseResults.length > 0 && (
                <>
                  <div style={searchGroupLabelStyle}>Courses ({courseResults.length})</div>
                  {courseResults.map(c => (
                    <SearchResultRow
                      key={`course-${c.id}`}
                      icon={BookOpen}
                      name={c.title}
                      detail={`${c.category || "Course"}${c.is_published ? "" : " · Draft"}`}
                      type="Course"
                      onClick={() => handleSelectResult({ targetScreen: "content", courseId: c.id })}
                    />
                  ))}
                </>
              )}

              {cohortResults.length > 0 && (
                <>
                  <div style={searchGroupLabelStyle}>Cohorts ({cohortResults.length})</div>
                  {cohortResults.map(c => (
                    <SearchResultRow
                      key={`cohort-${c.id}`}
                      icon={Layers}
                      name={c.name}
                      detail={c.description || "Cohort"}
                      type="Cohort"
                      onClick={() => handleSelectResult({ targetScreen: "cohorts" })}
                    />
                  ))}
                </>
              )}

              {navResults.length > 0 && (
                <>
                  <div style={searchGroupLabelStyle}>Navigation ({navResults.length})</div>
                  {navResults.map((item, idx) => (
                    <SearchResultRow
                      key={`nav-${idx}`}
                      icon={item.icon}
                      name={item.name}
                      detail={item.detail}
                      type={item.type}
                      onClick={() => handleSelectResult(item)}
                    />
                  ))}
                </>
              )}
            </div>
          </div>
        </PortalModal>
      )}
    </>
  );
}

export function exportRowsAsCsv(filename, rows) {
  if (!rows || !rows.length) return;
  const headers = Object.keys(rows[0]);
  const csv = [
    headers.join(","),
    ...rows.map(r => headers.map(h => JSON.stringify(r[h] ?? "")).join(","))
  ].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click();
  document.body.removeChild(a); URL.revokeObjectURL(url);
}

export function PlatformMobileBottomNav({ workspace = "admin", screen, setScreen, openMenu, isOwner = false }) {
  let items = [];

  if (isOwner) {
    items = [
      { key: "overview", label: "Overview", icon: LayoutDashboard },
      { key: "orgs", label: "Orgs", icon: Building2 },
      { key: "tracks", label: "Tracks", icon: BookOpen },
      { key: "settings", label: "Settings", icon: Settings },
      { key: "menu", label: "More", icon: Menu, isMenu: true },
    ];
  } else if (workspace === "mentor") {
    items = [
      { key: "dashboard", label: "Dashboard", icon: LayoutDashboard },
      { key: "mentees", label: "Mentees", icon: Users },
      { key: "schedule", label: "Schedule", icon: Calendar },
      { key: "messages", label: "Messages", icon: MessageSquare },
      { key: "menu", label: "More", icon: Menu, isMenu: true },
    ];
  } else if (workspace === "manager") {
    items = [
      { key: "dashboard", label: "Dashboard", icon: LayoutDashboard },
      { key: "workforce", label: "Workforce", icon: Briefcase },
      { key: "menu", label: "More", icon: Menu, isMenu: true },
    ];
  } else {
    // Admin workspace
    items = [
      { key: "dashboard", label: "Dashboard", icon: LayoutDashboard },
      { key: "people", label: "People", icon: Users },
      { key: "content", label: "Courses", icon: BookOpen },
      { key: "cohorts", label: "Cohorts", icon: GraduationCap },
      { key: "menu", label: "More", icon: Menu, isMenu: true },
    ];
  }

  return (
    <nav className="ta-bottom-nav" aria-label="Platform Mobile Navigation">
      {items.map((item) => {
        const Icon = item.icon;
        const isActive = !item.isMenu && screen === item.key;
        return (
          <button
            key={item.key}
            type="button"
            className={`ta-bottom-nav-item ${isActive ? "active" : ""}`}
            onClick={() => {
              if (item.isMenu) {
                openMenu?.();
              } else {
                setScreen?.(item.key);
              }
            }}
            aria-label={item.label}
          >
            <div className="ta-bottom-nav-icon">
              <Icon size={19} strokeWidth={isActive ? 2.5 : 1.9} />
            </div>
            <span className="ta-bottom-nav-label">{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

