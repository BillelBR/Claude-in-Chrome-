import { DEFAULT_PORT, DEFAULT_DENY } from "./defaults.js";

const $ = (id) => document.getElementById(id);
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };
const isWeb = (u) => /^https?:\/\//i.test(u || "");
const send = (msg) => chrome.runtime.sendMessage(msg);

let currentTab = null;

async function render() {
  const local = await chrome.storage.local.get({ enabled: false, port: DEFAULT_PORT, token: "", deny: DEFAULT_DENY });
  const sess = await chrome.storage.session.get({ shared: {}, status: {}, log: [] });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab;

  $("enabled").checked = local.enabled;
  if (document.activeElement !== $("port")) $("port").value = local.port;
  if (document.activeElement !== $("token")) $("token").value = local.token;
  if (document.activeElement !== $("deny")) $("deny").value = local.deny.join("\n");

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
  const denied = local.deny.some((p) => { p = p.trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; });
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
  const port = Number($("port").value);
  const token = $("token").value.trim();
  if (!Number.isInteger(port) || port < 1024 || port > 65535) { $("pairNote").textContent = "The port must be a number between 1024 and 65535."; return; }
  if (token.length < 16) { $("pairNote").textContent = "The token looks too short. Copy it again."; return; }
  await chrome.storage.local.set({ port, token });
  $("pairNote").textContent = "Saved.";
});
$("saveDeny").addEventListener("click", async () => {
  const deny = $("deny").value.split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  await chrome.storage.local.set({ deny });
  render();
});
$("resetDeny").addEventListener("click", async () => { await chrome.storage.local.set({ deny: DEFAULT_DENY }); render(); });

chrome.storage.onChanged.addListener(render);
render();
