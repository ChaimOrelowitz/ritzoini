// Payroll report: for every group session, when ALL its clients' notes were signed
// and ALL their claims were billed, and which payroll Tuesday / payday that lands on.
// syncInPage() is injected into the logged-in eCW tab (MAIN world) and is self-contained.
// `cache` maps client encounterId -> {claimId, billedAt, signedAt} so finished items are never re-fetched.

async function exportInPage(fromDate, toDate, cache) {
  const uid = window.trUserId;
  if (!uid || !window.csrfToken) return { error: "Not logged in to eCW in this tab." };
  const iso = (d) => d.toISOString().slice(0, 10);
  const to = toDate || iso(new Date());
  const q = "?TrUserId=" + uid + "&Device=webemr";
  const FORM = { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" };
  const ENV1 = '<S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/" xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/" S:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/" xmlns:xsd="http://www.w3.org/1999/XMLSchema" xmlns:xsi="http://www.w3.org/1999/XMLSchema-instance"><Body>';
  const f = (n, t, v) => `<${n} xsi:type="xsd:${t}">${v}</${n}>`;
  const tag = (s, k) => (s.match(new RegExp("<" + k + ">([^<]*)")) || [])[1] || "";
  // Paced fetch: a short pause before every request and up to 4 retries with
  // growing waits, so big pulls don't trip eCW into returning empty answers.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const PACE = 150;
  const get = async (url, opts) => {
    for (let a = 0; ; a++) {
      await sleep(PACE);
      try {
        const r = await fetch(url, opts);
        if (r.ok) return r;
        if (a >= 4) return r;
      } catch (e) { if (a >= 4) throw e; }
      await sleep(1500 * (a + 1));
    }
  };
  const pool = async (items, n, fn) => {
    let i = 0;
    await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const it = items[i++]; await fn(it); } }));
  };

  // 1) Group sessions from the schedule (max 7 days per call). eCW sometimes answers a schedule
  //    request with nothing (same reason days "don't load until clicked" in the UI), so every day
  //    is checked against eCW's own calendar counts and re-requested until they match.
  const sessions = [];
  const schedule = async (s, e, dayView, weekDay) => {
    const body = new URLSearchParams({ duration: 15, dayView, providers: uid, facilities: 0, startDate: s, endDate: e,
      weekDay, doNotGetRecFacility: 0, noWHoursForProv: 0, deptId: 0, loadClipboard: 0, loadTasks: 0, moduleName: "ResourceSchedule" });
    const r = await get("/mobiledoc/jsp/webemr/scheduling/getEncountersJson.jsp" + q, { method: "POST", credentials: "include", body: body.toString(),
      headers: { ...FORM, "Accept": "application/json, text/plain, */*", "X-CSRF-TOKEN": window.csrfToken, "isAjaxRequest": "true" } });
    try { return JSON.parse(await r.text()).encounters || []; } catch (e) { return null; }
  };
  const add = (list) => {
    for (const s of list) {
      const m = /Group Name\s*:\s*(.*?)\s*,\s*Total Patients\s*:\s*\((\d+)\)/.exec(s.patName || "");
      if (m && s.start.slice(0, 10) >= fromDate && s.start.slice(0, 10) <= to && !sessions.some((x) => x.groupEncId === s.encounterId))
        sessions.push({ groupEncId: s.encounterId, group: m[1], date: s.start.slice(0, 10), start: s.start.slice(11, 16), end: (s.end || "").slice(11, 16), groupLocked: s.encLock === "1", provider: (s.doctorName || "").trim() });
    }
  };
  // expected appointments per day, from the month calendar counts
  const expected = {};
  for (let d = new Date(fromDate.slice(0, 7) + "-01T00:00:00Z"); iso(d) <= to; d.setUTCMonth(d.getUTCMonth() + 1)) {
    const t = await (await get("/mobiledoc/jsp/catalog/xml/getMonthlyEncCount.jsp" + q, { method: "POST", credentials: "include", headers: FORM,
      body: new URLSearchParams({ DoctorId: uid, Year: d.getUTCFullYear(), Month: d.getUTCMonth() + 1 }).toString() })).text();
    for (const m of t.matchAll(/<date>([^<]*)<\/date><count>(\d+)/g)) expected[m[1]] = Number(m[2]);
  }
  const seenPerDay = {};
  const cur = new Date(fromDate + "T00:00:00Z"); cur.setUTCDate(cur.getUTCDate() - cur.getUTCDay());
  const end = new Date(to + "T00:00:00Z");
  while (cur <= end) {
    const we = new Date(cur); we.setUTCDate(we.getUTCDate() + 6);
    const list = await schedule(iso(cur), iso(we), 7, 1);
    if (list === null) return { error: "Schedule request failed (session may have expired)." };
    for (const s of list) { const d = s.start.slice(0, 10); seenPerDay[d] = (seenPerDay[d] || 0) + 1; }
    add(list);
    cur.setUTCDate(cur.getUTCDate() + 7);
  }
  const missingDays = [];
  for (const d of Object.keys(expected).filter((d) => d >= fromDate && d <= to)) {
    let tries = 0;
    while ((seenPerDay[d] || 0) < expected[d] && tries < 4) {
      tries++;
      await new Promise((r) => setTimeout(r, 800 * tries));
      const list = await schedule(d, d, 1, new Date(d + "T00:00:00Z").getUTCDay() + 1) || [];
      seenPerDay[d] = Math.max(seenPerDay[d] || 0, list.length);
      add(list);
    }
    if ((seenPerDay[d] || 0) < expected[d]) missingDays.push(d);
  }

  // 2) Client encounters (visit type Group), one query per visit status — eCW's "ALL" leaves out cancellations
  const STATUSES = ["ARR", "CHK", "PEN", "PEN_CHKIN", "PEN_PAY", "QR_ARR", "KioskCheck", "MobilCheck", "ANSPH", "CONFPHONE", "CONFSMS", "FAILEDMSG",
    "NB", "PAPERWORK", "PCP Issue", "RESULT/IS", "VOICEMSG", "CANC", "CANCPHONE", "CANCSAMEDA", "CANCSMS", "N/A", "N/S", "N/SF", "R/S", "R/SSAMEDAY", "RSPHONE"];
  const xmlEsc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const clients = [], seen = new Set();
  await pool(STATUSES, 2, async (st) => {
    const lk = ENV1 + '<m:NOOP xmlns:m="NOOP"><lookup>' + f("ProviderId", "string", uid) + f("FromDate", "string", fromDate) + f("ToDate", "string", to) +
      f("FromDOB", "string", "1902-01-01") + f("ToDOB", "string", iso(new Date())) + f("pos", "string", "") + f("SortBy", "string", "DOB") + f("counter", "int", 1) +
      f("MaxCount", "int", 50000) + f("ItemIdRx", "int", 0) + f("ItemIdICD", "int", 0) + f("ItemIdCPT", "int", 0) + f("showuniquepats", "int", 0) +
      f("VisitType", "string", "Group") + f("VisitStatus", "string", xmlEsc(st)) + f("FacilityId", "int", 0) + f("FacilityGrpId", "int", 0) + "</lookup></m:NOOP></Body></S:Envelope>";
    const xml = await (await get("/mobiledoc/jsp/catalog/xml/encLookup.jsp" + q, { method: "POST", credentials: "include", headers: FORM, body: "FormData=" + encodeURIComponent(lk) })).text();
    for (const p of xml.split("<patient>").slice(1)) {
      const id = tag(p, "id");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      clients.push({ encId: id, date: tag(p, "date"), time: tag(p, "startTime").slice(0, 5), locked: tag(p, "encLock") === "1", patientId: tag(p, "patientid"), visitStatus: st });
    }
  });

  // 3) Claims (Billing > Claims, "Encounters/Claims"): count call returns encounter ids, batch call (max 50) returns claims
  const cf = ENV1 + '<m:NOOP xmlns:m="NOOP"><m:NOOP xmlns:m="NOOP"><lookup xsi:type="xsd:string">' +
    f("EpisodesWithoutClaimsOption", "string", "false") + f("isMasterEpisodeSelected", "string", "false") + f("ProviderIdList", "string", uid) +
    f("ClaimFilters", "string", 15) + f("AssignedTo", "string", "") + f("AssignedToId", "int", 0) + f("ClaimType", "string", -1) +
    f("FromDate", "string", fromDate) + f("ToDate", "string", to) + f("DateOption", "int", 0) + f("pos", "string", "") + f("isNewBuild", "string", "yes") +
    f("PracticeId", "string", 0) + f("DepartmentId", "string", 0) + f("ClaimStatus", "string", "EncClaims") + f("RejStatus", "string", "") +
    f("StatusIndex", "int", 0) + f("PatientId", "int", 0) + f("InsGrp", "string", "") + f("InsuranceId", "int", 0) + f("ExcludeFromCollection", "string", 1) +
    f("SelfPay", "int", 0) + f("InsAddInsGroupId", "string", "") + f("counter", "int", 1) + f("MaxCount", "string", 50) + f("InvId", "string", "") +
    f("PrescriptionNumber", "string", "") + f("BalanceCondition", "string", "gt") + f("balance", "string", "0.0") + f("CondAndOr", "string", "") +
    f("Balance2", "string", "") + f("CondCompare2", "string", "") + f("PayorId", "string", "") + f("ZeroChargeClaims", "int", 1) + f("userid", "int", 0) +
    f("DoNotRunQuery", "int", 1) + f("CollCodes", "string", "") + f("ClmWoColl", "int", 0) + f("SessionId", "string", 0) + f("NoOfStmt", "string", "") +
    f("LastStmt", "string", "") + f("StmtCycle", "string", "") + f("AdditionalCond2", "int", 0) + f("InsId2", "string", 0) + f("ProviderType", "int", 0) +
    f("EmployerFilterSel", "int", 0) + f("VisitTypeCodesList", "string", "") + "</lookup></m:NOOP></m:NOOP></Body></S:Envelope>";
  const edi = "/mobiledoc/jsp/catalog/xml/edi/";
  const cnt = await (await get(edi + "getLookupCount.jsp" + q, { method: "POST", credentials: "include", headers: FORM,
    body: new URLSearchParams({ SortBy: "ServiceDate", FormData: cf, ClaimSortOrder: "ASC" }).toString() })).text();
  const encIds = tag(cnt, "EncIds").split("|").filter(Boolean);
  const claimOf = {};
  const chunks = []; for (let i = 0; i < encIds.length; i += 50) chunks.push(encIds.slice(i, i + 50));
  await pool(chunks, 2, async (ch) => {
    const res = await (await get(edi + "getLookupBatch.jsp" + q, { method: "POST", credentials: "include", headers: FORM,
      body: new URLSearchParams({ EncIds: ch.join(","), SortBy: "ServiceDate", FormData: cf, ClaimSortOrder: "ASC" }).toString() })).text();
    for (const c of res.split("<claim>").slice(1)) {
      const id = tag(c, "ClaimId"), enc = tag(c, "EncounterId"), voided = tag(c, "VoidFlag") === "1";
      if (!id || id === "0") continue;
      if (!claimOf[enc] || (claimOf[enc].voided && !voided)) claimOf[enc] = { id, voided };
    }
  });

  // 4) Timestamps (only for encounters not finished in cache)
  const toIso = (d, t) => { const m = /(\d\d)\/(\d\d)\/(\d{4})/.exec(d); return m ? `${m[3]}-${m[1]}-${m[2]} ${t}` : ""; };
  const updates = {};
  const work = clients.filter((c) => { const k = cache[c.encId] || {}; return !(k.signedAt && k.billedAt); });
  for (const c of clients) {           // finished ones: just keep the claim id current
    const id = (claimOf[c.encId] || {}).id, k = cache[c.encId];
    if (id && k && k.signedAt && k.billedAt && k.claimId !== id) updates[c.encId] = { ...k, claimId: id };
  }
  await pool(work, 2, async (c) => {
    const k = { ...(cache[c.encId] || {}) };
    if (!k.signedAt && c.locked) {
      const t = await (await get("/mobiledoc/jsp/catalog/xml/printChartOptions.jsp?encounterID=" + c.encId + "&redirect=1&isHtml=true&TrUserId=" + uid + "&Device=webemr", { credentials: "include" })).text();
      const m = /Electronically signed by[\s\S]{0,200}?on\s+(\d\d\/\d\d\/\d{4})\s+at\s+(\d{1,2}):(\d\d)\s*(AM|PM)/.exec(t.replace(/<[^>]+>/g, " "));
      if (m) { let h = Number(m[2]) % 12 + (m[4] === "PM" ? 12 : 0); k.signedAt = toIso(m[1], String(h).padStart(2, "0") + ":" + m[3]); }
      const cpt = /Procedure Codes[\s\S]{0,300}?\b(\d{5})\b/.exec(t.replace(/<[^>]+>/g, " "));
      if (cpt) k.cpt = cpt[1];
    }
    const claimId = (claimOf[c.encId] || {}).id;
    if (claimId) k.claimId = claimId;
    if (!k.billedAt && claimId) {
      const t = await (await get(edi + "getClaimStatusLogs.jsp?InvId=" + claimId + "&TrUserId=" + uid + "&Device=webemr", { credentials: "include" })).text();
      const stamps = [...t.matchAll(/<Date>([^<]*)<\/Date><dateTime>([^<]*)<\/dateTime>/g)].map((m) => toIso(m[1], m[2].slice(0, 5))).filter(Boolean).sort();
      if (stamps.length) { k.billedAt = stamps[0]; k.claimId = claimId; }
    }
    updates[c.encId] = k;
  });

  // 5) One row per client encounter, with its group session attached
  const all = { ...cache, ...updates };
  const yn = (b) => (b ? "yes" : "no");
  const rows = clients.map((c) => {
    const k = all[c.encId] || {}, s = sessions.find((x) => x.date === c.date && x.start === c.time) || {}, cl = claimOf[c.encId] || {};
    const signed = !!k.signedAt;
    return {
      encounter_id: c.encId, date: c.date, start_time: c.time, end_time: s.end || "", group_name: s.group || "", group_id: s.groupEncId || "",
      locked: yn(c.locked), locked_at: c.locked ? k.signedAt || "" : "", signed: yn(signed), signed_at: k.signedAt || "",
      billed: yn(!!k.billedAt && !cl.voided), billed_at: k.billedAt || "", patient_id: c.patientId,
      provider: s.provider || "", visit_type: "Group", cpt: k.cpt || "", visit_status: c.visitStatus, claim_number: cl.id || k.claimId || "", claim_voided: yn(!!cl.voided)
    };
  }).sort((a, b) => (a.date + a.start_time + a.patient_id).localeCompare(b.date + b.start_time + b.patient_id));
  return { rows, updates, missingDays };
}

async function runSync(fromDate, toDate) {
  const tab = await findEcwTab();
  if (!tab) return { error: "Open eClinicalWorks and log in first." };
  const { encCache = {} } = await chrome.storage.local.get("encCache");
  const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: exportInPage, args: [fromDate, toDate, encCache] });
  const r = res.result || { error: "Could not run in the eCW tab." };
  if (r.updates) await chrome.storage.local.set({ encCache: { ...encCache, ...r.updates } });
  return r;
}

const COLS = ["encounter_id", "date", "start_time", "end_time", "group_name", "group_id", "locked", "locked_at", "signed", "signed_at",
  "billed", "billed_at", "patient_id", "provider", "visit_type", "cpt", "visit_status", "claim_number", "claim_voided"];
function exportCsv(rows) {
  const esc = (v) => '"' + String(v ?? "").replace(/"/g, '""') + '"';
  return COLS.join(",") + "\r\n" + rows.map((r) => COLS.map((c) => esc(r[c])).join(",")).join("\r\n");
}
