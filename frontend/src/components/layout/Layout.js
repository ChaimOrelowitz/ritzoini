import { useEffect, useRef, useState } from 'react';
import { Outlet, NavLink, Navigate, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { SECTIONS, sectionForPath, rememberSection, rememberedSection } from './sections';
import NavIcon from './NavIcon';
import { api } from '../../utils/api';

// Each section's sidebar: groups of [address, icon, label, options].
// Options: `end` matches that address only (plus anything under `also`), `admin` / `coSign`
// limit who sees it, `count` shows a number, `tab` also puts it in the phone's bottom bar.
// Hiding a link is a courtesy; the routes and the server enforce access.
const NAV = {
  ritzoini: [
    ['Work', [
      ['/',            'groups',      'Groups', { end: true }],
      ['/sessions',    'sessions',    'Sessions'],
      ['/calendar',    'calendar',    'Calendar'],
    ]],
    ['People', [
      ['/instructors', 'instructors', 'Instructors'],
      ['/roster',      'list',        'Roster',       { admin: true }],
      ['/supervisors', 'person',      'Users',        { admin: true }],
    ]],
    ['Money', [
      ['/payments',    'money',       'Payments',     { admin: true }],
      ['/payments2',   'money',       'Payments 2.0', { admin: true }],
      ['/ecw-check',   'sessions',    'eCW Check',    { admin: true }],
    ]],
    ['System', [
      ['/zoho-sync',   'link',        'Zoho Sync',    { admin: true }],
      ['/activity',    'clock',       'Activity Log', { admin: true }],
    ]],
  ],
  'one-on-one': [
    ['Work', [
      ['/oo/clients',          'person',   'Clients'],
      ['/oo/call-list',        'phone',    'Calls'],
      ['/oo/calls',            'sessions', 'Sessions'],
      ['/oo/transcripts',      'note',     'Transcripts'],
      ['/oo/referral-sources', 'link',     'Sources / EHR'],
      ['/oo/peer-notes',       'list',     'Peer Notes'],
      ['/calendar',            'calendar', 'Calendar'],
      ['/oo/payments',         'money',    'Payments', { admin: true }],
    ]],
  ],
  'peer-sup': [
    [null, [
      ['/ps',          'person',   'Peers',    { end: true, also: ['/ps/peer/', '/ps/client/'], tab: true }],
      ['/ps/cosign',   'pen',      'Notes',    { coSign: true, count: 'forMe', tab: true }],
      ['/ps/numbers',  'chart',    'Numbers',  { coSign: true, tab: true }],
      ['/ps/payroll',  'money',    'Payroll',  { admin: true, tab: true }],
      ['/calendar',    'calendar', 'Calendar'],
      ['/ps/settings', 'gear',     'Settings', { admin: true }],
    ]],
  ],
  'second-co': [],
  portal: [
    ['Work', [['/portalPOC', 'inbox', 'Portal POC', { end: true }]]],
  ],
};

// Restricted accounts get one link and no section switcher.
const PAYROLL_ONLY_NAV = [[null, [['/ps', 'money', 'Payroll Report', { end: true }]]]];
const PORTAL_ONLY_NAV  = [[null, [['/portalPOC', 'inbox', 'Portal POC', { end: true }]]]];

export default function Layout() {
  const { profile, signOut } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // A shared page (Calendar) keeps the section you came from. This tab's own
  // history wins; storage only seeds it, so another tab can't recolor this one.
  const cameFrom = useRef(null);
  if (cameFrom.current === null) cameFrom.current = rememberedSection();
  const section = sectionForPath(pathname, cameFrom.current);
  useEffect(() => {
    cameFrom.current = section;
    rememberSection(section);
  }, [section]);

  // How many notes are left for me, beside Notes in the Peers menu.
  const [forMe, setForMe] = useState(0);
  const wantsCount = section === 'peer-sup' && profile?.ps_payroll_only !== true
    && (profile?.role === 'admin' || profile?.ps_cosign === true);
  useEffect(() => {
    if (wantsCount) api.get('/ps/overview/counts').then(c => setForMe(c.for_me)).catch(() => {});
  }, [wantsCount, pathname]);

  // Payroll-only accounts live entirely on /ps. Any other path bounces back.
  const payrollOnly = profile?.ps_payroll_only === true;
  if (payrollOnly && pathname !== '/ps') {
    return <Navigate to="/ps" replace />;
  }

  // Portal-only accounts live entirely on /portalPOC — same fence, one screen.
  const portalOnly = profile?.portal_only === true && profile?.role !== 'admin';
  if (portalOnly && pathname !== '/portalPOC') {
    return <Navigate to="/portalPOC" replace />;
  }

  async function handleSignOut() {
    await signOut();
    navigate('/login');
  }

  function closeNav() { setSidebarOpen(false); }

  function switchSection(s) {
    closeNav();
    navigate(s.home);
  }

  const fullName = `${profile?.first_name || ''} ${profile?.last_name || ''}`.trim();
  const initials = [profile?.first_name?.[0], profile?.last_name?.[0]]
    .filter(Boolean).join('').toUpperCase() || '?';
  const isAdmin = profile?.role === 'admin';
  const canCoSign = isAdmin || profile?.ps_cosign === true;
  const canPortal = isAdmin || profile?.portal_only === true;
  const visibleSections = SECTIONS.filter(s => !s.dormant && (s.key !== 'portal' || canPortal));

  const nav = payrollOnly ? PAYROLL_ONLY_NAV : portalOnly ? PORTAL_ONLY_NAV : NAV[section];
  const canSee = o => (!o?.admin || isAdmin) && (!o?.coSign || canCoSign);
  const groups = nav
    .map(([title, links]) => [title, links.filter(l => canSee(l[3]))])
    .filter(([, links]) => links.length);
  const link = ([to, icon, label, opts], cls) => (
    <NavLink key={to} to={to} end={!!opts?.end}
      className={({ isActive }) => `${cls}${isActive || opts?.also?.some(p => pathname.startsWith(p)) ? ' active' : ''}`}>
      <NavIcon name={icon} /> {label}
      {opts?.count === 'forMe' && forMe > 0 && <span className="nav-count" aria-label={`${forMe} left for me`}>{forMe}</span>}
    </NavLink>
  );
  const tabs = groups.flatMap(([, links]) => links).filter(l => l[3]?.tab);

  return (
    <div className="layout" data-section={section}>
      <button className="hamburger" onClick={() => setSidebarOpen(o => !o)}
        aria-label="Menu" aria-expanded={sidebarOpen}>☰</button>
      <div className={`sidebar-overlay${sidebarOpen ? ' open' : ''}`} onClick={closeNav} />
      <aside className={`sidebar${sidebarOpen ? ' open' : ''}`}>

        <div className="sidebar-logo">
          <h1>Ritzoini</h1>
        </div>

        <div className="sidebar-scroll">
          {!payrollOnly && !portalOnly && (
            <div className="section-switch" role="group" aria-label="Section">
              {visibleSections.map(s => (
                <button key={s.key} type="button" data-section={s.key}
                  className={`section-btn${section === s.key ? ' active' : ''}`}
                  aria-current={section === s.key ? 'true' : undefined}
                  onClick={() => switchSection(s)}>
                  <span className="section-dot" aria-hidden="true" />{s.label}
                </button>
              ))}
            </div>
          )}

          <nav className="sidebar-nav" aria-label="Main" onClick={closeNav}>
            {groups.map(([title, links]) => (
              <div className="nav-group" key={title || 'only'}>
                {title && <div className="nav-group-title">{title}</div>}
                {links.map(l => link(l, 'nav-link'))}
              </div>
            ))}
          </nav>
        </div>

        <div className="sidebar-footer">
          <div className="sidebar-user">
            <div className="avatar">{initials}</div>
            <div className="sidebar-user-info">
              <p>{fullName || profile?.email}</p>
              <span>{profile?.role}</span>
            </div>
            <button className="btn-signout" onClick={handleSignOut}>Sign Out</button>
          </div>
        </div>
      </aside>

      <main className="main-content">
        <Outlet />
      </main>
      {tabs.length > 1 && <nav className="bottom-tabs" aria-label="Peers" onClick={closeNav}>{tabs.map(l => link(l, 'tab'))}</nav>}
    </div>
  );
}
