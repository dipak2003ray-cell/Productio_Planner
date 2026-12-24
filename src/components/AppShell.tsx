import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  Menu, Search, Bell, HelpCircle, ChevronDown, LayoutDashboard,
  CalendarDays, Sliders, FileText, Boxes, Users, ClipboardList,
  Settings, ShieldCheck, Upload, Database, GitBranch, Layers,
  Factory, Clock, Building2, UserCheck, Package, AlertTriangle, Kanban, Gauge, Repeat,
  BarChart3, Smartphone, MessageSquare,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { apiFetch } from '../lib/api';
import { ROLES } from '../shared/constants';
import { Drawer } from './Drawer';
import { AlertsDrawer } from './AlertsDrawer';
import { AskPanel } from './AskPanel';

interface SearchResult {
  orders: { id: string; code: string; name: string }[];
  jobs: { id: string; code: string; name: string }[];
  machines: { id: string; code: string; name: string }[];
  items: { id: string; code: string; name: string }[];
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const { user, logout, canView, setMenuCollapsed, toast, clearToast, showToast } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const searchRef = useRef<HTMLInputElement>(null);

  const [queryText, setQueryText] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult | null>(null);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showAlerts, setShowAlerts] = useState(false);
  const [showAsk, setShowAsk] = useState(false);
  const [showPwModal, setShowPwModal] = useState(false);
  const [alertCounts, setAlertCounts] = useState({ critical: 0, warning: 0 });
  const [scenarioName, setScenarioName] = useState('Live');
  const [mastersOpen, setMastersOpen] = useState(true);
  const [pwForm, setPwForm] = useState({ current_password: '', new_password: '' });
  const [pwError, setPwError] = useState('');

  const isFloorRoute = location.pathname.startsWith('/floor');
  const collapsed = Boolean(user?.menu_collapsed);
  const canUseAsk = Boolean(user?.role && (ROLES as readonly string[]).includes(user.role));

  useEffect(() => {
    apiFetch<{ critical: number; warning: number }>('/api/alerts/summary')
      .then((c) => setAlertCounts({ critical: c.critical, warning: c.warning }))
      .catch(() => {});
    apiFetch<{ items: { name: string; is_live: boolean }[] }>('/api/scenarios')
      .then((s) => {
        const live = s.items.find((x) => x.is_live);
        if (live) setScenarioName(live.name);
      })
      .catch(() => {});
    const onOpenAlerts = () => setShowAlerts(true);
    window.addEventListener('pp:open-alerts', onOpenAlerts);
    return () => window.removeEventListener('pp:open-alerts', onOpenAlerts);
  }, []);

  useEffect(() => {
    if (queryText.trim().length < 2) {
      setSearchResults(null);
      return;
    }
    const timer = window.setTimeout(() => {
      apiFetch<SearchResult>(`/api/search?q=${encodeURIComponent(queryText.trim())}`)
        .then(setSearchResults)
        .catch(() => setSearchResults(null));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [queryText]);

  useEffect(() => {
    let gPending = false;
    let gTimer: number | null = null;
    const onKey = (e: KeyboardEvent) => {
      const tag = document.activeElement?.tagName;
      const inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (e.key === '/' && !inField) {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === 'Escape') {
        setSearchResults(null);
        setShowUserMenu(false);
        setShowHelp(false);
      } else if (!inField && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const k = e.key.toLowerCase();
        if (gPending) {
          gPending = false;
          if (gTimer) window.clearTimeout(gTimer);
          if (k === 'm') navigate('/machines');
          else if (k === 'o') navigate('/orders/list');
          else if (k === 's') navigate('/schedule');
          else if (k === 'p') navigate('/planning');
          else if (k === 'c') navigate('/constraint');
        } else if (k === 'g') {
          gPending = true;
          gTimer = window.setTimeout(() => { gPending = false; }, 900);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (gTimer) window.clearTimeout(gTimer);
    };
  }, [navigate]);

  const initials = (user?.name || 'U')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');

  const handlePasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwError('');
    try {
      await apiFetch('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify(pwForm),
      });
      setPwForm({ current_password: '', new_password: '' });
      setShowPwModal(false);
      showToast('Password updated.');
    } catch (err) {
      setPwError(err instanceof Error ? err.message : 'Unable to change password.');
    }
  };

  const navLinkClass = (path: string) =>
    `flex items-center gap-2.5 px-3 py-1.5 rounded text-[13px] whitespace-nowrap shrink-0 transition-colors ${
      location.pathname === path
        ? 'bg-[var(--muted-bg)] text-[var(--ink)] font-semibold'
        : 'text-[var(--mu)] hover:text-[var(--ink)] hover:bg-[var(--sf-2)]'
    }`;

  return (
    <div className="h-screen flex flex-col bg-[var(--bg)] text-[var(--ink)] overflow-hidden">
      {/* Top bar (56px, Section 6.1) */}
      <header className="h-14 bg-[var(--sf)] border-b border-[var(--ln)] px-2 sm:px-3 flex items-center gap-2 sm:gap-3 shrink-0 z-30">
        <button
          type="button"
          onClick={() => setMenuCollapsed(!collapsed)}
          aria-label="Toggle menu"
          title="Toggle menu"
          className="p-2 rounded hover:bg-[var(--muted-bg)] cursor-pointer shrink-0"
        >
          <Menu className="w-4 h-4" />
        </button>

        <Link
          to="/"
          className="text-[14px] sm:text-[15px] font-bold tracking-tight text-[var(--ink)] whitespace-nowrap shrink-0 sm:mr-2 truncate"
        >
          Production Planner
        </Link>

        {/* Global search */}
        <div className="hidden sm:block relative flex-1 max-w-md min-w-0">
          <Search className="w-3.5 h-3.5 text-[var(--mu)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={searchRef}
            type="search"
            value={queryText}
            onChange={(e) => setQueryText(e.target.value)}
            placeholder="Search orders, jobs, machines, items"
            className="w-full h-8 pl-8 pr-3 text-[13px] bg-[var(--sf-2)] border border-[var(--ln)] rounded text-[var(--ink)]"
          />
          {searchResults && (
            <div className="absolute left-0 right-0 top-9 bg-[var(--sf)] border border-[var(--ln)] rounded-md shadow-sm p-2 z-50 max-h-80 overflow-y-auto text-xs">
              {(['machines', 'items', 'orders', 'jobs'] as const).map((group) => {
                const list = searchResults[group];
                if (!list.length) return null;
                return (
                  <div key={group} className="mb-2 last:mb-0">
                    <div className="font-semibold text-[var(--mu)] px-2 py-1 capitalize">{group}</div>
                    {list.map((hit) => (
                      <button
                        key={hit.id}
                        type="button"
                        onClick={() => {
                          setSearchResults(null);
                          setQueryText('');
                          if (group === 'machines') navigate(`/machines/${encodeURIComponent(hit.code)}`);
                          else if (group === 'items') navigate('/masters/items');
                          else if (group === 'orders') navigate(`/orders/${encodeURIComponent(hit.code)}`);
                          else navigate('/orders/list');
                        }}
                        className="w-full text-left px-2 py-1 rounded hover:bg-[var(--muted-bg)] flex items-center justify-between cursor-pointer"
                      >
                        <span className="font-num font-medium">{hit.code}</span>
                        <span className="text-[var(--mu)] truncate ml-2">{hit.name}</span>
                      </button>
                    ))}
                  </div>
                );
              })}
              {!searchResults.machines.length && !searchResults.items.length && !searchResults.orders.length && !searchResults.jobs.length && (
                <div className="px-2 py-2 text-[var(--mu)]">No matches found.</div>
              )}
            </div>
          )}
        </div>

        <div className="ml-auto flex items-center gap-1.5 sm:gap-2 shrink-0">
          <div className="hidden sm:inline-flex px-2.5 h-8 items-center gap-1.5 border border-[var(--ln)] rounded bg-[var(--sf-2)] text-xs whitespace-nowrap shrink-0">
            <span className="font-semibold text-[var(--ok)]">Live</span>
            <span className="text-[var(--mu)]">{scenarioName}</span>
          </div>

          {canView('alerts') && (
            <button
              type="button"
              onClick={() => setShowAlerts(true)}
              aria-label="Alerts"
              title="Alerts"
              className="h-8 px-2 inline-flex items-center gap-1.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              <Bell className="w-3.5 h-3.5" />
              <span className="tabular-nums text-[var(--bad)] font-semibold">{alertCounts.critical}</span>
              <span className="tabular-nums text-[var(--mu)]">{alertCounts.warning}</span>
            </button>
          )}

          {canUseAsk && (
            <button
              type="button"
              onClick={() => setShowAsk(true)}
              aria-label="Ask"
              title="Ask"
              className="h-8 px-2.5 inline-flex items-center gap-1.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] text-xs font-semibold cursor-pointer whitespace-nowrap shrink-0"
            >
              <MessageSquare className="w-3.5 h-3.5 shrink-0" />
              <span>Ask</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowHelp(true)}
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts"
            className="w-8 h-8 inline-flex items-center justify-center rounded hover:bg-[var(--muted-bg)] cursor-pointer shrink-0"
          >
            <HelpCircle className="w-4 h-4" />
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => setShowUserMenu((s) => !s)}
              className="h-8 pl-1.5 pr-2 inline-flex items-center gap-1.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              <span className="w-6 h-6 rounded-full bg-[var(--ac)] text-[var(--ac-ink)] inline-flex items-center justify-center text-[11px] font-bold">
                {initials}
              </span>
              <span className="max-w-28 truncate hidden sm:inline">{user?.name}</span>
              <ChevronDown className="w-3 h-3 text-[var(--mu)]" />
            </button>
            {showUserMenu && (
              <div className="absolute right-0 top-9 w-52 bg-[var(--sf)] border border-[var(--ln)] rounded-md shadow-sm py-1 z-50 text-xs">
                <div className="px-3 py-2 border-b border-[var(--ln)]">
                  <div className="font-semibold truncate">{user?.name}</div>
                  <div className="text-[var(--mu)] truncate">{user?.email}</div>
                  <div className="text-[var(--mu)] mt-0.5">Role: {user?.role}</div>
                </div>
                <button
                  type="button"
                  onClick={() => { setShowUserMenu(false); setShowPwModal(true); }}
                  className="w-full text-left px-3 py-1.5 hover:bg-[var(--muted-bg)] cursor-pointer"
                >
                  Change password
                </button>
                <button
                  type="button"
                  onClick={() => { setShowUserMenu(false); logout(); }}
                  className="w-full text-left px-3 py-1.5 text-[var(--bad)] hover:bg-[var(--bad-bg)] cursor-pointer"
                >
                  Sign out
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Responsive warning for planning screens below 1024px (Section 19), never shown on mobile /floor */}
      {!isFloorRoute && user?.role !== 'Operator' && (
        <div className="lg:hidden bg-[var(--warn-bg)] text-[var(--warn)] px-4 py-2 text-xs font-medium border-b border-[var(--ln)] flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          Use a larger screen for planning.
        </div>
      )}

      {/* Body */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left navigation menu (240px or 64px, Section 6.1), collapsed/hidden on mobile /floor */}
        <aside
          className={`${collapsed ? 'w-16' : 'w-60'} ${isFloorRoute ? 'hidden md:flex' : 'flex'} bg-[var(--sf)] border-r border-[var(--ln)] overflow-y-auto shrink-0 py-2 px-2 flex-col gap-0.5 transition-[width] duration-150`}
        >
          {canView('dashboard') && (
            <Link to="/" className={navLinkClass('/')} title="Dashboard">
              <LayoutDashboard className="w-4 h-4 shrink-0" />
              {!collapsed && <span>Dashboard</span>}
            </Link>
          )}
          {canView('operator_floor') && (
            <Link to="/floor" className={navLinkClass('/floor')} title="Operator Floor">
              <Smartphone className="w-4 h-4 shrink-0" />
              {!collapsed && <span>My Jobs (Floor)</span>}
            </Link>
          )}
          {canView('planning_workspace') && (
            <Link to="/planning" className={navLinkClass('/planning')} title="Planning Workspace">
              <Sliders className="w-4 h-4 shrink-0" />
              {!collapsed && <span>Planning</span>}
            </Link>
          )}
          {canView('schedule_board') && (
            <Link to="/schedule" className={navLinkClass('/schedule')} title="Schedule Board">
              <Kanban className="w-4 h-4 shrink-0" />
              {!collapsed && <span>Schedule Board</span>}
            </Link>
          )}
          {canView('machine_view') && (
            <Link to="/machines" className={navLinkClass('/machines')} title="Machine View">
              <Factory className="w-4 h-4 shrink-0" />
              {!collapsed && <span>Machine View</span>}
            </Link>
          )}
          {canView('order_view') && (
            <Link to="/orders/list" className={navLinkClass('/orders/list')} title="Order View">
              <ClipboardList className="w-4 h-4 shrink-0" />
              {!collapsed && <span>Order View</span>}
            </Link>
          )}
          {canView('materials') && (
            <Link to="/materials" className={navLinkClass('/materials')} title="Materials">
              <Boxes className="w-4 h-4 shrink-0" />
              {!collapsed && <span>Materials</span>}
            </Link>
          )}
          {canView('people') && (
            <Link to="/people" className={navLinkClass('/people')} title="People">
              <Users className="w-4 h-4 shrink-0" />
              {!collapsed && <span>People</span>}
            </Link>
          )}
          {canView('constraint_view') && (
            <Link to="/constraint" className={navLinkClass('/constraint')} title="Constraint & Buffers">
              <Gauge className="w-4 h-4 shrink-0" />
              {!collapsed && <span>Constraint &amp; Buffers</span>}
            </Link>
          )}
          {canView('metrics') && (
            <Link to="/metrics" className={navLinkClass('/metrics')} title="Metrics">
              <BarChart3 className="w-4 h-4 shrink-0" />
              {!collapsed && <span>Metrics</span>}
            </Link>
          )}
          {canView('planning_workspace') && (
            <Link to="/campaigns" className={navLinkClass('/campaigns')} title="Campaigns">
              <Repeat className="w-4 h-4 shrink-0" />
              {!collapsed && <span>Campaigns</span>}
            </Link>
          )}
          {canView('masters_plant') && (
            <Link to="/import" className={navLinkClass('/import')} title="Data Import">
              <Upload className="w-4 h-4 shrink-0" />
              {!collapsed && <span>Import & Templates</span>}
            </Link>
          )}

          {(canView('masters_commercial') || canView('masters_plant') || canView('masters_templates')) && (
            <div className="mt-2 pt-2 border-t border-[var(--ln)]">
              <button
                type="button"
                onClick={() => setMastersOpen((o) => !o)}
                className="w-full flex items-center justify-between px-3 py-1.5 text-xs font-semibold text-[var(--mu)] hover:text-[var(--ink)] cursor-pointer whitespace-nowrap"
              >
                <span className="inline-flex items-center gap-2.5">
                  <Database className="w-4 h-4 shrink-0" />
                  {!collapsed && <span>Masters</span>}
                </span>
                {!collapsed && <ChevronDown className={`w-3.5 h-3.5 transition-transform ${mastersOpen ? '' : '-rotate-90'}`} />}
              </button>
              {(mastersOpen || collapsed) && (
                <div className={`${collapsed ? '' : 'pl-3'} flex flex-col gap-0.5 mt-0.5`}>
                  {canView('masters_plant') && (
                    <Link to="/masters/divisions" className={navLinkClass('/masters/divisions')} title="Divisions">
                      <Building2 className="w-3.5 h-3.5 shrink-0" />
                      {!collapsed && <span>Divisions</span>}
                    </Link>
                  )}
                  {canView('masters_templates') && (
                    <Link to="/masters/departments" className={navLinkClass('/masters/departments')} title="Departments">
                      <Layers className="w-3.5 h-3.5 shrink-0" />
                      {!collapsed && <span>Departments</span>}
                    </Link>
                  )}
                  {canView('masters_plant') && (
                    <Link to="/masters/calendars" className={navLinkClass('/masters/calendars')} title="Calendars">
                      <Clock className="w-3.5 h-3.5 shrink-0" />
                      {!collapsed && <span>Calendars</span>}
                    </Link>
                  )}
                  {canView('masters_plant') && (
                    <Link to="/masters/machines" className={navLinkClass('/masters/machines')} title="Machines">
                      <Factory className="w-3.5 h-3.5 shrink-0" />
                      {!collapsed && <span>Machines</span>}
                    </Link>
                  )}
                  {canView('masters_plant') && (
                    <Link to="/masters/employees" className={navLinkClass('/masters/employees')} title="Employees and Skills">
                      <UserCheck className="w-3.5 h-3.5 shrink-0" />
                      {!collapsed && <span>Employees & Skills</span>}
                    </Link>
                  )}
                  {canView('masters_commercial') && (
                    <Link to="/masters/customers" className={navLinkClass('/masters/customers')} title="Customers">
                      <Users className="w-3.5 h-3.5 shrink-0" />
                      {!collapsed && <span>Customers</span>}
                    </Link>
                  )}
                  {canView('masters_commercial') && (
                    <Link to="/masters/items" className={navLinkClass('/masters/items')} title="Items and BOMs">
                      <Package className="w-3.5 h-3.5 shrink-0" />
                      {!collapsed && <span>Items & BOMs</span>}
                    </Link>
                  )}
                  {canView('masters_commercial') && (
                    <Link to="/masters/routings" className={navLinkClass('/masters/routings')} title="Routings">
                      <GitBranch className="w-3.5 h-3.5 shrink-0" />
                      {!collapsed && <span>Routings</span>}
                    </Link>
                  )}
                  {canView('masters_templates') && (
                    <Link to="/masters/routing-templates" className={navLinkClass('/masters/routing-templates')} title="Routing templates">
                      <FileText className="w-3.5 h-3.5 shrink-0" />
                      {!collapsed && <span>Routing templates</span>}
                    </Link>
                  )}
                  {canView('materials') && (
                    <Link to="/masters/stock" className={navLinkClass('/masters/stock')} title="Stock and Purchases">
                      <Boxes className="w-3.5 h-3.5 shrink-0" />
                      {!collapsed && <span>Stock & Purchases</span>}
                    </Link>
                  )}
                </div>
              )}
            </div>
          )}

          {(canView('settings_users') || canView('audit_log')) && (
            <div className="mt-2 pt-2 border-t border-[var(--ln)] flex flex-col gap-0.5">
              {canView('settings_users') && (
                <Link to="/admin/users" className={navLinkClass('/admin/users')} title="Users and roles">
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  {!collapsed && <span>Users & roles</span>}
                </Link>
              )}
              {canView('settings_users') && (
                <Link to="/settings" className={navLinkClass('/settings')} title="Settings">
                  <Settings className="w-4 h-4 shrink-0" />
                  {!collapsed && <span>Settings</span>}
                </Link>
              )}
              {canView('audit_log') && (
                <Link to="/audit" className={navLinkClass('/audit')} title="Audit Log">
                  <ClipboardList className="w-4 h-4 shrink-0" />
                  {!collapsed && <span>Audit Log</span>}
                </Link>
              )}
            </div>
          )}

          {!collapsed && (
            <div className="mt-auto pt-3 px-2 border-t border-[var(--ln)] text-[11px] text-[var(--mu)]">
              <div className="inline-flex items-center gap-1.5">
                <CalendarDays className="w-3 h-3" />
                <span>IST (UTC stored)</span>
              </div>
              <div className="mt-1 flex items-center gap-1.5">
                <Sliders className="w-3 h-3" />
                <span>Stage 7 · Intelligence &amp; Go-live</span>
              </div>
            </div>
          )}
        </aside>

        {/* Main content area */}
        <main className="flex-1 overflow-y-auto p-4 pb-[72px]">{children}</main>
      </div>

      {/* Toast */}
      {toast && (
        <div
          role={toast.kind === 'error' ? 'alert' : 'status'}
          className={`fixed bottom-4 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-md text-xs font-medium flex items-center gap-3 shadow-sm border ${
            toast.kind === 'error'
              ? 'bg-[var(--bad-bg)] text-[var(--bad)] border-[var(--bad)]'
              : 'bg-[var(--ink)] text-[var(--sf)] border-[var(--ink)]'
          }`}
        >
          <span>{toast.message}</span>
          <button type="button" onClick={clearToast} className="underline cursor-pointer">
            Close
          </button>
        </div>
      )}

      {/* Shortcuts drawer */}
      <Drawer open={showHelp} title="Keyboard shortcuts" widthClass="max-w-sm" onClose={() => setShowHelp(false)}>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
          <dt className="font-num font-semibold">/</dt><dd>Focus global search</dd>
          <dt className="font-num font-semibold">Esc</dt><dd>Close open drawer or dialog</dd>
          <dt className="font-num font-semibold">G M</dt><dd>Machine View</dd>
          <dt className="font-num font-semibold">G O</dt><dd>Order View</dd>
          <dt className="font-num font-semibold">G S</dt><dd>Schedule Board</dd>
          <dt className="font-num font-semibold">G P</dt><dd>Planning Workspace</dd>
          <dt className="font-num font-semibold">G C</dt><dd>Constraint & Buffers</dd>
        </dl>
      </Drawer>

      {/* Alerts drawer (Section 18) */}
      <AlertsDrawer
        open={showAlerts}
        onClose={() => setShowAlerts(false)}
        onCountsChange={(c) => setAlertCounts({ critical: c.critical, warning: c.warning })}
      />

      {/* Ask Assistant side panel (Section 15.5) */}
      {canUseAsk && <AskPanel open={showAsk} onClose={() => setShowAsk(false)} />}

      {/* Change password drawer */}
      <Drawer
        open={showPwModal}
        title="Change password"
        widthClass="max-w-sm"
        onClose={() => setShowPwModal(false)}
        footer={
          <>
            <button type="button" onClick={() => setShowPwModal(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded text-xs cursor-pointer">
              Cancel
            </button>
            <button type="submit" form="change-pw-form" className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold cursor-pointer">
              Update password
            </button>
          </>
        }
      >
        <form id="change-pw-form" onSubmit={handlePasswordChange} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Current password</span>
            <input
              type="password"
              required
              value={pwForm.current_password}
              onChange={(e) => setPwForm((p) => ({ ...p, current_password: e.target.value }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span>New password (min 10 characters)</span>
            <input
              type="password"
              required
              minLength={10}
              value={pwForm.new_password}
              onChange={(e) => setPwForm((p) => ({ ...p, new_password: e.target.value }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          {pwError && <p className="text-[var(--bad)] m-0">{pwError}</p>}
        </form>
      </Drawer>
    </div>
  );
}
