import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { useAuth } from './context/AuthContext';
import Layout from './components/layout/Layout.js';
import LoginPage from './pages/LoginPage';
import DashboardPage from './pages/DashboardPage';
import GroupDetailPage from './pages/GroupDetailPage';
import AdminUsersPage from './pages/AdminUsersPage';
import InstructorsPage from './pages/InstructorsPage';
import CalendarPage from './pages/CalendarPage';
import SetPasswordPage from './pages/SetPasswordPage';
import PaymentsPage from './pages/PaymentsPage';
import Payments2Page from './pages/Payments2Page';
import EcwCheckPage from './pages/EcwCheckPage';
import ZohoSyncPage from './pages/ZohoSyncPage';
import RosterPage from './pages/RosterPage';
import SessionsPage from './pages/SessionsPage';
import ComingSoonPage from './pages/ComingSoonPage';
import OOClientsPage from './pages/OOClientsPage';
import OOClientDetailPage from './pages/OOClientDetailPage';
import OOReferralSourcesPage from './pages/OOReferralSourcesPage';
import OOCallsPage from './pages/OOCallsPage';
import OOCallListPage from './pages/OOCallListPage';
import OOTranscriptsPage from './pages/OOTranscriptsPage';
import OOPeerNotesPage from './pages/OOPeerNotesPage';
import PeersPage from './pages/peers/PeersPage';
import PeerPage from './pages/peers/PeerPage';
import ClientPage from './pages/peers/ClientPage';
import NumbersPage from './pages/peers/NumbersPage';
import PayrollPage from './pages/peers/PayrollPage';
import SettingsPage from './pages/peers/SettingsPage';
import PSCoSignPage from './pages/PSCoSignPage';
import PortalPOCPage from './pages/PortalPOCPage';
import ActivityPage from './pages/ActivityPage';

function PrivateRoute({ children, adminOnly = false, coSignOnly = false, portalOnly = false }) {
  const { user, profile, loading } = useAuth();
  if (loading) return <div className="loading-screen"><div className="spinner" /></div>;
  if (!user) return <Navigate to="/login" replace />;
  if (adminOnly && profile?.role !== 'admin') return <Navigate to="/" replace />;
  // Co-Sign Review: admins, plus non-admins flagged ps_cosign.
  if (coSignOnly && profile?.role !== 'admin' && profile?.ps_cosign !== true) {
    return <Navigate to="/" replace />;
  }
  // Portal POC: admins, plus the restricted accounts flagged portal_only.
  if (portalOnly && profile?.role !== 'admin' && profile?.portal_only !== true) {
    return <Navigate to="/" replace />;
  }
  return children;
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/set-password" element={<SetPasswordPage />} />
        <Route path="/" element={
          <PrivateRoute><Layout /></PrivateRoute>
        }>
          <Route index element={<DashboardPage />} />
          <Route path="calendar" element={<CalendarPage />} />
          <Route path="sessions" element={<SessionsPage />} />
          <Route path="groups/:id" element={<GroupDetailPage />} />
          <Route path="supervisors" element={
            <PrivateRoute adminOnly><AdminUsersPage /></PrivateRoute>
          } />
          <Route path="instructors" element={
            <PrivateRoute><InstructorsPage /></PrivateRoute>
          } />
          <Route path="roster" element={
            <PrivateRoute adminOnly><RosterPage /></PrivateRoute>
          } />
          <Route path="zoho-sync" element={
            <PrivateRoute adminOnly><ZohoSyncPage /></PrivateRoute>
          } />
          <Route path="payments" element={
            <PrivateRoute adminOnly><PaymentsPage /></PrivateRoute>
          } />
          <Route path="payments2" element={
            <PrivateRoute adminOnly><Payments2Page /></PrivateRoute>
          } />
          <Route path="ecw-check" element={
            <PrivateRoute adminOnly><EcwCheckPage /></PrivateRoute>
          } />
          {/* Legacy redirect */}
          <Route path="activity" element={
            <PrivateRoute adminOnly><ActivityPage /></PrivateRoute>
          } />
          <Route path="users" element={<Navigate to="/supervisors" replace />} />

          {/* One-On-One section */}
          <Route path="oo" element={<OOClientsPage />} />
          <Route path="oo/clients"          element={<OOClientsPage />} />
          <Route path="oo/clients/:id"      element={<OOClientDetailPage />} />
          <Route path="oo/calls"            element={<OOCallsPage />} />
          <Route path="oo/call-list"        element={<OOCallListPage />} />
          <Route path="oo/transcripts"      element={<OOTranscriptsPage />} />
          <Route path="oo/referral-sources" element={<OOReferralSourcesPage />} />
          <Route path="oo/peer-notes"       element={<OOPeerNotesPage />} />
          <Route path="oo/sessions" element={<ComingSoonPage title="One-On-One Sessions" />} />
          <Route path="oo/payments" element={<ComingSoonPage title="One-On-One Payments" />} />

          {/* Peers section */}
          <Route path="ps" element={<PeersPage />} />
          <Route path="ps/peer/:id" element={<PeerPage />} />
          <Route path="ps/client/:pid" element={
            <PrivateRoute coSignOnly><ClientPage /></PrivateRoute>
          } />
          <Route path="ps/numbers" element={
            <PrivateRoute coSignOnly><NumbersPage /></PrivateRoute>
          } />
          <Route path="ps/payroll" element={
            <PrivateRoute adminOnly><PayrollPage /></PrivateRoute>
          } />
          <Route path="ps/settings" element={
            <PrivateRoute adminOnly><SettingsPage /></PrivateRoute>
          } />
          <Route path="ps/cosign" element={
            <PrivateRoute coSignOnly><PSCoSignPage /></PrivateRoute>
          } />

          {/* Portal POC — peer note transcription into InSync */}
          <Route path="portalPOC" element={
            <PrivateRoute portalOnly><PortalPOCPage /></PrivateRoute>
          } />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}
