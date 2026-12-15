// Lock in eCW sessions Ritzoini has marked Ready to Lock, then mark them Locked in Ritzoini.
// Ritzoini alone decides what's ready. Runs automatically (on eCW login and every 15 min) for every
// Ready to Lock session that matches exactly; the popup can also lock picked sessions by hand. lockInPage() is injected into the logged-in eCW tab
// (MAIN world) and is self-contained. It only marks a session done once eCW's own
// schedule shows that group visit locked.

// mode "preview": match only, lock nothing. mode "lock": lock the ids in onlyIds.
// forced { sessionId: eCW group visit id }: your manual override for a ✗ session — lock that
// exact eCW visit instead of matching.
async function lockInPage(items, mode, onlyIds, forced) {
  forced = forced || {};
  const uid = window.trUserId;
  if (!uid || !window.csrfToken) return { error: "Not logged in to eCW in this tab." };
  const q = "?TrUserId=" + uid + "&Device=webemr";
  const ajax = () => ({ "Accept": "application/json, text/plain, */*", "X-CSRF-TOKEN": window.csrfToken, "isAjaxRequest": "true" });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Exact match only: same date, same group name (character for character), same start time.
  const trim = (s) => String(s || "").trim();

  // Group visits on one day from eCW's schedule. eCW sometimes answers with nothing, so retry.
  async function day(date) {
    for (let a = 0; a < 4; a++) {
      if (a) await sleep(1000 * a);
      const body = new URLSearchParams({ duration: 15, dayView: 1, providers: uid, facilities: 0, startDate: date, endDate: date,
        weekDay: new Date(date + "T00:00:00Z").getUTCDay() + 1, doNotGetRecFacility: 0, noWHoursForProv: 0, deptId: 0,
        loadClipboard: 0, loadTasks: 0, moduleName: "ResourceSchedule" });
      try {
        const r = await fetch("/mobiledoc/jsp/webemr/scheduling/getEncountersJson.jsp" + q, { method: "POST", credentials: "include",
          headers: { ...ajax(), "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" }, body: body.toString() });
        const list = (JSON.parse(await r.text()).encounters || []).map((s) => {
          const m = /Group Name\s*:\s*(.*?)\s*,\s*Total Patients/.exec(s.patName || "");
          return m && s.start.slice(0, 10) === date ? { id: String(s.encounterId), name: m[1], time: s.start.slice(11, 16), locked: s.encLock === "1" } : null;
        }).filter(Boolean);
        if (list.length) return list;
      } catch (e) { /* retry */ }
    }
    return null;
  }

  const results = [];
  const dates = [...new Set(items.map((i) => i.date))];
  for (const date of dates) {
    const visits = await day(date);
    const todays = items.filter((i) => i.date === date);
    for (const it of todays) {
      if (mode === "lock" && !(onlyIds || []).includes(it.id)) continue;
      if (!visits) { results.push({ id: it.id, error: "eCW didn't return the schedule for " + date }); continue; }
      // eCW's group visits that day — offered in the popup when a session doesn't match.
      const options = visits.map((v) => ({ id: v.id, name: trim(v.name), time: v.time, locked: v.locked }));
      let v;
      if (forced[it.id]) {
        v = visits.find((x) => x.id === String(forced[it.id]));
        if (!v) { results.push({ id: it.id, error: `eCW visit #${forced[it.id]} isn't on ${date}` }); continue; }
      } else {
      if (!it.time) { results.push({ id: it.id, error: "Ritzoini has no time for this session", options }); continue; }
      const exact = visits.filter((v) => trim(v.name) === trim(it.group) && v.time === it.time);
      if (exact.length !== 1) {
        // Say exactly what's off so it can be fixed at the source.
        const sameName = visits.filter((v) => trim(v.name) === trim(it.group)).map((v) => v.time);
        const sameTime = visits.filter((v) => v.time === it.time).map((v) => `"${trim(v.name)}"`);
        let why;
        if (exact.length > 1) why = `eCW has ${exact.length} "${trim(it.group)}" visits at ${it.time}`;
        else if (sameName.length) why = `Ritzoini says ${it.time}, eCW has this group at ${sameName.join(", ")}`;
        else if (sameTime.length) why = `no "${trim(it.group)}" in eCW that day; at ${it.time} eCW has ${sameTime.join(", ")}`;
        else why = `no "${trim(it.group)}" at ${it.time} in eCW that day`;
        results.push({ id: it.id, error: why, options });
        continue;
      }
      v = exact[0];
      const twins = todays.filter((o) => o.id !== it.id && trim(o.group) === trim(it.group) && o.time === it.time);
      if (twins.length) { results.push({ id: it.id, error: `Ritzoini has ${twins.length + 1} sessions for this group at ${it.time}`, options }); continue; }
      }
      if (mode === "preview") { results.push({ id: it.id, ok: true, ecwGroupId: v.id, already: v.locked }); continue; }
      const manual = !!forced[it.id];
      if (v.locked) { results.push({ id: it.id, ok: true, ecwGroupId: v.id, already: true, manual }); continue; }
      try {
        const r = await fetch("/mobiledoc/phm/groupDocumentation/lockGroupVisit", { method: "POST", credentials: "include",
          headers: { ...ajax(), "Content-Type": "application/json;charset=UTF-8" },
          body: JSON.stringify({ groupEncId: v.id, TrUserId: String(uid) }) });
        let out = {}; try { out = JSON.parse(await r.text()); } catch (e) { /* not json */ }
        if (!r.ok || out.success !== true) { results.push({ id: it.id, ecwGroupId: v.id, error: "eCW refused the lock" }); continue; }
      } catch (e) { results.push({ id: it.id, ecwGroupId: v.id, error: "Lock request failed: " + e }); continue; }
      // Confirm from eCW's schedule before telling Ritzoini.
      await sleep(800);
      const after = await day(date);
      const now = after && after.find((x) => x.id === v.id);
      if (now && now.locked) results.push({ id: it.id, ok: true, ecwGroupId: v.id, manual });
      else results.push({ id: it.id, ecwGroupId: v.id, error: "eCW doesn't show it locked yet" });
    }
  }
  return { results };
}

async function fetchReady(cfg) {
  const r = await fetch(cfg.appUrl + "/api/ecw-lock/ready", { headers: { "x-ecw-key": cfg.appKey } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `Ritzoini answered ${r.status}`);
  return body.sessions || [];
}

async function inEcw(items, mode, onlyIds, forced) {
  const tab = await findEcwTab();
  if (!tab) return { error: "Open eClinicalWorks and log in first." };
  const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: lockInPage, args: [items, mode, onlyIds || [], forced || {}] });
  return (res && res.result) || { error: "Could not run in the eCW tab." };
}

// Popup list: every Ready to Lock session with its eCW match (nothing is locked).
async function previewReady() {
  const cfg = await settings();
  if (!cfg.appKey) return { error: "Paste the Ritzoini key first (Ritzoini connection)." };
  let ready;
  try { ready = await fetchReady(cfg); } catch (e) { return { error: "Couldn't get the Ready to Lock list: " + e.message }; }
  if (!ready.length) return { sessions: [] };
  const out = await inEcw(ready, "preview");
  if (out.error) return { error: out.error };
  return { sessions: ready.map((s) => ({ ...s, ...(out.results.find((r) => r.id === s.id) || { error: "not checked" }) })) };
}

// Lock the given sessions; ids === null means every Ready to Lock session (the automatic run,
// exact matches only). forced = your manual picks for ✗ sessions { sessionId: eCW visit id }.
async function lockSelected(ids, forced) {
  forced = ids === null ? {} : (forced || {});
  const cfg = await settings();
  const status = (t, err) => chrome.storage.local.set({ lockJob: { text: t, err: !!err, at: Date.now() } });
  if (!cfg.appKey) { await status("Paste the Ritzoini key first.", true); return; }
  let ready;
  try { ready = await fetchReady(cfg); } catch (e) { await status("Couldn't get the Ready to Lock list: " + e.message, true); return; }
  const auto = ids === null;
  const picked = auto ? ready : ready.filter((s) => ids.includes(s.id));
  if (!picked.length) { await status(auto ? "Nothing is Ready to Lock in Ritzoini." : "None of the ticked sessions are still Ready to Lock in Ritzoini.", !auto); return; }

  await status(`Locking ${picked.length} group(s) in eCW…`);
  const out = await inEcw(ready, "lock", picked.map((s) => s.id), forced);
  if (out.error) { await status(out.error, true); return; }

  const lines = [];
  let done = 0;
  for (const r of out.results) {
    const s = ready.find((x) => x.id === r.id) || {};
    const label = `${s.date} ${s.time} ${s.group}`;
    if (!r.ok) { lines.push(`✗ ${label}: ${r.error}`); continue; }
    try {
      const resp = await fetch(cfg.appUrl + "/api/ecw-lock/" + encodeURIComponent(r.id) + "/locked", {
        method: "POST", headers: { "Content-Type": "application/json", "x-ecw-key": cfg.appKey },
        body: JSON.stringify({ ecw_group_id: r.ecwGroupId }) });
      const body = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(body.error || `Ritzoini answered ${resp.status}`);
      done++;
      if (body.zoho_lock_warning) lines.push(`⚠ ${label}: locked in eCW (#${r.ecwGroupId}) and Ritzoini — Ritzoini says: ${body.zoho_lock_warning}`);
      else lines.push(`✓ ${label}: locked in eCW${r.already ? " (was already)" : ""} (eCW #${r.ecwGroupId}${r.manual ? ", your pick" : ""}) and in Ritzoini`);
    } catch (e) { lines.push(`⚠ ${label}: locked in eCW (#${r.ecwGroupId}), but Ritzoini wasn't updated: ${e.message}`); }
  }
  await status(`${auto ? "Automatic run: l" : "L"}ocked ${done} of ${picked.length}.\n` + lines.join("\n"), done < picked.length);
}
