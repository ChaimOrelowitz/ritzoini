// Keeps the eCW tab signed in on an unattended PC, and tells Ritzoini how that is going.
//
// The login is kept in chrome.storage.local ("ecwLogin") on this machine only. It goes into eCW's
// own login page and nowhere else: never logged, never in the heartbeat, never handed to the popup.
//
// Lockout rule: after a failed attempt, 30 minutes before the next (5 after a good one), and after
// 2 failures in a row nothing more until the login is saved again or "Try sign-in now" is pressed.
// A one-time code stops it at once.
//
// With auto sign-in on, it only works during office hours (workHours below), and:
//   - eCW's timeout popups ("Absolute Session Expiration", the inactivity one) are seen within a
//     minute: it logs out and signs in fresh, which starts a new 8-hour session;
//   - a tab that stops answering twice in a row (an open dialog box, a frozen page) is closed and
//     it signs in from a new tab. Nobody works on that computer, so nothing is lost.
//
// eCW's pages (checked against V12.0.3):
//   newLogin.jsp            #doctorID + #nextStep
//   authenticate/getPwdPage #passwordField (disabled until the page finishes loading) + #Login
//   OTPVerification.jsp     known by its address only; it can't be opened without a login in progress
//   #err holds the error; #isCaptcha is "0" when there is no captcha.

const ECW_HOST = "nysphis2sr72r38w2lapp.ecwcloud.com";
const LOGIN_URL = `https://${ECW_HOST}/mobiledoc/jsp/webemr/login/newLogin.jsp`;
const LOGOUT_URL = `https://${ECW_HOST}/mobiledoc/jsp/webemr/logout.jsp?seamLessSSODisconnect=yes`;
const RETRY_MS = 30 * 60e3;              // after a failed attempt
const MIN_GAP_MS = 5 * 60e3;             // after a good one
const MAX_FAILURES = 2;
const STUCK_LIMIT = 2;                   // checks in a row with no answer before the tab is replaced
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// ── injected into the eCW tab (self-contained) ─────────────────────────────
// Which eCW page this is. MAIN world: needs the page's own variables.
function pageStateInPage() {
  const el = (id) => document.getElementById(id);
  const onLogin = /\/webemr\/login\//i.test(location.pathname);
  const captcha = el("isCaptcha") ? el("isCaptcha").value : "0";
  const out = {
    kind: "other", loaded: document.readyState === "complete",
    sent: document.documentElement.dataset.ritzoiniSent === "1",      // same page we already submitted
    err: ((el("err") || {}).textContent || "").replace(/\s+/g, " ").trim(),
    blocked: window.newLogin_bBlocked === true || window.newLoginStep_isUserSoftLockOut === true,
    captcha: (captcha !== "0" && captcha !== "") || window.newLogin_bCaptcha === true || window.newLogin_strCloudFlareTurnstileEnable === "yes",
    // eCW's own flags for its "session expiring" popups (absolute 8-hour limit, inactivity).
    expiring: window.isAbsSessionExpiredPopupVisible === true || window.isSessionExpiredPopupVisible === true,
  };
  if (/\/login\/OTPVerification/i.test(location.pathname)) out.kind = "otp";
  else if (el("passwordField") && el("Login")) {
    // Log In fails silently if pressed before eCW has enabled the field and loaded its strength meter.
    const meter = !document.querySelector("password-strength") || !!document.querySelector("#pswdMeter1 span");
    out.kind = "password"; out.loaded = out.loaded && (out.sent || (meter && !el("passwordField").disabled));
  }
  else if (el("doctorID") && el("nextStep")) out.kind = "username";
  else if (onLogin) out.kind = "login_other";
  else if (window.trUserId && window.csrfToken) out.kind = "home";
  return out;
}

// The page can look signed in long after eCW ended the session, so ask eCW (it answers 403 then).
async function sessionAliveInPage() {
  const date = new Date().toISOString().slice(0, 10);
  const body = new URLSearchParams({ duration: 15, dayView: 1, providers: window.trUserId, facilities: 0, startDate: date, endDate: date,
    weekDay: new Date(date + "T00:00:00Z").getUTCDay() + 1, doNotGetRecFacility: 0, noWHoursForProv: 0, deptId: 0,
    loadClipboard: 0, loadTasks: 0, moduleName: "ResourceSchedule" });
  try {
    const r = await fetch("/mobiledoc/jsp/webemr/scheduling/getEncountersJson.jsp?TrUserId=" + window.trUserId + "&Device=webemr", {
      method: "POST", credentials: "include", redirect: "manual", signal: AbortSignal.timeout(20000), body: body.toString(),
      headers: { "Accept": "application/json, text/plain, */*", "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-CSRF-TOKEN": window.csrfToken, "isAjaxRequest": "true" } });
    if (r.type === "opaqueredirect" || r.status === 401 || r.status === 403) return "expired";
    return r.ok ? "alive" : "unknown";
  } catch (e) { return "unknown"; }
}

// Type into a field and press a button, with the events eCW's scripts listen for.
function fillAndPressInPage(host, fieldId, buttonId, value) {
  if (location.protocol !== "https:" || location.host !== host || !/\/webemr\/login\//i.test(location.pathname)) return false;
  const field = document.getElementById(fieldId), button = document.getElementById(buttonId);
  if (!field || !button || field.disabled) return false;
  field.focus();
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
  document.documentElement.dataset.ritzoiniSent = "1";
  setTimeout(() => button.click(), 300);
  return true;
}

// Switch off eCW's "Leave site?" warning. MAIN world: the handlers are the page's own.
function clearLeaveWarningInPage() {
  window.onbeforeunload = null;
  try { if (window.jQuery) window.jQuery(window).off("beforeunload"); } catch (e) { /* the steps below still cover it */ }
  // Handlers added with addEventListener can't be listed or removed, so stop them from running...
  window.addEventListener("beforeunload", (e) => e.stopImmediatePropagation(), true);
  // ...and for one that still runs before ours, make asking for the warning do nothing.
  const proto = window.BeforeUnloadEvent && window.BeforeUnloadEvent.prototype;
  if (proto) {
    Object.defineProperty(proto, "preventDefault", { configurable: true, value() {} });
    Object.defineProperty(proto, "returnValue", { configurable: true, get: () => "", set() {} });
  }
  return true;
}

// ── tab helpers ────────────────────────────────────────────────────────────
// null when the page can't be reached: mid-navigation, an error page, or frozen.
async function inTab(tabId, func, args = [], world = "MAIN", ms = 10000) {
  try {
    const run = chrome.scripting.executeScript({ target: { tabId }, world, func, args });
    run.catch(() => {});
    const res = await Promise.race([run, pause(ms)]);
    return res && res[0] ? res[0].result : null;
  } catch (e) { return null; }
}

// False if the page never answered, which is what an open "Leave site?" box looks like.
// A page that can't be scripted at all (a browser error page) has no warning to clear, so that is fine.
async function clearLeaveWarning(tabId, ms = 10000) {
  const run = (allFrames) => chrome.scripting.executeScript({ target: { tabId, allFrames }, world: "MAIN", injectImmediately: true, func: clearLeaveWarningInPage })
    .then(() => true, () => true);
  if (!(await Promise.race([run(false), pause(ms)]))) return false;
  await Promise.race([run(true), pause(3000)]);       // a frame inside the page can raise the warning too
  return true;
}

// Where the tab is, for last_error. Without what follows "?" or "#", which can hold session or patient ids.
async function whereIs(tabId) {
  try {
    const t = await chrome.tabs.get(tabId);
    const url = t.url ? t.url.split(/[?#]/)[0].slice(0, 90) : "an address outside eCW";
    return `Tab: ${url} "${(t.title || "no title").slice(0, 40)}"`;
  } catch (e) { return "The tab was closed"; }
}

// The tab the lock and export jobs use, else any other tab on eCW.
async function anyEcwTab() {
  return (await findEcwTab()) || (await chrome.tabs.query({ url: "https://*.ecwcloud.com/*" })).filter((t) => !stuckTabs.has(t.id))[0];
}

// Close a tab that stopped answering and open a new one. If it won't close, it is skipped from now on.
async function replaceTab(tab) {
  stuckTabs.add(tab.id);
  try { await chrome.tabs.remove(tab.id); } catch (e) { /* skipped instead */ }
  await pause(3000);
  return openEcwTab();
}

async function openEcwTab() {
  try { return await chrome.tabs.create({ url: LOGIN_URL, active: false }); }
  catch (e) { return (await chrome.windows.create({ url: LOGIN_URL, focused: false })).tabs[0]; }     // browser running with no window
}

// Poll the page until done(page) is true; returns the last page seen either way (null = never readable).
async function waitPage(tabId, done, ms) {
  const end = Date.now() + ms;
  let page = null;
  do {
    page = await inTab(tabId, pageStateInPage);
    if (page && done(page)) return page;
    await pause(1000);
  } while (Date.now() < end);
  return page;
}

// "home" only if eCW itself still accepts the session.
async function lookAt(tab) {
  if (tab.discarded) await chrome.tabs.reload(tab.id);
  const page = await waitPage(tab.id, (p) => p.loaded && p.kind !== "other", 20000);
  if (!page || page.kind !== "home") return page || { kind: "unreachable" };
  if (page.expiring) return { kind: "expiring" };
  let alive = await inTab(tab.id, sessionAliveInPage, [], "MAIN", 25000);
  if (alive === "expired") { await pause(3000); alive = await inTab(tab.id, sessionAliveInPage, [], "MAIN", 25000); }
  if (alive === "expired") return { kind: "expired" };
  return { kind: "home", unsure: alive !== "alive" };
}

// ── state, badge, heartbeat ────────────────────────────────────────────────
const NO_STATE = { status: null, lastAttempt: null, lastError: null, lastResult: null, failures: 0, paused: false, otp: false, pending: false, stuck: 0 };
async function signinState() { return { ...NO_STATE, ...(await chrome.storage.local.get("signin")).signin }; }
async function signinSettings() {
  const s = await chrome.storage.local.get(["ecwLogin", "autoSignIn"]);
  const login = s.ecwLogin && s.ecwLogin.username && s.ecwLogin.password ? s.ecwLogin : null;
  return { login, username: (s.ecwLogin || {}).username || "", hasPassword: !!(s.ecwLogin || {}).password, auto: !!s.autoSignIn };
}

// Red SIGN badge when a person has to sign in. Returns whether it is showing.
async function signInBadge() {
  const st = await signinState(), cfg = await signinSettings();
  const needed = ["otp_required", "locked_out_paused"].includes(st.status) || (st.status === "signed_out" && cfg.auto && !cfg.login);
  if (needed) {
    await chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
    await chrome.action.setBadgeText({ text: "SIGN" });
    await chrome.action.setTitle({ title: "eCW sign-in needed: " + (st.lastError || st.status) });
  } else {
    if ((await chrome.action.getBadgeText({})) === "SIGN") await chrome.action.setBadgeText({ text: "" });
    await chrome.action.setTitle({ title: "eCW Group Sessions" });
  }
  return needed;
}

async function sendHeartbeat(st, auto) {
  const cfg = await settings();
  if (!cfg.appKey) return;
  let error = null;
  try {
    const r = await fetch(cfg.appUrl + "/api/ecw-lock/heartbeat", {
      method: "POST", signal: AbortSignal.timeout(20000), headers: { "Content-Type": "application/json", "x-ecw-key": cfg.appKey },
      body: JSON.stringify({ status: st.status, last_login_attempt: st.lastAttempt ? new Date(st.lastAttempt).toISOString() : null,
        last_error: st.lastError, extension_version: chrome.runtime.getManifest().version, auto_sign_in: auto }) });
    if (!r.ok) error = `Ritzoini answered ${r.status}`;
  } catch (e) { error = e.message; }
  await chrome.storage.local.set({ lastBeat: { at: Date.now(), error } });
}

// eCW's own message, without the login in case it repeats it.
function safeError(text, login) {
  let t = String(text || "");
  for (const secret of login ? [login.password, login.username] : []) t = t.split(secret).join("•••");
  return t.replace(/\s+/g, " ").trim().slice(0, 200);
}

async function report(change, auto) {
  const st = { ...(await signinState()), ...change };
  await chrome.storage.local.set({ signin: st });
  await signInBadge();
  await sendHeartbeat(st, auto);
  return st;
}

// ── signing in ─────────────────────────────────────────────────────────────
// One attempt. Returns { ok } | { otp } | { stop, error } (don't try again) | { failed, error } | { notTried, error, stuck? }.
// logoutFirst: the session is still alive but about to end (eCW's popup), so end it first; otherwise
// the login page could send the tab straight back to the same dying session.
async function signIn(tab, login, auto, { logoutFirst = false } = {}) {
  // Always from a fresh login page: a token from one that sat open has expired, and eCW counts that as an error.
  // eCW's "Leave site?" warning would stop that, so it is switched off first.
  if (!(await clearLeaveWarning(tab.id))) return { notTried: true, stuck: true, error: `Page not responding, maybe a dialog box is open. ${await whereIs(tab.id)}` };
  if (logoutFirst) {
    await chrome.tabs.update(tab.id, { url: LOGOUT_URL });
    await pause(2000);
    await waitPage(tab.id, (p) => p.loaded && ["username", "login_other"].includes(p.kind), 30000);    // goes on either way
  }
  await chrome.tabs.update(tab.id, { url: LOGIN_URL });
  await pause(2000);
  let page = await waitPage(tab.id, (p) => p.loaded && !p.sent && p.kind !== "other", 45000);
  if (page && page.kind === "home") return { ok: true };
  if (page && page.kind === "otp") return { otp: true };
  if (!page || page.kind !== "username") return { notTried: true, error: `eCW's login page didn't load. ${await whereIs(tab.id)}` };
  const refuse = (p) => (p.blocked ? { stop: true, error: p.err || "eCW says this login is blocked" } : p.captcha ? { stop: true, error: "eCW is asking for a captcha" } : null);
  if (refuse(page)) return refuse(page);

  await report({ status: "signing_in", lastAttempt: Date.now(), pending: true }, auto);
  const before = page.err;
  // Finished with a page once eCW has loaded the next one, or written a new error on this one.
  const moved = (p, was) => p.loaded && p.kind !== "other" && (!p.sent || (p.err && p.err !== was));

  await pause(1500);                                  // let eCW's scripts finish setting up
  if (!(await inTab(tab.id, fillAndPressInPage, [ECW_HOST, "doctorID", "nextStep", login.username], "ISOLATED"))) return { failed: true, error: "Couldn't fill in the username" };
  page = await waitPage(tab.id, (p) => moved(p, before) && p.kind !== "login_other", 45000);
  if (page && page.kind === "otp") return { otp: true };
  if (page && page.kind === "home") return { ok: true };
  if (!page || page.kind !== "password") return { failed: true, error: (page && page.err) || "The password page didn't appear" };
  if (refuse(page)) return refuse(page);

  const onPassword = page.err;
  await pause(1500);
  if (!(await inTab(tab.id, fillAndPressInPage, [ECW_HOST, "passwordField", "Login", login.password], "ISOLATED"))) return { failed: true, error: "Couldn't fill in the password" };
  page = await waitPage(tab.id, (p) => moved(p, onPassword) && p.kind !== "login_other", 75000);
  if (page && page.kind === "home") return { ok: true };
  if (page && page.kind === "otp") return { otp: true };
  if (page && refuse(page)) return refuse(page);
  if (page && page.kind === "login_other") return { stop: true, error: "eCW showed a page after the password that needs a person" };
  return { failed: true, error: (page && page.err) || "Still not signed in after the password" };
}

let checking = false;
// Look at the eCW tab, sign in if that's allowed now, and report.
//   manual:  "Try sign-in now": ignores the 30 minutes and clears a stop
//   passive: a page finished loading; only notes that it is signed in
// Returns { status, signedIn } (signedIn = this check signed in), or { busy }.
async function checkLogin({ manual = false, passive = false } = {}) {
  if (checking) return { busy: true };
  checking = true;
  try {
    const cfg = await signinSettings();
    let st = await signinState();
    let tab = await anyEcwTab();

    if (passive) {
      if (!tab || (st.status === "logged_in" && !st.pending)) return { status: st.status };
      if ((await lookAt(tab)).kind !== "home") return { status: st.status };
      await report({ ...NO_STATE, status: "logged_in", lastAttempt: st.lastAttempt, lastResult: "Signed in" }, cfg.auto);
      return { status: "logged_in" };
    }

    // The browser closed or the extension stopped during an attempt, so its result was never recorded.
    const unfinished = st.pending;
    if (manual) st = { ...st, failures: 0, paused: false, otp: false };
    const finish = async (change) => ({ status: (await report({ ...st, pending: false, ...change }, cfg.auto)).status });
    const signedIn = (more) => finish({ ...NO_STATE, status: "logged_in", lastAttempt: st.lastAttempt, ...more });

    if (!tab) {
      if (!cfg.auto && !manual) return finish({ status: "no_tab" });
      try { tab = await openEcwTab(); } catch (e) { return finish({ status: "no_tab", lastError: "Couldn't open an eCW tab" }); }
    }
    if (cfg.auto) chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});

    let page = await lookAt(tab);
    if (page.kind === "home") {
      const out = await signedIn({ lastResult: unfinished ? "Signed in" : st.lastResult, lastError: page.unsure ? "Looks signed in, but eCW didn't answer" : null });
      return { ...out, signedIn: unfinished };
    }
    if (unfinished && !manual) {
      st.failures += 1; st.paused = st.failures >= MAX_FAILURES;
      st.lastError = st.lastResult = "The last sign-in was interrupted";
    }
    const OTP = { status: "otp_required", otp: true, lastError: "eCW is asking for a one-time code", lastResult: "Stopped: one-time code needed" };
    if (!manual && (page.kind === "otp" || st.otp)) return finish(OTP);
    if (!manual && st.paused) return finish({ status: "locked_out_paused" });
    if (!cfg.login) return finish({ status: "signed_out", lastError: cfg.auto || manual ? "No eCW login is saved" : null });
    if (!manual && !cfg.auto) return finish({ status: "signed_out" });
    if (!manual && st.lastAttempt && Date.now() - st.lastAttempt < (st.failures ? RETRY_MS : MIN_GAP_MS)) return finish({ status: "signed_out" });

    await chrome.storage.local.set({ signin: { ...st, pending: false } });
    let r = await signIn(tab, cfg.login, cfg.auto, { logoutFirst: page.kind === "expiring" });
    let note = page.kind === "expiring" ? "eCW's timeout popup: signed in again" : "Signed in";
    if (r.stuck && cfg.auto && st.stuck + 1 >= STUCK_LIMIT) {
      tab = await replaceTab(tab);
      r = await signIn(tab, cfg.login, cfg.auto);
      note = "Closed a tab that stopped responding and signed in from a new one";
    }
    st = { ...st, lastAttempt: (await signinState()).lastAttempt };
    if (r.ok) return { ...(await signedIn({ lastResult: note })), signedIn: true };
    if (r.otp) return finish(OTP);
    const error = safeError(r.error, cfg.login);
    if (r.notTried) return finish({ status: "signed_out", lastError: error, lastResult: error, stuck: r.stuck ? st.stuck + 1 : 0 });
    const failures = st.failures + 1, paused = !!r.stop || failures >= MAX_FAILURES;
    return finish({ status: paused ? "locked_out_paused" : "signed_out", failures, paused, lastError: error, lastResult: "Failed: " + error });
  } finally { checking = false; }
}

// ── office hours ───────────────────────────────────────────────────────────
// From Ritzoini (backend/utils/workHours.js), which knows Yom Tov. If Ritzoini can't be reached: its last
// answer while that still holds, else Sunday–Thursday 7–6, Friday 7–4 New York time (no Yom Tov).
async function workHours() {
  const cfg = await settings();
  if (cfg.appKey) {
    try {
      const r = await fetch(cfg.appUrl + "/api/ecw-lock/hours", { headers: { "x-ecw-key": cfg.appKey }, signal: AbortSignal.timeout(15000) });
      if (r.ok) { const h = await r.json(); await chrome.storage.local.set({ hours: h }); return h; }
    } catch (e) { /* fall back below */ }
  }
  const { hours } = await chrome.storage.local.get("hours");
  const until = hours && Date.parse(hours.working ? hours.window_end : hours.next_start);
  if (until && Date.now() < until) return hours;
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23" })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  const mins = Number(p.hour) * 60 + Number(p.minute), end = p.weekday === "Sat" ? 0 : p.weekday === "Fri" ? 16 * 60 : 18 * 60;
  return { working: mins >= 7 * 60 && mins < end, reason: "local", next_start: null };
}

// Automatic work (sign-in, lock, send) is allowed now? Always, on a copy without auto sign-in.
async function autoAllowed() {
  return !(await signinSettings()).auto || (await workHours()).working;
}

// Outside office hours: only report. A stop that needs a person stays visible.
async function offHours() {
  const st = await signinState(), cfg = await signinSettings();
  await report(["otp_required", "locked_out_paused"].includes(st.status) ? {} : { status: "off_hours", pending: false }, cfg.auto);
}

// Every minute on the auto sign-in computer while signed in: has eCW's timeout popup appeared, or has
// the tab dropped to the login page? Then check now instead of at the next 15-minute turn.
async function needsCheckNow() {
  const cfg = await signinSettings(), st = await signinState();
  if (!cfg.auto || st.status !== "logged_in") return false;
  const tab = await anyEcwTab();
  const p = tab && (await inTab(tab.id, pageStateInPage, [], "MAIN", 5000));
  return !!p && (p.expiring || ["username", "password", "login_other"].includes(p.kind));
}

// Popup: save the login. A blank password keeps the saved one; both blank removes the login.
async function saveLogin(username, password) {
  const { ecwLogin } = await chrome.storage.local.get("ecwLogin");
  username = String(username || "").trim();
  if (!username && !password) await chrome.storage.local.remove("ecwLogin");
  else if (!username) return { error: "Type the username." };
  else {
    const keep = password || (ecwLogin || {}).password;
    if (!keep) return { error: "Type the password." };
    await chrome.storage.local.set({ ecwLogin: { username, password: keep } });
  }
  const st = await signinState();
  await chrome.storage.local.set({ signin: { ...st, failures: 0, paused: false, otp: false, status: st.paused || st.otp ? "signed_out" : st.status } });
  await signInBadge();
  return signinInfo();
}

// Popup: everything it shows. The password itself is never included.
async function signinInfo() {
  const cfg = await signinSettings(), st = await signinState();
  const { lastBeat, hours } = await chrome.storage.local.get(["lastBeat", "hours"]);
  return { username: cfg.username, hasPassword: cfg.hasPassword, auto: cfg.auto, state: st, beat: lastBeat || null, hours: hours || null };
}
