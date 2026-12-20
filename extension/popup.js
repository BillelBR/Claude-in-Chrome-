import { DEFAULT_PORT, PRESETS, effectiveDeny, hostMatches } from "./defaults.js";

const $ = (id) => document.getElementById(id);
const POWERS = [
  { id: "newTabs", label: "New tabs", help: "Open tabs, and follow links that open a new tab. Tabs it opens are shared automatically." },
  { id: "downloads", label: "Downloads", help: "Download files and see them. Each download asks you. With this off, a download that Claude’s click starts is cancelled." },
  { id: "uploads", label: "Uploads", help: "Attach a file from your computer to a page. You approve every file." },
  { id: "realInput", label: "Real mouse and keyboard", help: "Clicks and keys the page cannot tell from yours. Chrome shows a “debugging” bar while it is used." },
  { id: "devtools", label: "Console and network", help: "Read the page’s console messages and the list of requests it makes (addresses only, no content, no cookies). Chrome shows a “debugging” bar." },
];
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };
const isWeb = (u) => /^https?:\/\//i.test(u || "");
const send = (msg) => chrome.runtime.sendMessage(msg);

let currentTab = null;

async function render() {
  const local = await chrome.storage.local.get({ enabled: false, port: DEFAULT_PORT, token: "", denyOff: [], denyCustom: [], powers: {}, confirmMode: "risky" });
  const deny = effectiveDeny(local.denyOff, local.denyCustom);
  const sess = await chrome.storage.session.get({ shared: {}, status: {}, log: [] });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab;

  $("enabled").checked = local.enabled;
  if (document.activeElement !== $("port")) $("port").value = local.port;
  if (document.activeElement !== $("token")) $("token").value = local.token;
  const cl = $("customList");
  cl.textContent = "";
  for (const site of local.denyCustom) {
    const li = document.createElement("li");
    const sp = document.createElement("span"); sp.textContent = site;
    const rm = document.createElement("button"); rm.textContent = "Remove"; rm.setAttribute("aria-label", `Remove ${site}`);
    rm.addEventListener("click", async () => {
      const cur = (await chrome.storage.local.get({ denyCustom: [] })).denyCustom.filter((x) => x !== site);
      await chrome.storage.local.set({ denyCustom: cur });
    });
    li.append(sp, rm);
    cl.append(li);
  }
  if (!local.denyCustom.length) { const li = document.createElement("li"); li.className = "empty"; li.textContent = "None yet."; cl.append(li); }
  const curHost = hostOf(tab && tab.url);
  $("blockThis").hidden = !curHost || !isWeb(tab.url);
  $("blockThis").textContent = `Block ${curHost}`;
  $("blockThis").disabled = hostMatches(curHost, deny);
  const pw = $("powers");
  pw.textContent = "";
  for (const p of POWERS) {
    const li = document.createElement("li");
    const lab = document.createElement("label");
    lab.className = "row";
    const sp = document.createElement("span");
    const b = document.createElement("b"); b.textContent = p.label;
    const sm = document.createElement("small"); sm.textContent = p.help;
    sp.append(b, sm);
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.setAttribute("role", "switch"); cb.dataset.id = p.id;
    cb.checked = !!local.powers[p.id];
    cb.setAttribute("aria-label", p.label);
    cb.addEventListener("change", async () => {
      const cur = (await chrome.storage.local.get({ powers: {} })).powers;
      cur[p.id] = cb.checked;
      await chrome.storage.local.set({ powers: cur });
    });
    lab.append(sp, cb);
    li.append(lab);
    pw.append(li);
  }
  if (document.activeElement !== $("confirmMode")) $("confirmMode").value = local.confirmMode;
  const ul0 = $("presets");
  ul0.textContent = "";
  for (const p of PRESETS) {
    const li = document.createElement("li");
    const lab = document.createElement("label");
    lab.className = "row";
    const sp = document.createElement("span");
    const b = document.createElement("b"); b.textContent = p.label;
    const sm = document.createElement("small"); sm.textContent = p.patterns.join(", ");
    sp.append(b, sm);
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.setAttribute("role", "switch"); cb.dataset.id = p.id;
    cb.checked = !local.denyOff.includes(p.id);
    cb.setAttribute("aria-label", `Block ${p.label}`);
    cb.addEventListener("change", async () => {
      const cur = (await chrome.storage.local.get({ denyOff: [] })).denyOff.filter((x) => x !== p.id);
      if (!cb.checked) cur.push(p.id);
      await chrome.storage.local.set({ denyOff: cur });
    });
    lab.append(sp, cb);
    li.append(lab);
    ul0.append(li);
  }

  // status line
  const st = sess.status || {};
  const dot = $("dot");
  dot.className = "dot";
  let text;
  if (!local.enabled) text = "Off. Claude cannot see or use your browser.";
  else if (!local.token) { text = "Needs pairing. Open “Pair with the server” below."; dot.classList.add("wait"); $("pairBox").open = true; }
  else if (st.connected) { text = "Connected to the Claude server."; dot.classList.add("on"); }
  else { text = st.error || "Waiting for the server. It starts when Claude Code or Claude Desktop does."; dot.classList.add("wait"); }
  $("status").textContent = text;

  // share button
  const shared = sess.shared || {};
  const btn = $("share");
  const host = hostOf(tab && tab.url);
  const denied = hostMatches(host, deny);
  const isShared = tab && shared[tab.id];
  btn.className = "primary" + (isShared ? " stop" : "");
  btn.textContent = isShared ? "Stop sharing this tab" : "Share this tab";
  btn.disabled = !tab || (!isShared && (!isWeb(tab.url) || denied));
  $("shareNote").textContent = isShared ? `Claude can read and use this tab (${host}).`
    : !tab || !isWeb(tab.url) ? "This kind of page cannot be shared."
    : denied ? `${host} is on your blocked list.`
    : "Claude only sees tabs you share. Sharing stops when you close the tab.";

  // shared list
  const ul = $("shared");
  ul.textContent = "";
  const ids = Object.keys(shared);
  for (const id of ids) {
    const t = await chrome.tabs.get(Number(id)).catch(() => null);
    if (!t) continue;
    const li = document.createElement("li");
    const sp = document.createElement("span");
    sp.textContent = `${hostOf(t.url)}  ·  ${t.title || ""}`;
    sp.title = t.url;
    const b = document.createElement("button");
    b.textContent = "Stop";
    b.addEventListener("click", async () => { await send({ cmd: "unshare", tabId: t.id }); render(); });
    li.append(sp, b);
    ul.append(li);
  }
  $("stopAll").hidden = ids.length < 2;

  // log
  const ol = $("log");
  ol.textContent = "";
  for (const e of sess.log || []) {
    const li = document.createElement("li");
    li.textContent = `${new Date(e.t).toLocaleTimeString()}  ${e.method}${e.host ? "  " + e.host : ""}`;
    ol.append(li);
  }
  if (!(sess.log || []).length) { const li = document.createElement("li"); li.textContent = "Nothing yet."; ol.append(li); }
}

$("enabled").addEventListener("change", async (e) => { await chrome.storage.local.set({ enabled: e.target.checked }); });
$("share").addEventListener("click", async () => {
  if (!currentTab) return;
  const sess = await chrome.storage.session.get({ shared: {} });
  const r = sess.shared[currentTab.id] ? await send({ cmd: "unshare", tabId: currentTab.id }) : await send({ cmd: "share", tabId: currentTab.id });
  if (r && r.ok === false) $("shareNote").textContent = r.error || "Could not change sharing.";
  else render();
});
$("stopAll").addEventListener("click", async () => { await send({ cmd: "unshareAll" }); render(); });
$("savePair").addEventListener("click", async () => {
  let port, token;
  const ps = $("pairString").value.trim();
  if (ps) {
    const m = ps.match(/^bb1:(\d{4,5}):([A-Za-z0-9_-]{24,})$/);
    if (!m) { $("pairNote").textContent = "That is not a pairing string. It looks like bb1:17615:… Run the server with: token --copy"; return; }
    port = Number(m[1]); token = m[2];
  } else { port = Number($("port").value); token = $("token").value.trim(); }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) { $("pairNote").textContent = "The port must be a number between 1024 and 65535."; return; }
  if (token.length < 24) { $("pairNote").textContent = "The token looks too short. Copy it again, or use the pairing string."; return; }
  await chrome.storage.local.set({ port, token });
  $("pairString").value = "";
  $("pairNote").textContent = "Saved. Connecting…";
});
// "https://www.Example.com/path" -> "www.example.com"; keeps a leading "*."
function cleanSite(raw) {
  let s = String(raw).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[\/?#].*$/, "").replace(/:\d+$/, "");
  return /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(s) ? s : "";
}
async function addSite(raw) {
  const site = cleanSite(raw);
  if (!site) { $("denyNote").textContent = "That does not look like a site. Example: example.com or *.example.com"; return false; }
  const cur = (await chrome.storage.local.get({ denyCustom: [] })).denyCustom;
  if (!cur.includes(site)) await chrome.storage.local.set({ denyCustom: [...cur, site] });
  $("denyNote").textContent = `${site} is blocked. If a tab on it was shared, sharing stops at the next command.`;
  return true;
}
$("addSite").addEventListener("click", async () => { if (await addSite($("newSite").value)) $("newSite").value = ""; });
$("newSite").addEventListener("keydown", async (e) => { if (e.key === "Enter") { if (await addSite($("newSite").value)) $("newSite").value = ""; } });
$("blockThis").addEventListener("click", async () => {
  const host = hostOf(currentTab && currentTab.url);
  if (host && await addSite(host)) await send({ cmd: "unshare", tabId: currentTab.id });
});
$("confirmMode").addEventListener("change", async (e) => { await chrome.storage.local.set({ confirmMode: e.target.value }); });
$("allOn").addEventListener("click", async () => { await chrome.storage.local.set({ denyOff: [] }); });
$("allOff").addEventListener("click", async () => { await chrome.storage.local.set({ denyOff: PRESETS.map((p) => p.id) }); });

chrome.storage.onChanged.addListener(render);
render();
