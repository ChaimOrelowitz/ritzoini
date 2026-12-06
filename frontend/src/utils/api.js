import supabase from '../supabaseClient';

const API = process.env.REACT_APP_API_URL || 'http://localhost:4000';

async function authFetch(path, options = {}) {
  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token;
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`Server error (${res.status})`); }
  if (!res.ok) throw new Error(json.error || 'Request failed');
  return json;
}

export const api = {
  // Groups
  getGroups:      (archived = false) => authFetch(`/api/groups?archived=${archived}`),
  getGroup:       (id) => authFetch(`/api/groups/${id}`),
  createGroup:    (body) => authFetch('/api/groups', { method: 'POST', body: JSON.stringify(body) }),
  updateGroup:    (id, body) => authFetch(`/api/groups/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  endGroup:       (id) => authFetch(`/api/groups/${id}/end`,       { method: 'POST' }),
  unendGroup:     (id) => authFetch(`/api/groups/${id}/unend`,     { method: 'POST' }),
  archiveGroup:   (id) => authFetch(`/api/groups/${id}/archive`,   { method: 'POST' }),
  unarchiveGroup: (id) => authFetch(`/api/groups/${id}/unarchive`, { method: 'POST' }),

  // Sessions
  getSessions:        (groupId) => authFetch(`/api/sessions?group_id=${groupId}`),
  getCalendarSessions:(supervisorId, includeArchived) => {
    const params = new URLSearchParams();
    if (supervisorId) params.set('supervisor_id', supervisorId);
    if (includeArchived) params.set('include_archived', 'true');
    const qs = params.toString();
    return authFetch(`/api/sessions/calendar${qs ? `?${qs}` : ''}`);
  },
  // → { open, locked, locked_total }: every not-locked session, plus one page of locked ones (newest first).
  getAllSessions: (supervisorId, { zohoOnly = false, lockedLimit = 200, lockedOffset = 0 } = {}) => {
    const params = new URLSearchParams();
    if (supervisorId) params.set('supervisor_id', supervisorId);
    if (zohoOnly) params.set('zoho_only', '1');
    params.set('locked_limit', String(lockedLimit));
    params.set('locked_offset', String(lockedOffset));
    return authFetch(`/api/sessions/all?${params.toString()}`);
  },
  updateSession: (id, body) => authFetch(`/api/sessions/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  cancelSession:    (id, add_session = true) => authFetch(`/api/sessions/${id}/cancel`, { method: 'POST', body: JSON.stringify({ add_session }) }),
  uncancelSession:  (id) => authFetch(`/api/sessions/${id}/uncancel`,      { method: 'POST' }),
  restoreSkip:      (id) => authFetch(`/api/sessions/${id}/restore-skip`,  { method: 'POST' }),
  returnToAuto:     (id) => authFetch(`/api/sessions/${id}/return-to-auto`, { method: 'POST' }),
  lockSession:    (id) => authFetch(`/api/sessions/${id}/lock`,           { method: 'POST' }),
  generateNote:   (id) => authFetch(`/api/sessions/${id}/generate-note`,  { method: 'POST' }),
  sendEmail:      (id) => authFetch(`/api/sessions/${id}/send-email`,      { method: 'POST' }),
  bulkNotes:     (groupId, notes_text, start_from) => authFetch(`/api/sessions/bulk-notes/${groupId}`, {
    method: 'POST', body: JSON.stringify({ notes_text, start_from }),
  }),
  compileNotes:  (groupId) => authFetch(`/api/sessions/compile-notes/${groupId}`),

  // Users
  getUsers:   () => authFetch('/api/users'),
  getMyProfile: () => authFetch('/api/users/me'),
  updateMyProfile: (body) => authFetch('/api/users/me', { method: 'PATCH', body: JSON.stringify(body) }),
  inviteUser: (email, first_name, last_name, phone, role) =>
    authFetch('/api/users/invite', { method: 'POST', body: JSON.stringify({ email, first_name, last_name, phone, role }) }),
  updateUser:     (id, body) => authFetch(`/api/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  resetPassword:  (id) => authFetch(`/api/users/${id}/reset-password`, { method: 'POST' }),

  // Config
  getEmailEnabled:  () => authFetch('/api/config/email'),
  setEmailEnabled:  (enabled) => authFetch('/api/config/email', { method: 'POST', body: JSON.stringify({ enabled }) }),
  getDeliveryMode:  () => authFetch('/api/config/soap-note-delivery'),
  setDeliveryMode:  (mode) => authFetch('/api/config/soap-note-delivery', { method: 'POST', body: JSON.stringify({ mode }) }),
  testZoho:         (sessionId) => authFetch('/api/config/zoho-test' + (sessionId ? `?session_id=${sessionId}` : '')),
  testZohoWrite:    () => authFetch('/api/config/zoho-write-test', { method: 'POST' }),
  zohoExchange:     (code) => authFetch('/api/config/zoho-exchange', { method: 'POST', body: JSON.stringify({ code }) }),
  inspectOccurrence:(id) => authFetch('/api/config/zoho-inspect?occurrence_id=' + encodeURIComponent(id)),
  syncZohoGroups:   () => authFetch('/api/config/zoho-sync-groups', { method: 'POST' }),
  getActivity:      (params = {}) => authFetch('/api/activity?' + new URLSearchParams(params).toString()),
  getActivityUsers: () => authFetch('/api/activity/users'),
  getZohoGroups:    () => authFetch('/api/config/zoho-groups'),
  getZohoAlignment: () => authFetch('/api/config/zoho-alignment'),
  getZohoAutoCreatePreview: () => authFetch('/api/config/zoho-autocreate-preview'),
  getRoster:        () => authFetch('/api/config/zoho-roster'),
  getTherapistCounts: () => authFetch('/api/config/zoho-therapist-counts'),
  getLastZohoSync:  () => authFetch('/api/config/zoho-last-sync'),
  linkZohoInstructor: (zoho_instructor_id, ritzoini_instructor_id) =>
    authFetch('/api/config/zoho-instructor-link', { method: 'POST', body: JSON.stringify({ zoho_instructor_id, ritzoini_instructor_id }) }),
  zohoLockBackfill: (apply) => authFetch('/api/config/zoho-lock-backfill', { method: 'POST', body: JSON.stringify({ apply: !!apply }) }),

  // Pay Periods
  getPayPeriods:    () => authFetch('/api/pay-periods'),
  createPayPeriod:  (body) => authFetch('/api/pay-periods', { method: 'POST', body: JSON.stringify(body) }),
  generatePayPeriods: (body = {}) => authFetch('/api/pay-periods/generate', { method: 'POST', body: JSON.stringify(body) }),
  updatePayPeriod:  (id, body) => authFetch(`/api/pay-periods/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deletePayPeriod:  (id) => authFetch(`/api/pay-periods/${id}`, { method: 'DELETE' }),

  // Payments / Reconciliation
  getPaymentSessions: (supervisor_id, start_date, end_date) =>
    authFetch(`/api/payments/sessions?supervisor_id=${supervisor_id}&start_date=${start_date}&end_date=${end_date}`),
  getUnpaidSessions: (supervisor_id) => authFetch(`/api/payments/unpaid?supervisor_id=${supervisor_id}`),
  confirmPayment: (session_ids) => authFetch('/api/payments/confirm', { method: 'POST', body: JSON.stringify({ session_ids }) }),

  // Bulk Import
  parseBulkImport: (text) => authFetch('/api/bulk-import/parse', { method: 'POST', body: JSON.stringify({ text }) }),
  confirmBulkImport: (groups) => authFetch('/api/bulk-import/confirm', { method: 'POST', body: JSON.stringify({ groups }) }),

  // Billing / Pay Stub
  parseBillingText: (text) => authFetch('/api/billing/parse-text', { method: 'POST', body: JSON.stringify({ text }) }),
  saveBillingMappings: (mappings, entries) => authFetch('/api/billing/save-mappings', { method: 'POST', body: JSON.stringify({ mappings, entries }) }),

  // Generic helpers (used by OO / PS sections)
  get:    (path)        => authFetch(`/api${path}`),
  post:   (path, body)  => authFetch(`/api${path}`, { method: 'POST',   body: JSON.stringify(body) }),
  put:    (path, body)  => authFetch(`/api${path}`, { method: 'PUT',    body: JSON.stringify(body) }),
  patch:  (path, body)  => authFetch(`/api${path}`, { method: 'PATCH',  body: JSON.stringify(body) }),
  delete: (path)        => authFetch(`/api${path}`, { method: 'DELETE' }),
  // Binary/attachment downloads. authFetch always parses JSON, so a PDF or CSV
  // body has to bypass it; the JWT still has to be attached by hand.
  download: async (path, filename) => {
    const { data: { session } } = await supabase.auth.getSession();
    const token = session?.access_token;
    const res = await fetch(`${API}/api${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      let msg = `Download failed (${res.status})`;
      try { msg = (await res.json()).error || msg; } catch { /* not json */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  postForm: async (path, formData) => {
    const { data: { session } } = await supabase.auth.getSession();
    const token = session?.access_token;
    const res = await fetch(`${API}/api${path}`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: formData,
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || 'Upload failed');
    return json;
  },

  // Peer Digest
  generatePeerDigest: (clientId) => authFetch('/api/oo/peer-digest/generate', { method: 'POST', body: JSON.stringify({ client_id: clientId }) }),
  getPeerDigest:      (clientId) => authFetch(`/api/oo/peer-digest/client/${clientId}`),

  // OO AI helpers
  magicNote:           (apptId)        => authFetch(`/api/oo/appointments/${apptId}/magic-note`,      { method: 'POST' }),
  summarizeSession:    (apptId, notes) => authFetch(`/api/oo/appointments/${apptId}/summarize-session`, { method: 'POST', body: JSON.stringify({ raw_notes: notes }) }),
  updateClientSummary: (clientId)      => authFetch(`/api/oo/clients/${clientId}/update-summary`,     { method: 'POST' }),

  // Instructors
  getInstructors:   () => authFetch('/api/instructors'),
  createInstructor: (body) => authFetch('/api/instructors', { method: 'POST', body: JSON.stringify(body) }),
  updateInstructor: (id, body) => authFetch(`/api/instructors/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteInstructor: (id) => authFetch(`/api/instructors/${id}`, { method: 'DELETE' }),
};
