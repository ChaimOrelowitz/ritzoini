// Shared logic. pullInPage() is injected into the eCW tab (MAIN world) so it
// uses your logged-in session. It never sends data anywhere except back to the extension.

async function pullInPage(fromDate, toDate, visitType) {
  const uid = window.trUserId;
  if (!uid) return { error: "Not logged in to eCW in this tab." };
  const today = new Date().toISOString().slice(0, 10);
  const f = (n, t, v) => `<${n} xsi:type="xsd:${t}">${v}</${n}>`;
  const xml =
    '<S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/" xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/" S:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/" xmlns:xsd="http://www.w3.org/1999/XMLSchema" xmlns:xsi="http://www.w3.org/1999/XMLSchema-instance"><Body><m:NOOP xmlns:m="NOOP"><lookup>' +
    f("ProviderId", "string", uid) +
    f("FromDate", "string", fromDate) +
    f("ToDate", "string", toDate || today) +
    f("FromDOB", "string", "1902-01-01") +
    f("ToDOB", "string", today) +
    f("pos", "string", "") +
    f("SortBy", "string", "DOB") +
    f("counter", "int", 1) +
    f("MaxCount", "int", 50000) +
    f("ItemIdRx", "int", 0) + f("ItemIdICD", "int", 0) + f("ItemIdCPT", "int", 0) +
    f("showuniquepats", "int", 0) +
    f("VisitType", "string", visitType || "Group") +
    f("VisitStatus", "string", "ALL") +
    f("FacilityId", "int", 0) + f("FacilityGrpId", "int", 0) +
    "</lookup></m:NOOP></Body></S:Envelope>";
  try {
    const r = await fetch(
      "/mobiledoc/jsp/catalog/xml/encLookup.jsp?TrUserId=" + uid + "&Device=webemr",
      {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
        body: "FormData=" + encodeURIComponent(xml)
      }
    );
    const text = await r.text();
    const doc = new DOMParser().parseFromString(text, "text/xml");
    if (!/<status>success<\/status>/.test(text)) return { error: "eCW returned an error (session may have expired)." };
    const rows = [...doc.getElementsByTagName("patient")].map((p) => {
      const g = (n) => (p.getElementsByTagName(n)[0] || {}).textContent || "";
      return {
        encId: g("id"), date: g("date"), time: g("startTime").slice(0, 5),
        patientId: g("patientid"), name: g("name"), dob: g("dob"), sex: g("sex"),
        status: g("encLock") === "1" ? "Locked" : "Unlocked"
      };
    });
    rows.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time) || a.name.localeCompare(b.name));
    return { rows };
  } catch (e) {
    return { error: String(e) };
  }
}

// Pulls group sessions (name, date, time, lock) from the schedule, one week per call
// (eCW rejects ranges longer than 7 days). Self-contained so it can be injected.
async function pullGroupsInPage(fromDate, toDate) {
  const uid = window.trUserId, csrf = window.csrfToken;
  if (!uid || !csrf) return { error: "Not logged in to eCW in this tab." };
  const iso = (d) => d.toISOString().slice(0, 10);
  const end = new Date((toDate || iso(new Date())) + "T00:00:00Z");
  const cur = new Date(fromDate + "T00:00:00Z");
  cur.setUTCDate(cur.getUTCDate() - cur.getUTCDay()); // back to Sunday
  const sessions = new Map();
  while (cur <= end) {
    const wkEnd = new Date(cur); wkEnd.setUTCDate(wkEnd.getUTCDate() + 6);
    const body = new URLSearchParams({
      duration: 15, dayView: 7, providers: uid, facilities: 0,
      startDate: iso(cur), endDate: iso(wkEnd), weekDay: 1, doNotGetRecFacility: 0,
      noWHoursForProv: 0, deptId: 0, loadClipboard: 0, loadTasks: 0, moduleName: "ResourceSchedule"
    });
    const r = await fetch("/mobiledoc/jsp/webemr/scheduling/getEncountersJson.jsp?TrUserId=" + uid + "&Device=webemr", {
      method: "POST", credentials: "include", body: body.toString(),
      headers: {
        "Accept": "application/json, text/plain, */*",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-CSRF-TOKEN": window.csrfToken || csrf, "isAjaxRequest": "true"
      }
    });
    let list;
    try { list = JSON.parse(await r.text()).encounters || []; }
    catch (e) { return { error: "eCW returned an error for week of " + iso(cur) + " (session may have expired)." }; }
    for (const s of list) {
      const m = /Group Name\s*:\s*(.*?)\s*,\s*Total Patients\s*:\s*\((\d+)\)/.exec(s.patName || "");
      if (!m) continue;
      sessions.set(s.encounterId, {
        groupEncId: s.encounterId, group: m[1], date: s.start.slice(0, 10),
        start: s.start.slice(11, 16), end: (s.end || "").slice(11, 16),
        patients: Number(m[2]), status: s.encLock === "1" ? "Locked" : "Unlocked"
      });
    }
    cur.setUTCDate(cur.getUTCDate() + 7);
  }
  const out = [...sessions.values()].filter((s) => s.date >= fromDate && s.date <= iso(end));
  out.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
  return { sessions: out };
}

async function runGroupPull(fromDate, toDate) {
  const tab = await findEcwTab();
  if (!tab) return { error: "Open eClinicalWorks and log in first." };
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: tab.id }, world: "MAIN", func: pullGroupsInPage, args: [fromDate, toDate]
  });
  return res.result || { error: "Could not run in the eCW tab." };
}

function groupsToCsv(sessions) {
  const esc = (v) => '"' + String(v).replace(/"/g, '""') + '"';
  return "﻿" + ["Group Name,Date,Start,End,Patients,Status,Group Encounter ID"]
    .concat(sessions.map((s) => [s.group, s.date, s.start, s.end, s.patients, s.status, s.groupEncId].map(esc).join(",")))
    .join("\r\n");
}

// Tabs that stopped answering and couldn't be closed (signin.js): never used again.
const stuckTabs = new Set();
async function findEcwTab() {
  const tabs = await chrome.tabs.query({ url: "https://*.ecwcloud.com/mobiledoc/*" });
  return tabs.filter((t) => !stuckTabs.has(t.id))[0];
}

async function runPull(fromDate, toDate) {
  const tab = await findEcwTab();
  if (!tab) return { error: "Open eClinicalWorks and log in first." };
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: pullInPage,
    args: [fromDate, toDate, "Group"]
  });
  return res.result || { error: "Could not run in the eCW tab." };
}

function summarize(rows) {
  return {
    encounters: rows.length,
    sessions: new Set(rows.map((r) => r.date + " " + r.time)).size,
    clients: new Set(rows.map((r) => r.patientId)).size,
    unlocked: rows.filter((r) => r.status === "Unlocked").length
  };
}

function toCsv(rows) {
  const esc = (v) => '"' + String(v).replace(/"/g, '""') + '"';
  return "﻿" + ["Encounter ID,Date,Start Time,Patient ID,Patient Name,DOB,Sex,Status"]
    .concat(rows.map((r) => [r.encId, r.date, r.time, r.patientId, r.name, r.dob, r.sex, r.status].map(esc).join(",")))
    .join("\r\n");
}
