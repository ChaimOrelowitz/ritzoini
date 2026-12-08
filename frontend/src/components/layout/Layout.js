import { useState } from 'react';
import { Outlet, NavLink, Navigate, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';

// `dormant` sections are out of use: hidden from the switcher, but their
// pages, routes and data are left intact for reference. Flip the flag to
// bring one back.
const SECTIONS = [
  { key: 'ritzoini',   label: 'Ritzoini' },
  { key: 'one-on-one', label: 'One-On-One', dormant: true },
  { key: 'peer-sup',   label: 'Peer Management' },
  { key: 'portal',     label: 'Portal POC', dormant: true },
];

function getInitialSection() {
  const saved = localStorage.getItem('app_section');
  // A section remembered from before it went dormant falls back to Ritzoini.
  const live = SECTIONS.find(s => s.key === saved && !s.dormant);
  return live ? live.key : 'ritzoini';
}

export default function Layout() {
  const { profile, signOut } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [section, setSection] = useState(getInitialSection);

  // Payroll-only accounts live entirely on /ps. Any other path bounces back.
  const payrollOnly = profile?.ps_payroll_only === true;
  if (payrollOnly && location.pathname !== '/ps') {
    return <Navigate to="/ps" replace />;
  }

  // Portal-only accounts live entirely on /portalPOC — same fence, one screen.
  const portalOnly = profile?.portal_only === true && profile?.role !== 'admin';
  if (portalOnly && location.pathname !== '/portalPOC') {
    return <Navigate to="/portalPOC" replace />;
  }

  async function handleSignOut() {
    await signOut();
    navigate('/login');
  }

  function closeNav() { setSidebarOpen(false); }

  function switchSection(key) {
    setSection(key);
    localStorage.setItem('app_section', key);
    setSidebarOpen(false);
    if (key === 'ritzoini')   navigate('/');
    if (key === 'one-on-one') navigate('/oo');
    if (key === 'peer-sup')   navigate('/ps');
    if (key === 'portal')     navigate('/portalPOC');
  }

  const fullName = `${profile?.first_name || ''} ${profile?.last_name || ''}`.trim();
  const initials = [profile?.first_name?.[0], profile?.last_name?.[0]]
    .filter(Boolean).join('').toUpperCase() || '?';
  const isAdmin = profile?.role === 'admin';
  const canCoSign = isAdmin || profile?.ps_cosign === true;
  const canPortal = isAdmin || profile?.portal_only === true;
  const visibleSections = SECTIONS.filter(s => !s.dormant && (s.key !== 'portal' || canPortal));

  const navLinks = {
    ritzoini: (
      <>
        <NavLink to="/" end className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">⊞</span> Groups
        </NavLink>
        <NavLink to="/sessions" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">☑</span> Sessions
        </NavLink>
        <NavLink to="/calendar" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">📅</span> Calendar
        </NavLink>
        <NavLink to="/instructors" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">🎓</span> Instructors
        </NavLink>
        {isAdmin && (
          <NavLink to="/roster" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
            <span className="nav-icon">📋</span> Roster
          </NavLink>
        )}
        {isAdmin && (
          <NavLink to="/supervisors" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
            <span className="nav-icon">👤</span> Users
          </NavLink>
        )}
        {isAdmin && (
          <NavLink to="/payments" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
            <span className="nav-icon">💰</span> Payments
          </NavLink>
        )}
        {isAdmin && (
          <NavLink to="/payments2" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
            <span className="nav-icon">💵</span> Payments 2.0
          </NavLink>
        )}
        {isAdmin && (
          <NavLink to="/ecw-check" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
            <span className="nav-icon">🧾</span> eCW Check
          </NavLink>
        )}
        {isAdmin && (
          <NavLink to="/zoho-sync" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
            <span className="nav-icon">🔗</span> Zoho Sync
          </NavLink>
        )}
        {isAdmin && (
          <NavLink to="/activity" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
            <span className="nav-icon">📜</span> Activity Log
          </NavLink>
        )}
      </>
    ),
    'one-on-one': (
      <>
        <NavLink to="/oo/clients" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">👤</span> Clients
        </NavLink>
        <NavLink to="/oo/call-list" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">📞</span> Calls
        </NavLink>
        <NavLink to="/oo/calls" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">☑</span> Sessions
        </NavLink>
        <NavLink to="/oo/transcripts" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">📝</span> Transcripts
        </NavLink>
        <NavLink to="/oo/referral-sources" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">🔗</span> Sources / EHR
        </NavLink>
        <NavLink to="/oo/peer-notes" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">📋</span> Peer Notes
        </NavLink>
        <NavLink to="/calendar" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">📅</span> Calendar
        </NavLink>
        {isAdmin && (
          <NavLink to="/oo/payments" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
            <span className="nav-icon">💰</span> Payments
          </NavLink>
        )}
      </>
    ),
    portal: (
      <>
        <NavLink to="/portalPOC" end className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">📥</span> Portal POC
        </NavLink>
      </>
    ),
    'peer-sup': (
      <>
        <NavLink to="/ps" end className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">👥</span> Peer Management
        </NavLink>
        {canCoSign && (
          <NavLink to="/ps/cosign" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
            <span className="nav-icon">✍</span> Co-Sign Review
          </NavLink>
        )}
        <NavLink to="/calendar" className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <span className="nav-icon">📅</span> Calendar
        </NavLink>
      </>
    ),
  };

  return (
    <div className="layout">
      <button className="hamburger" onClick={() => setSidebarOpen(o => !o)} aria-label="Menu">☰</button>
      <div className={`sidebar-overlay${sidebarOpen ? ' open' : ''}`} onClick={closeNav} />
      <aside className={`sidebar${sidebarOpen ? ' open' : ''}`}>

        <div className="sidebar-logo">
          <h1>Ritzoini</h1>
          <span>Practice Management</span>
        </div>

        <nav className="sidebar-nav" onClick={closeNav}>
          {payrollOnly ? (
            <NavLink to="/ps" end className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
              <span className="nav-icon">💰</span> Payroll Report
            </NavLink>
          ) : portalOnly ? (
            <NavLink to="/portalPOC" end className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
              <span className="nav-icon">📥</span> Portal POC
            </NavLink>
          ) : (navLinks[section] || navLinks.ritzoini)}
        </nav>

        <div className="sidebar-footer">
          <div className="sidebar-user">
            <div className="avatar">{initials}</div>
            <div className="sidebar-user-info">
              <p>{fullName || profile?.email}</p>
              <span>{profile?.role}</span>
            </div>
          </div>
          <button className="btn-signout" onClick={handleSignOut}>Sign Out</button>
        </div>
      </aside>

      <main className="main-content">
        {/* Section switcher — hidden for single-screen restricted accounts */}
        {!payrollOnly && !portalOnly && (
        <div style={{
          display: 'flex', justifyContent: 'center', gap: 28,
          padding: '12px 0 10px',
          borderBottom: '1px solid var(--gray-100)',
          marginBottom: 0,
        }}>
          {visibleSections.map(s => (
            <button
              key={s.key}
              onClick={() => switchSection(s.key)}
              style={{
                background: 'none', border: 'none', cursor: 'pointer', padding: '2px 0',
                fontSize: '0.8rem', fontWeight: section === s.key ? 700 : 400,
                color: section === s.key ? 'var(--navy)' : 'var(--gray-400)',
                borderBottom: section === s.key ? '2px solid var(--navy)' : '2px solid transparent',
                transition: 'color 0.15s, border-color 0.15s',
                letterSpacing: '0.01em',
              }}
              onMouseEnter={e => { if (section !== s.key) e.currentTarget.style.color = 'var(--gray-600)'; }}
              onMouseLeave={e => { if (section !== s.key) e.currentTarget.style.color = 'var(--gray-400)'; }}
            >
              {s.label}
            </button>
          ))}
        </div>
        )}

        <Outlet />
      </main>
    </div>
  );
}
