const $ = (id) => document.getElementById(id);
const iso = (d) => d.toISOString().slice(0, 10);
const nice = (s) => new Date(s + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
function msg(t, err) { $("msg").textContent = t; $("msg").className = err ? "err" : ""; }

function setPreset(p) {
  document.querySelectorAll(".presets button").forEach((b) => b.classList.toggle("on", b.dataset.days === String(p)));
  $("custom").style.display = p === "custom" ? "block" : "none";
  if (p !== "custom") { $("to").value = iso(new Date()); $("from").value = iso(new Date(Date.now() - (Number(p) - 1) * 864e5)); }
  showRange();
  chrome.storage.local.set({ preset: p, fromDate: $("from").value });
}
function showRange() {
  const f = $("from").value, t = $("to").value;
  if (!f || !t) return ($("range").textContent = "");
  const months = (Number(t.slice(0, 4)) - Number(f.slice(0, 4))) * 12 + Number(t.slice(5, 7)) - Number(f.slice(5, 7)) + 1;
  $("range").textContent = `${nice(f)} – ${nice(t)}${months > 1 ? ` · ${months} monthly pulls` : ""}`;
}

(async () => {
  const s = await chrome.storage.local.get(["preset", "fromDate", "job", "last", "appKey", "appUrl", "sendToApp", "saveCsv", "autoSend", "lockJob"]);
  $("from").value = s.fromDate || iso(new Date(Date.now() - 29 * 864e5));
  $("to").value = iso(new Date());
  setPreset(s.preset || "30");
  $("appKey").value = s.appKey || "";
  $("appUrl").value = s.appUrl || "";
  $("sendToApp").checked = s.sendToApp !== false;
  $("autoSend").checked = s.autoSend !== false;
  $("saveCsv").checked = !!s.saveCsv;
  if (s.lockJob) lockMsg(`${new Date(s.lockJob.at).toLocaleTimeString()}: ${s.lockJob.text}`, s.lockJob.err);
  if (!s.appKey) $("settings").open = true;
  if (s.job && Date.now() - s.job.at < 30 * 60e3) msg(s.job.text, s.job.err);
  else if (s.last && s.last.error) msg(s.last.error, true);
  else if (s.last) {
    const sent = s.last.sent ? (s.last.sent.error ? ` Couldn't send to Ritzoini: ${s.last.sent.error}` : " Sent to Ritzoini.") : "";
    msg(`Last check ${new Date(s.last.at).toLocaleTimeString()}: ${s.last.notReady} recent encounter(s) not yet signed + billed.${sent}`, !!(s.last.sent && s.last.sent.error));
  }
})();

document.querySelectorAll(".presets button").forEach((b) => b.addEventListener("click", () => setPreset(b.dataset.days)));
["from", "to"].forEach((id) => $(id).addEventListener("change", () => { showRange(); chrome.storage.local.set({ fromDate: $("from").value }); }));
$("appKey").addEventListener("change", () => chrome.storage.local.set({ appKey: $("appKey").value.trim() }));
$("appUrl").addEventListener("change", () => chrome.storage.local.set({ appUrl: $("appUrl").value.trim() }));
["sendToApp", "saveCsv", "autoSend"].forEach((id) => $(id).addEventListener("change", () => chrome.storage.local.set({ [id]: $(id).checked })));

$("export").addEventListener("click", async () => {
  if (!$("from").value || $("from").value > $("to").value) return msg("Pick a valid date range.", true);
  await chrome.runtime.sendMessage({ type: "report", from: $("from").value, to: $("to").value });
  msg("Started — you can close this.");
});
$("test").addEventListener("click", async () => {
  await chrome.storage.local.set({ appKey: $("appKey").value.trim(), appUrl: $("appUrl").value.trim() });
  $("conn").textContent = "Checking…"; $("conn").className = "";
  const r = await chrome.runtime.sendMessage({ type: "test" });
  $("conn").textContent = r && r.ok ? "Connected ✓" : (r && r.error) || "Couldn't check.";
  $("conn").className = r && r.ok ? "" : "err";
});

// eCW sign-in. The saved password never comes back here, only whether there is one.
const STATUS = { logged_in: "Signed in to eCW", signed_out: "Signed out of eCW", signing_in: "Signing in…", no_tab: "No eCW tab open",
  otp_required: "Sign-in needed: eCW wants a one-time code. Sign in by hand in the eCW tab.",
  locked_out_paused: "Stopped trying, so the eCW account isn't locked. Check the login, then save it again or press Try sign-in now.",
  off_hours: "Outside office hours: not signing in, locking or sending" };
const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
function signinMsg(t, err) { $("signinMsg").textContent = t; $("signinMsg").className = err ? "err" : ""; }
async function showSignin(fill) {
  const s = await chrome.runtime.sendMessage({ type: "signinInfo" });
  if (!s) return;
  if (fill) {
    $("ecwUser").value = s.username; $("ecwPass").value = ""; $("autoSignIn").checked = s.auto;
    $("ecwPass").placeholder = s.hasPassword ? "••••• saved" : "";
  }
  const x = s.state, needed = ["otp_required", "locked_out_paused"].includes(x.status);
  if (needed) $("signin").open = true;
  const back = x.status === "off_hours" && s.hours && s.hours.next_start && `back ${when(s.hours.next_start)}`;
  signinMsg([STATUS[x.status] || "Not checked yet", back,
    x.lastAttempt ? `Last attempt ${when(x.lastAttempt)}${x.lastResult ? `: ${x.lastResult}` : ""}` : "No sign-in attempts yet",
    x.lastError && !String(x.lastResult).includes(x.lastError) && x.lastError,
    s.beat && s.beat.error && `Couldn't report to Ritzoini: ${s.beat.error}`].filter(Boolean).join(" · "), needed);
}
showSignin(true);
$("autoSignIn").addEventListener("change", () => chrome.storage.local.set({ autoSignIn: $("autoSignIn").checked }));
$("ecwSave").addEventListener("click", async () => {
  const r = await chrome.runtime.sendMessage({ type: "signinSave", username: $("ecwUser").value, password: $("ecwPass").value });
  if (!r || r.error) return signinMsg((r && r.error) || "Couldn't save the login.", true);
  await showSignin(true);
  signinMsg(r.hasPassword ? "Saved. Press Try sign-in now to test it." : "Login removed.");
});
$("signinNow").addEventListener("click", async () => { signinMsg("Checking eCW…"); await chrome.runtime.sendMessage({ type: "signinNow" }); });

function lockMsg(t, err) { $("lockMsg").textContent = t; $("lockMsg").className = err ? "err" : ""; }
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function pickedIds() { return [...document.querySelectorAll(".lpick:checked")].map((b) => b.value); }
function forcedPicks() {
  const f = {};
  for (const sel of document.querySelectorAll(".lforce")) if (sel.value && document.querySelector(`.lpick[value="${sel.dataset.id}"]`).checked) f[sel.dataset.id] = sel.value;
  return f;
}
function updateGo() {
  // A ✗ session can only be ticked once you've picked which eCW visit it is.
  for (const sel of document.querySelectorAll(".lforce")) {
    const box = document.querySelector(`.lpick[value="${sel.dataset.id}"]`);
    box.disabled = !sel.value; if (!sel.value) box.checked = false;
  }
  const n = pickedIds().length; $("lockGo").textContent = `Lock selected (${n})`; $("lockGo").disabled = !n;
}

// Show every Ready to Lock session and whether it matches exactly one eCW group visit. Locks nothing.
// ✓ ones are locked automatically. ✗ ones: pick the eCW visit yourself, tick, and lock.
$("lockShow").addEventListener("click", async () => {
  $("lockList").innerHTML = ""; $("lockGo").style.display = "none";
  lockMsg("Checking Ritzoini and eCW…");
  const r = await chrome.runtime.sendMessage({ type: "lockPreview" });
  if (!r || r.error) return lockMsg((r && r.error) || "Couldn't check.", true);
  if (!r.sessions.length) return lockMsg("Nothing is Ready to Lock in Ritzoini.");
  $("lockList").innerHTML = r.sessions.map((x) => {
    const head = `<b>${esc(x.date)} ${esc(x.time)}</b> ${esc(x.group)}<br>`;
    if (x.ok) return `<label class="lrow"><input type="checkbox" class="lpick" value="${esc(x.id)}">
      <span>${head}<span class="ok">✓ eCW #${esc(x.ecwGroupId)}${x.already ? " — already locked in eCW" : ""} · locks automatically</span></span></label>`;
    const opts = x.options || [];
    const pick = opts.length
      ? `<select class="lforce" data-id="${esc(x.id)}" style="max-width:100%;margin-top:3px"><option value="">Pick the eCW visit to lock…</option>` +
        opts.map((o) => `<option value="${esc(o.id)}">${esc(o.time)} ${esc(o.name)}${o.locked ? " (locked)" : ""} · #${esc(o.id)}</option>`).join("") + `</select>`
      : `<br><span class="why">eCW has no group visits that day — nothing to lock.</span>`;
    return `<label class="lrow"><input type="checkbox" class="lpick" value="${esc(x.id)}" disabled>
      <span>${head}<span class="why">✗ ${esc(x.error)}</span>${pick}</span></label>`;
  }).join("");
  document.querySelectorAll(".lpick").forEach((b) => b.addEventListener("change", updateGo));
  document.querySelectorAll(".lforce").forEach((s) => s.addEventListener("change", updateGo));
  $("lockGo").style.display = "block"; updateGo();
  const ok = r.sessions.filter((x) => x.ok).length;
  lockMsg(`${r.sessions.length} Ready to Lock · ${ok} lock automatically · ${r.sessions.length - ok} need you (pick the eCW visit, tick, Lock selected).`);
});

$("lockGo").addEventListener("click", async () => {
  const ids = pickedIds(), forced = forcedPicks();
  if (!ids.length) return;
  const manual = Object.keys(forced).length;
  if (!confirm(`Lock ${ids.length} group(s) in eCW and mark them Locked in Ritzoini?` + (manual ? `\n\n${manual} of them use the eCW visit YOU picked.` : ""))) return;
  $("lockGo").disabled = true;
  await chrome.runtime.sendMessage({ type: "lock", ids, forced });
  lockMsg("Locking… you can close this; the result shows here when you reopen.");
});
chrome.storage.onChanged.addListener((c) => {
  if (c.signin || c.lastBeat) showSignin();
  if (c.job) msg(c.job.newValue.text, c.job.newValue.err);
  if (c.lockJob) lockMsg(c.lockJob.newValue.text, c.lockJob.newValue.err);
});
