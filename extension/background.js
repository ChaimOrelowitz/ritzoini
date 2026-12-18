importScripts("pull.js", "payroll.js", "lock.js", "signin.js");

let running = false;
const DEFAULT_APP = "https://ritzoini.onrender.com";
const iso = (d) => d.toISOString().slice(0, 10);

async function settings() {
  const s = await chrome.storage.local.get(["appUrl", "appKey", "sendToApp", "saveCsv", "autoSend"]);
  return { appUrl: (s.appUrl || DEFAULT_APP).replace(/\/+$/, ""), appKey: s.appKey || "", sendToApp: s.sendToApp !== false,
    saveCsv: !!s.saveCsv, autoSend: s.autoSend !== false };
}

// Send one export to Ritzoini → Payments 2.0 → eCW check. Same rows sent twice are counted once there.
async function sendToApp(cfg, rows, filename, missingDays) {
  const r = await fetch(cfg.appUrl + "/api/payments2/ecw/ingest", {
    method: "POST", headers: { "Content-Type": "application/json", "x-ecw-key": cfg.appKey },
    body: JSON.stringify({ csv: exportCsv(rows), filename, missing_days: missingDays || [] }),
  });
  let body = {}; try { body = await r.json(); } catch (e) { /* not json */ }
  if (!r.ok) throw new Error(body.error || `Ritzoini answered ${r.status}`);
  return body;
}

async function saveCsv(rows, filename) {
  const url = "data:text/csv;charset=utf-8," + encodeURIComponent(exportCsv(rows));
  await chrome.downloads.download({ url, filename });
}

// Every 15 min while logged in: refresh the last 3 weeks (catches late signing/billing).
// Results are cached per encounter (IDs + timestamps only, no names), so full reports are fast.
// When connected to Ritzoini, the refresh is also sent there about every hour (times the office's check-in step).
async function refresh() {
  if (running) return;
  running = true;
  try {
    const from = iso(new Date(Date.now() - 21 * 864e5));
    const res = await runSync(from, "");
    if (res.error) { if (!(await signInBadge())) chrome.action.setBadgeText({ text: "" }); await chrome.storage.local.set({ last: { error: res.error, at: Date.now() } }); return; }
    const notReady = res.rows.filter((r) => !/^(CANC|N\/S|R\/S)/.test(r.visit_status) && !(r.signed === "yes" && r.billed === "yes")).length;
    const prev = (await chrome.storage.local.get("lastSent")).lastSent || 0;
    const cfg = await settings();
    let sent = null;
    if (cfg.appKey && cfg.autoSend && Date.now() - prev > 55 * 60e3) {
      try {
        const out = await sendToApp(cfg, res.rows, `extension auto ${from}_to_${iso(new Date())}.csv`, res.missingDays);
        sent = { at: Date.now(), changed: out.changed_count || 0, added: out.new_count || 0 };
        await chrome.storage.local.set({ lastSent: Date.now() });
      } catch (e) { sent = { at: Date.now(), error: e.message }; }
    }
    await chrome.storage.local.set({ last: { notReady, at: Date.now(), sent } });
    chrome.action.setBadgeBackgroundColor({ color: notReady ? "#d93025" : "#188038" });
    chrome.action.setBadgeText({ text: notReady ? String(notReady) : "✓" });
  } finally { running = false; }
}

// Months covered by [from, to], clipped to the range.
function months(from, to) {
  const out = [];
  let m = new Date(from.slice(0, 7) + "-01T00:00:00Z");
  while (iso(m) <= to) {
    const next = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1));
    const a = iso(m) < from ? from : iso(m);
    const last = iso(new Date(next - 864e5));
    out.push([a, last < to ? last : to]);
    m = next;
  }
  return out;
}

// Report: one eCW pull per month (each stays small, so nothing gets cut off),
// each month sent to Ritzoini and/or saved as its own CSV.
async function buildReport(from, to) {
  if (running) return { error: "Already running — try again in a minute." };
  running = true;
  const status = (t, err) => chrome.storage.local.set({ job: { text: t, err: !!err, at: Date.now() } });
  try {
    const cfg = await settings();
    const send = cfg.sendToApp && !!cfg.appKey;
    const save = cfg.saveCsv || !send;
    const end = to || iso(new Date());
    const list = months(from, end);
    let total = 0, added = 0, changed = 0;
    const warnings = [];
    for (let i = 0; i < list.length; i++) {
      const [a, b] = list[i];
      const label = list.length > 1 ? `${a.slice(0, 7)} (${i + 1} of ${list.length})` : `${a} to ${b}`;
      await status(`Pulling ${label}…`);
      let r = await runSync(a, b);
      if (r.error) { await status(`${label}: ${r.error}`, true); return r; }
      if (r.missingDays && r.missingDays.length) {            // one slower retry for days eCW wouldn't load
        await status(`Retrying ${label} — eCW skipped ${r.missingDays.length} day(s)…`);
        await new Promise((res) => setTimeout(res, 5000));
        const again = await runSync(a, b);
        if (!again.error) r = again;
      }
      if (r.missingDays && r.missingDays.length) warnings.push(...r.missingDays);
      const name = `ecw-export_${a}_to_${b}.csv`;
      total += r.rows.length;
      if (save) await saveCsv(r.rows, name);
      if (send) {
        await status(`Sending ${label} to Ritzoini…`);
        try { const out = await sendToApp(cfg, r.rows, name, r.missingDays); added += out.new_count || 0; changed += out.changed_count || 0; }
        catch (e) { await status(`${label}: couldn't send to Ritzoini — ${e.message}`, true); return { error: e.message }; }
      }
      if (i < list.length - 1) await new Promise((res) => setTimeout(res, 2000));   // breather between months
    }
    const where = [send && `sent to Ritzoini (${added} new, ${changed} updated)`, save && "saved to Downloads"].filter(Boolean).join(" and ");
    const warn = warnings.length ? ` Warning: eCW wouldn't load ${warnings.join(", ")} — run those dates again.` : "";
    await status(`Done: ${total} encounters, ${where}.${warn}`, !!warn);
    if (send) await chrome.storage.local.set({ lastSent: Date.now() });
    return { ok: true };
  } finally { running = false; }
}

async function testConnection() {
  const cfg = await settings();
  if (!cfg.appKey) return { error: "Paste the key first." };
  try {
    const r = await fetch(cfg.appUrl + "/api/payments2/ecw/ingest", { method: "POST", headers: { "Content-Type": "application/json", "x-ecw-key": cfg.appKey }, body: "{}" });
    const body = await r.json().catch(() => ({}));
    if (r.status === 401) return { error: "Ritzoini rejected the key." };
    if (r.status === 503) return { error: body.error || "Ritzoini isn't set up for the extension yet." };
    if (r.status === 404) return { error: "Ritzoini doesn't have the extension endpoint yet (not deployed)." };
    return { ok: true };            // 500 "no csv in the request" = key accepted
  } catch (e) { return { error: `Couldn't reach Ritzoini (${e.message}).` }; }
}

// Lock groups (lock.js): automatic for every exact match (ids null), or the sessions ticked in the popup.
let locking = false;
async function runLock(ids, forced) {
  if (locking) return;
  locking = true;
  try { await lockSelected(ids === undefined ? null : ids, forced); } catch (e) { await chrome.storage.local.set({ lockJob: { text: "Lock run failed: " + e.message, err: true, at: Date.now() } }); }
  finally { locking = false; }
}

chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  if (msg && msg.type === "lock") { runLock(msg.ids || [], msg.forced || {}); reply(true); }
  if (msg && msg.type === "lockPreview") { previewReady().then(reply, (e) => reply({ error: e.message })); return true; }
  if (msg && msg.type === "report") { buildReport(msg.from, msg.to); reply(true); }
  if (msg && msg.type === "signinInfo") { signinInfo().then(reply); return true; }
  if (msg && msg.type === "signinSave") { saveLogin(msg.username, msg.password).then(reply, () => reply({ error: "Couldn't save the login." })); return true; }
  if (msg && msg.type === "signinNow") { cycle({ manual: true }); reply(true); }
  if (msg && msg.type === "test") { testConnection().then(reply); return true; }
});

// Every 15 min: make sure eCW is signed in (signin.js), then lock and send as usual.
// With auto sign-in on, only during office hours; "Try sign-in now" works any time.
async function cycle(opts) {
  const manual = !!(opts && opts.manual);
  if (!manual && !(await autoAllowed().catch(() => true))) return offHours().catch(() => {});
  let r = {};
  try {
    r = await checkLogin(opts);
    while (r.busy && opts && opts.manual) { await pause(1000); r = await checkLogin(opts); }      // the button waits its turn
  } catch (e) { /* the jobs below still run and report for themselves */ }
  if (r.busy) return;
  if (r.signedIn) { await chrome.storage.local.set({ lastSent: 0 }); await pause(5000); }   // just signed in: send now, not at the next hourly turn
  if (!r.signedIn && r.status !== "logged_in") return;          // signed out: asking eCW for data would only get refusals
  await Promise.all([runLock(),
    refresh().catch((e) => chrome.storage.local.set({ last: { error: "Couldn't read eCW: " + e.message, at: Date.now() } }))]);
}

function start() {
  chrome.alarms.create("refresh", { periodInMinutes: 15 });
  chrome.alarms.create("watch", { periodInMinutes: 1 });
  setTimeout(cycle, 10000);              // after the browser has restored its tabs, so no second eCW tab is opened
}
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "refresh") cycle();
  if (a.name === "watch") needsCheckNow().then((now) => now && cycle(), () => {});
});
chrome.tabs.onUpdated.addListener((id, info, tab) => {
  if (info.status === "complete" && /ecwcloud\.com\/mobiledoc\/jsp\/webemr/.test(tab.url || "") && !/\/webemr\/login\//.test(tab.url)) {
    setTimeout(() => checkLogin({ passive: true }).catch(() => {}), 5000);
    autoAllowed().then((ok) => { if (ok) { setTimeout(refresh, 8000); setTimeout(() => runLock(), 12000); } }, () => {});
  }
});
