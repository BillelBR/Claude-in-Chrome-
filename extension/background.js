// Browser Bridge for Claude: service worker.
//
// It connects to a server on 127.0.0.1 (started by Claude Code / Claude Desktop) and runs commands
// ONLY on tabs the user has shared by hand, and never on sites in the blocked list.
// No data is sent anywhere except to that local server. See SECURITY.md.

const VERSION = chrome.runtime.getManifest().version;
import { DEFAULT_PORT, effectiveDeny, hostMatches } from "./defaults.js";

// ---------- storage helpers ----------
// "deny" is computed: the presets that are switched on + the user's own sites.
const getLocal = async () => {
  const s = await chrome.storage.local.get({ enabled: false, port: DEFAULT_PORT, token: "", denyOff: [], denyCustom: [], powers: {}, confirmMode: "risky" });
  s.deny = effectiveDeny(s.denyOff, s.denyCustom);
  s.powers = { newTabs: false, downloads: false, uploads: false, realInput: false, devtools: false, ...s.powers };
  return s;
};
const getSession = async (key, fallback) => {
  const v = await chrome.storage.session.get({ [key]: fallback });
  return v[key];
};
const setSession = (key, value) => chrome.storage.session.set({ [key]: value });

const getShared = () => getSession("shared", {});
async function setShared(map) {
  const before = await getShared();
  await setSession("shared", map);
  for (const id of Object.keys(before)) if (!map[id]) { try { dbgRelease(Number(id)); } catch { /* not set up yet */ } }
  await refreshBadges();
}

async function addLog(method, host) {
  const log = await getSession("log", []);
  log.unshift({ t: Date.now(), method, host: host || "" });
  await setSession("log", log.slice(0, 40));
}

// ---------- rules ----------
const isWeb = (url) => /^https?:\/\//i.test(url || "");
const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } };
const isDenied = hostMatches;

async function guard(tabId) {
  if (!Number.isInteger(tabId)) throw new Error("tabId is required.");
  const shared = await getShared();
  if (!shared[tabId]) throw new Error(`Tab ${tabId} is not shared with Claude. Ask the user to open the Browser Bridge popup on that tab and press "Share this tab".`);
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { tab = null; }
  if (!tab) { delete shared[tabId]; await setShared(shared); throw new Error(`Tab ${tabId} was closed.`); }
  const url = tab.url || tab.pendingUrl || "";
  if (!isWeb(url)) throw new Error("This tab is not a normal web page (http or https), so Claude cannot use it.");
  const { deny } = await getLocal();
  if (isDenied(hostOf(url), deny)) {
    delete shared[tabId]; await setShared(shared);
    throw new Error(`${hostOf(url)} is on the user's blocked list. Sharing of this tab was stopped.`);
  }
  return tab;
}

// ---------- badge ----------
async function refreshBadges() {
  const shared = await getShared();
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    const on = !!shared[t.id];
    chrome.action.setBadgeText({ tabId: t.id, text: on ? "ON" : "" }).catch(() => {});
    if (on) chrome.action.setBadgeBackgroundColor({ tabId: t.id, color: "#1a7f37" }).catch(() => {});
  }
}

// ---------- link to the local server ----------
let ws = null;
let ready = false;
let pingTimer = null;

async function setStatus(extra = {}) {
  await setSession("status", { connected: ready, at: Date.now(), ...extra });
}

async function connect() {
  const s = await getLocal();
  if (!s.enabled || !s.token) { disconnect("off"); return; }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${s.port}`);
  } catch (e) {
    await setStatus({ error: "Could not open the connection." });
    return;
  }
  const mine = ws;
  mine.onopen = () => mine.send(JSON.stringify({ type: "hello", token: s.token, version: VERSION }));
  mine.onmessage = (ev) => onMessage(mine, ev);
  mine.onerror = () => {};
  mine.onclose = (ev) => {
    if (ws === mine) { ws = null; ready = false; clearInterval(pingTimer); }
    const bad = ev.code === 4003 ? "The server refused the token. Copy it again." : "";
    setStatus(bad ? { error: bad } : {});
  };
}

function disconnect(reason) {
  clearInterval(pingTimer);
  if (ws) { try { ws.close(1000, "bye"); } catch { /* ignore */ } }
  ws = null; ready = false;
  setStatus(reason ? { reason } : {});
}

async function onMessage(sock, ev) {
  let m;
  try { m = JSON.parse(ev.data); } catch { return; }
  if (m.type === "ready") {
    ready = true;
    clearInterval(pingTimer);
    pingTimer = setInterval(() => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: "ping" })); }, 20000); // keeps the worker alive
    await setStatus({});
    return;
  }
  if (m.type === "pong" || m.id == null) return;
  try {
    const result = await dispatch(m.method, m.params || {});
    sock.send(JSON.stringify({ id: m.id, result }));
  } catch (e) {
    sock.send(JSON.stringify({ id: m.id, error: (e && e.message) || String(e) }));
  }
}

// ---------- commands ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitLoaded(tabId, ms = 30000) {
  const start = Date.now();
  await sleep(250);
  while (Date.now() - start < ms) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) throw new Error("The tab was closed.");
    if (t.status === "complete") return t;
    await sleep(150);
  }
  return chrome.tabs.get(tabId);
}

// Run a function inside ONE frame of a tab. The blocked list is always passed as the first argument,
// so every in-page function can refuse to act if its own frame is (or became) a blocked site.
async function inPage(tabId, func, args = [], frameId = 0) {
  const { deny } = await getLocal();
  let res;
  try {
    [res] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func, args: [deny, ...args] });
  } catch (e) {
    if (frameId !== 0) throw new Error("That frame is gone or cannot be reached. Take a new snapshot.");
    throw e;
  }
  const r = res && res.result;
  if (r && r.error) throw new Error(r.error);
  return r;
}

// After an action, report where the tab is if it moved, and re-check the blocked list.
// Also says if the action opened a tab or started a download.
async function settle(tabId, base, since = Date.now()) {
  await sleep(450);
  let t = await chrome.tabs.get(tabId).catch(() => null);
  if (!t) return base;
  if (t.status === "loading") t = await waitLoaded(tabId, 10000);
  const { deny } = await getLocal();
  if (isDenied(hostOf(t.url), deny)) {
    const shared = await getShared(); delete shared[tabId]; await setShared(shared);
    return `${base}\nThe page moved to ${hostOf(t.url)}, which is on the blocked list, so sharing of this tab was stopped.`;
  }
  const notes = [];
  for (const c of recentChildren.filter((x) => x.t >= since)) notes.push(`A new tab was opened and is shared: #${c.id} (see browser_tabs).`);
  for (const d of trackedDl.filter((x) => x.t >= since)) {
    const i = await dlInfo(d);
    notes.push(i.blocked ? `A download from ${i.host} was blocked, because the Downloads power is off.` : `A download started: ${i.name || "(name not known yet)"}. Follow it with browser_downloads.`);
  }
  return notes.length ? `${base}\n${notes.join("\n")}` : base;
}

// ---------- refs: global eN numbers over all frames of the page ----------
async function resolveRef(tabId, ref) {
  const refs = await getSession("refs", {});
  const hit = refs[tabId] && refs[tabId].map[ref];
  if (!hit) throw new Error(`Element ${ref} is not in the latest snapshot. Take a new snapshot first.`);
  return hit; // { f: frameId, l: ref inside that frame }
}
async function setLastFrame(tabId, f) {
  const refs = await getSession("refs", {});
  if (refs[tabId]) { refs[tabId].last = f; await setSession("refs", refs); }
}
async function lastFrame(tabId) {
  const refs = await getSession("refs", {});
  return (refs[tabId] && refs[tabId].last) || 0;
}

const MAX_FRAMES = 8;
async function takeSnapshot(tab, opts = {}) {
  const { deny } = await getLocal();
  const results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: snapshotFn, args: [deny, opts] });
  const main = results.find((r) => r.frameId === 0);
  if (!main || !main.result || main.result.error) throw new Error((main && main.result && main.result.error) || "The page could not be read.");
  const map = {};
  const elements = [];
  const frames = [];
  let n = 0, more = main.result.moreElements, skipped = 0;
  const take = (frameId, v, index) => {
    for (const el of v.elements) { const g = "e" + (++n); map[g] = { f: frameId, l: el.ref }; elements.push({ ...el, ref: g, frame: index }); }
  };
  take(0, main.result, 0);
  for (const r of results) {
    if (r.frameId === 0 || !r.result) continue;
    const v = r.result;
    if (v.skipped || !isWeb(v.url) || frames.length >= MAX_FRAMES) { skipped++; continue; }
    const index = frames.length + 1;
    more += v.moreElements;
    frames.push({ index, url: v.url, title: v.title, text: v.text, textTruncated: v.textTruncated, elements: v.elements.length });
    take(r.frameId, v, index);
  }
  const refs = await getSession("refs", {});
  refs[tab.id] = { map, last: 0 };
  await setSession("refs", refs);
  const m = main.result;
  return {
    url: m.url, title: m.title, scrollY: m.scrollY, scrollHeight: m.scrollHeight, viewport: m.viewport,
    elements, moreElements: more, text: m.text, textTruncated: m.textTruncated, frames, skippedFrames: skipped,
  };
}

// ---------- pictures ----------
let lastShot = 0;
async function capture(tab) {
  const wait = 600 - (Date.now() - lastShot); // Chrome allows about 2 captures a second
  if (wait > 0) await sleep(wait);
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  lastShot = Date.now();
  return createImageBitmap(await (await fetch(dataUrl)).blob());
}
async function encodeImage(canvas, png, quality = 0.86) {
  const blob = await canvas.convertToBlob(png ? { type: "image/png" } : { type: "image/jpeg", quality });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { data: btoa(s), mime: png ? "image/png" : "image/jpeg" };
}
// Cut a region out of a bitmap or canvas, shrink it to at most maxW wide (or enlarge it by `zoom`), return a picture.
async function jpegOf(src, sx, sy, sw, sh, maxW = 1600, zoom = 0, png = false) {
  const k = zoom ? Math.min(zoom, 2400 / Math.max(sw, sh)) : Math.min(1, maxW / sw);
  const w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, w, h);
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
  g.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
  return { ...(await encodeImage(c, png)), width: w, height: h };
}
async function toFront(tab) { await chrome.tabs.update(tab.id, { active: true }); await sleep(150); }

async function shotVisible(tab, maxW) {
  await toFront(tab);
  const bmp = await capture(tab);
  return jpegOf(bmp, 0, 0, bmp.width, bmp.height, maxW);
}

// a part of the page at the screen's own resolution (optionally enlarged) so small text and details can be read
async function shotRegion(tab, rg, zoom) {
  const x = Number(rg.x), y = Number(rg.y), w = Number(rg.w), h = Number(rg.h);
  if (![x, y, w, h].every(Number.isFinite) || w < 2 || h < 2) throw new Error("region needs x, y, w and h (page coordinates, w and h at least 2).");
  await toFront(tab);
  const win = await inPage(tab.id, pageInfoFn);
  if (w > win.iw + 1 || h > win.ih + 1) throw new Error(`The region (${Math.round(w)}×${Math.round(h)}) is bigger than the visible window (${win.iw}×${win.ih}). Use a smaller region, or fullPage for the whole page.`);
  const v = await inPage(tab.id, pointFn, [x + w / 2, y + h / 2]);
  const sx = x + w / 2 - v.x, sy = y + h / 2 - v.y; // scroll position after centring
  await sleep(150);
  const bmp = await capture(tab);
  const k = bmp.width / v.iw;
  const x0 = Math.max(0, Math.round((x - sx) * k)), y0 = Math.max(0, Math.round((y - sy) * k));
  const x1 = Math.min(bmp.width, Math.round((x - sx + w) * k)), y1 = Math.min(bmp.height, Math.round((y - sy + h) * k));
  if (x1 - x0 < 2 || y1 - y0 < 2) throw new Error("The region is outside the visible part of the page.");
  const z = zoom ? Math.max(1, Math.min(4, Number(zoom))) * 1 : 0;
  const out = await jpegOf(bmp, x0, y0, x1 - x0, y1 - y0, 2000, z || (x1 - x0 < 1000 ? 1 : 0), (x1 - x0) * (y1 - y0) < 1500000);
  out.nativePixels = [x1 - x0, y1 - y0];
  return out;
}

// exact colours of pixels (what is painted, so it also works on canvas, images and video)
async function shotColors(tab, p) {
  const pts = (Array.isArray(p.points) ? p.points : []).slice(0, 40);
  const rg = p.region;
  if (!pts.length && !rg) throw new Error("Give points (a list of {x,y}) or a region {x,y,w,h}, in page coordinates.");
  await toFront(tab);
  const c0 = rg ? { x: Number(rg.x) + Number(rg.w) / 2, y: Number(rg.y) + Number(rg.h) / 2 } : { x: Number(pts[0].x), y: Number(pts[0].y) };
  const v = await inPage(tab.id, pointFn, [c0.x, c0.y]);
  const sx = c0.x - v.x, sy = c0.y - v.y;
  await sleep(150);
  const bmp = await capture(tab);
  const k = bmp.width / v.iw;
  const cv = new OffscreenCanvas(bmp.width, bmp.height);
  const g = cv.getContext("2d", { willReadFrequently: true });
  g.drawImage(bmp, 0, 0);
  const hex = (r, gg, b) => "#" + [r, gg, b].map((n) => Math.round(n).toString(16).padStart(2, "0")).join("");
  const out = { points: [], palette: null };
  for (const pt of pts) {
    const px = Math.round((Number(pt.x) - sx) * k), py = Math.round((Number(pt.y) - sy) * k);
    if (px < 0 || py < 0 || px >= bmp.width || py >= bmp.height) { out.points.push({ x: pt.x, y: pt.y, error: "not in the visible part (scroll there first)" }); continue; }
    const d = g.getImageData(px, py, 1, 1).data;
    out.points.push({ x: pt.x, y: pt.y, color: hex(d[0], d[1], d[2]) });
  }
  if (rg) {
    const x0 = Math.max(0, Math.round((Number(rg.x) - sx) * k)), y0 = Math.max(0, Math.round((Number(rg.y) - sy) * k));
    const x1 = Math.min(bmp.width, Math.round((Number(rg.x) + Number(rg.w) - sx) * k)), y1 = Math.min(bmp.height, Math.round((Number(rg.y) + Number(rg.h) - sy) * k));
    if (x1 - x0 < 1 || y1 - y0 < 1) throw new Error("The region is outside the visible part of the page. Scroll there first, or use a smaller region.");
    const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 60000)));
    const img = g.getImageData(x0, y0, x1 - x0, y1 - y0);
    const buckets = new Map();
    let n = 0;
    for (let yy = 0; yy < img.height; yy += step) for (let xx = 0; xx < img.width; xx += step) {
      const i = (yy * img.width + xx) * 4;
      const key = (img.data[i] >> 3) * 1024 + (img.data[i + 1] >> 3) * 32 + (img.data[i + 2] >> 3);
      const b = buckets.get(key) || { r: 0, g: 0, b: 0, n: 0 };
      b.r += img.data[i]; b.g += img.data[i + 1]; b.b += img.data[i + 2]; b.n++;
      buckets.set(key, b); n++;
    }
    out.palette = [...buckets.values()].sort((a, b) => b.n - a.n).slice(0, 8).map((b) => ({ color: hex(b.r / b.n, b.g / b.n, b.b / b.n), share: Math.round((b.n / n) * 1000) / 10 }));
    out.region = { pixels: [x1 - x0, y1 - y0], sampled: n };
  }
  return out;
}

async function shotFull(tab, maxW = 1400) {
  await toFront(tab);
  const info = await inPage(tab.id, pageInfoFn);
  const step = info.ih;
  const total = Math.max(1, Math.min(Math.ceil(info.sh / step), 8));
  const maxScroll = Math.max(0, info.sh - info.ih);
  const tiles = [];
  try {
    for (let i = 0; i < total; i++) {
      const got = await inPage(tab.id, scrollToFn, [Math.min(i * step, maxScroll)]);
      if (i === 1) await inPage(tab.id, hideFixedFn, [true]); // a fixed header would repeat on every tile
      await sleep(i === 0 ? 100 : 250);
      tiles.push({ y: got.y, bmp: await capture(tab) });
    }
  } finally {
    await inPage(tab.id, hideFixedFn, [false]).catch(() => {});
    await inPage(tab.id, scrollToFn, [info.sy]).catch(() => {});
  }
  const f = tiles[0].bmp.width / info.iw;
  const last = tiles[tiles.length - 1];
  const H = Math.round(Math.min(info.sh, last.y + info.ih) * f);
  const canvas = new OffscreenCanvas(tiles[0].bmp.width, H);
  const g = canvas.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, canvas.width, H);
  for (const t of tiles) g.drawImage(t.bmp, 0, Math.round(t.y * f));
  const out = await jpegOf(canvas, 0, 0, canvas.width, H, maxW);
  out.pageHeight = info.sh;
  out.covered = Math.min(info.sh, last.y + info.ih);
  return out;
}

async function shotRef(tab, ref) {
  const { f, l } = await resolveRef(tab.id, ref);
  if (f !== 0) throw new Error("Cropping an element inside an iframe is not supported. Use annotate=true to see it instead.");
  await toFront(tab);
  const r = await inPage(tab.id, rectFn, [l]);
  await sleep(200);
  const bmp = await capture(tab);
  const k = bmp.width / r.iw, pad = 8;
  const x0 = Math.max(0, Math.floor((r.x - pad) * k)), y0 = Math.max(0, Math.floor((r.y - pad) * k));
  const x1 = Math.min(bmp.width, Math.ceil((r.x + r.w + pad) * k)), y1 = Math.min(bmp.height, Math.ceil((r.y + r.h + pad) * k));
  if (x1 - x0 < 2 || y1 - y0 < 2) throw new Error(`Element ${ref} is not visible on the screen.`);
  const out = await jpegOf(bmp, x0, y0, x1 - x0, y1 - y0, 1200);
  out.clipped = r.x < 0 || r.y < 0 || r.x + r.w > r.iw || r.y + r.h > r.ih;
  return out;
}

async function shotAnnotated(tab) {
  await toFront(tab);
  const snap = await takeSnapshot(tab);
  const refs = (await getSession("refs", {}))[tab.id].map;
  const byFrame = {};
  for (const [g, v] of Object.entries(refs)) (byFrame[v.f] ||= []).push({ g, l: v.l });
  const drawn = new Set();
  try {
    for (const [fid, items] of Object.entries(byFrame)) {
      const done = await inPage(tab.id, marksFn, [items], Number(fid)).catch(() => []);
      for (const g of done) drawn.add(g);
    }
    await sleep(80);
    const bmp = await capture(tab);
    const out = await jpegOf(bmp, 0, 0, bmp.width, bmp.height);
    out.legend = snap.elements.filter((e) => drawn.has(e.ref)).map((e) => ({ ref: e.ref, role: e.role, name: e.name }));
    return out;
  } finally {
    for (const fid of Object.keys(byFrame)) await inPage(tab.id, clearMarksFn, [], Number(fid)).catch(() => {});
  }
}

// ---------- powers (switches the user turns on, all off by default) ----------
async function requirePower(name, label) {
  const { powers } = await getLocal();
  if (!powers[name]) throw new Error(`This needs the "${label}" power, and it is off. Ask the user to switch it on in the Browser Bridge popup, under Powers.`);
}
let lastActionAt = 0; // when Claude last acted on a page (used to link a download to its cause)
const touch = () => { lastActionAt = Date.now(); };

// ---------- asking the user (their own window, made by the extension, not by the page) ----------
const pendingAsk = new Map();
let askChain = Promise.resolve();
function askUser(details) {
  const run = () => new Promise((resolve) => {
    const rid = crypto.randomUUID();
    let winId = null, done = false, timer = null;
    const finish = (ans) => {
      if (done) return;
      done = true; clearTimeout(timer); pendingAsk.delete(rid);
      chrome.storage.session.remove("ask:" + rid);
      if (winId != null) chrome.windows.remove(winId).catch(() => {});
      resolve(ans);
    };
    pendingAsk.set(rid, { finish, get winId() { return winId; } });
    chrome.storage.session.set({ ["ask:" + rid]: details }).then(() =>
      chrome.windows.create({ url: chrome.runtime.getURL(`confirm.html?rid=${rid}`), type: "popup", width: 480, height: 520, focused: true })
    ).then((w) => { winId = w.id; if (done) chrome.windows.remove(w.id).catch(() => {}); }).catch(() => finish("deny"));
    timer = setTimeout(() => finish("deny"), 120000);
  });
  const p = askChain.then(run, run);
  askChain = p.catch(() => {});
  return p;
}
chrome.windows.onRemoved.addListener((id) => { for (const a of pendingAsk.values()) if (a.winId === id) a.finish("deny"); });

const DENIED = "The user did not allow this action. Do not try it again. Tell the user what you wanted to do and ask them.";
// Decide if the user must confirm, ask, and throw if they say no.
//   el: what describeFn found { label, role, risk }   always: uploads, downloads (asked even if confirmations are off)
async function gate(tab, { action, el, always = false, rows = [] }) {
  const { confirmMode } = await getLocal();
  const risk = el && el.risk;
  const need = always || confirmMode === "all" || (confirmMode === "risky" && !!risk);
  if (!need) return;
  const host = hostOf(tab.url);
  const grants = await getSession("grants", {});
  if (!always && grants[host] && grants[host] > Date.now()) return;
  const all = [["Page", host]];
  if (el && el.label) all.push(["Element", `${el.role ? el.role + " " : ""}“${el.label}”`]);
  all.push(...rows);
  const ans = await askUser({ action, host, rows: all, reason: risk ? `Why you are asked: ${risk}.` : always ? "This always needs your approval." : "You chose to confirm every action.", always });
  if (ans === "deny") throw new Error(DENIED);
  if (ans === "site" && !always) { grants[host] = Date.now() + 10 * 60000; await setSession("grants", grants); }
}

// ---------- the browser debugger (real mouse and keyboard, console, network) ----------
const dbgState = new Map(); // tabId -> { reasons:Set, timers:{} }
async function dbgUse(tabId, reason, idleMs = 0) {
  if (!chrome.debugger) throw new Error("The debugger permission is missing. Reload the extension.");
  let st = dbgState.get(tabId);
  if (!st) {
    try { await chrome.debugger.attach({ tabId }, "1.3"); }
    catch (e) { if (!/already attached/i.test((e && e.message) || "")) throw new Error(`Chrome did not let the bridge attach to this tab (${e && e.message}). If DevTools is open on it, close DevTools.`); }
    st = { reasons: new Set(), timers: {} };
    dbgState.set(tabId, st);
  }
  st.reasons.add(reason);
  clearTimeout(st.timers[reason]);
  if (idleMs) st.timers[reason] = setTimeout(() => dbgDone(tabId, reason), idleMs);
  return st;
}
function dbgDone(tabId, reason) {
  const st = dbgState.get(tabId);
  if (!st) return;
  clearTimeout(st.timers[reason]);
  st.reasons.delete(reason);
  if (reason === "devtools") caps.delete(tabId);
  if (!st.reasons.size) { dbgState.delete(tabId); chrome.debugger.detach({ tabId }).catch(() => {}); }
}
function dbgRelease(tabId) { for (const r of [...(dbgState.get(tabId)?.reasons || [])]) dbgDone(tabId, r); }
const cdp = (tabId, method, params = {}) => chrome.debugger.sendCommand({ tabId }, method, params);

// console and network, kept in memory only while a tab is being watched
const caps = new Map(); // tabId -> { console:[], reqs:Map, order:[] }
const SECRETISH = /token|key|secret|auth|sess|pass|code|sig|jwt|bearer|otp|csrf|cookie/i;
function redactUrl(u) {
  try {
    const x = new URL(u);
    if (x.protocol === "data:") return "data:";
    for (const k of [...x.searchParams.keys()]) if (SECRETISH.test(k)) x.searchParams.set(k, "…");
    x.username = ""; x.password = ""; x.hash = "";
    return x.href.replace(/%E2%80%A6/g, "…").slice(0, 220);
  } catch { return String(u).slice(0, 80); }
}
function onDbgEvent(src, method, p) {
  const cap = caps.get(src.tabId);
  if (!cap) return;
  const push = (list, item, max) => { list.push(item); if (list.length > max) list.shift(); };
  if (method === "Runtime.consoleAPICalled") {
    push(cap.console, { t: Date.now(), level: p.type, text: (p.args || []).map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type)).join(" ").slice(0, 500) }, 300);
  } else if (method === "Runtime.exceptionThrown") {
    const d = p.exceptionDetails || {};
    push(cap.console, { t: Date.now(), level: "error", text: `Uncaught: ${(d.exception && d.exception.description) || d.text || ""}`.slice(0, 500), where: d.url ? `${redactUrl(d.url)}:${d.lineNumber}` : "" }, 300);
  } else if (method === "Log.entryAdded") {
    const e = p.entry || {};
    push(cap.console, { t: Date.now(), level: e.level === "verbose" ? "debug" : e.level, text: String(e.text || "").slice(0, 500), where: e.url ? redactUrl(e.url) : "", source: e.source }, 300);
  } else if (method === "Network.requestWillBeSent") {
    if (/^(data|blob|chrome-extension):/.test(p.request.url)) return;
    cap.reqs.set(p.requestId, { method: p.request.method, url: p.request.url, type: p.type || "", t: Date.now(), status: null });
    cap.order.push(p.requestId);
    if (cap.order.length > 400) cap.reqs.delete(cap.order.shift());
  } else if (method === "Network.responseReceived") {
    const r = cap.reqs.get(p.requestId);
    if (r) { r.status = p.response.status; r.mime = p.response.mimeType; }
  } else if (method === "Network.loadingFinished") {
    const r = cap.reqs.get(p.requestId);
    if (r) { r.size = p.encodedDataLength; r.ms = Date.now() - r.t; }
  } else if (method === "Network.loadingFailed") {
    const r = cap.reqs.get(p.requestId);
    if (r) { r.error = p.blockedReason ? `blocked (${p.blockedReason})` : p.errorText; r.ms = Date.now() - r.t; }
  }
}
let dbgListening = false;
function listenDebugger() {
  if (dbgListening || !chrome.debugger) return;
  dbgListening = true;
  chrome.debugger.onEvent.addListener(onDbgEvent);
  chrome.debugger.onDetach.addListener((src) => { dbgState.delete(src.tabId); caps.delete(src.tabId); });
}
listenDebugger();

async function startCapture(tabId) {
  await dbgUse(tabId, "devtools");
  if (caps.has(tabId)) return { cap: caps.get(tabId), fresh: false };
  const cap = { console: [], reqs: new Map(), order: [], started: Date.now() };
  caps.set(tabId, cap);
  await cdp(tabId, "Runtime.enable");
  await cdp(tabId, "Log.enable");
  await cdp(tabId, "Network.enable", { maxPostDataSize: 0 });
  await sleep(350); // Chrome replays the console messages it already holds
  return { cap, fresh: true };
}

// ---------- real mouse and keyboard ----------
const KEYS = {
  Enter: [13, "Enter", "\r"], Escape: [27, "Escape"], Tab: [9, "Tab"], Backspace: [8, "Backspace"], Delete: [46, "Delete"],
  ArrowLeft: [37, "ArrowLeft"], ArrowUp: [38, "ArrowUp"], ArrowRight: [39, "ArrowRight"], ArrowDown: [40, "ArrowDown"],
  Home: [36, "Home"], End: [35, "End"], PageUp: [33, "PageUp"], PageDown: [34, "PageDown"], Space: [32, "Space", " "], " ": [32, "Space", " "],
};
const EDIT_CMDS = { a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo", y: "redo" };
async function cdpKey(tabId, spec) {
  const parts = spec.length > 1 ? spec.split("+") : [spec];
  const key = parts.pop() || "+";
  let mods = 0;
  for (const m of parts) {
    const k = m.toLowerCase();
    if (k === "alt") mods |= 1; else if (k === "ctrl" || k === "control") mods |= 2; else if (k === "meta" || k === "cmd" || k === "command") mods |= 4; else if (k === "shift") mods |= 8;
    else throw new Error(`Unknown key modifier: ${m}`);
  }
  let vk, code, text;
  if (KEYS[key]) [vk, code, text] = KEYS[key];
  else if (key.length === 1) { vk = key.toUpperCase().charCodeAt(0); code = /[a-z]/i.test(key) ? "Key" + key.toUpperCase() : /\d/.test(key) ? "Digit" + key : ""; text = key; }
  else throw new Error(`Unknown key: ${spec}`);
  const printable = !!text && !(mods & 3);
  const base = { modifiers: mods, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, code, key: key === "Space" ? " " : key };
  const cmd = (mods & 2) && EDIT_CMDS[key.toLowerCase()];
  await cdp(tabId, "Input.dispatchKeyEvent", { type: printable ? "keyDown" : "rawKeyDown", ...base, ...(printable ? { text, unmodifiedText: text } : {}), ...(cmd ? { commands: [cmd] } : {}) });
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
}
async function cdpType(tabId, text) {
  if (text.length > 160) { await cdp(tabId, "Input.insertText", { text }); return; }
  for (const ch of text) {
    if (ch === "\n") { await cdpKey(tabId, "Enter"); continue; }
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, unmodifiedText: ch });
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: ch });
  }
}
async function cdpMouse(tabId, x, y, action, toX, toY) {
  const m = (type, extra = {}) => cdp(tabId, "Input.dispatchMouseEvent", { type, x, y, ...extra });
  await m("mouseMoved");
  if (action === "hover") return;
  if (action === "drag") {
    await m("mousePressed", { button: "left", buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 8; i++) await m("mouseMoved", { x: x + ((toX - x) * i) / 8, y: y + ((toY - y) * i) / 8, button: "left", buttons: 1 });
    await m("mouseReleased", { x: toX, y: toY, button: "left", buttons: 0, clickCount: 1 });
    return;
  }
  const button = action === "right_click" ? "right" : "left";
  const down = button === "right" ? 2 : 1;
  for (let i = 1; i <= (action === "double_click" ? 2 : 1); i++) {
    await m("mousePressed", { button, buttons: down, clickCount: i });
    await m("mouseReleased", { button, buttons: 0, clickCount: i });
  }
}

// ---------- new tabs ----------
const recentChildren = []; // tabs the page opened by itself
async function shareNew(tabId) {
  const s = await getShared(); s[tabId] = true; await setShared(s);
  const o = await getSession("opened", {}); o[tabId] = true; await setSession("opened", o);
}
chrome.tabs.onCreated.addListener(async (tab) => {
  if (!tab.openerTabId) return;
  const shared = await getShared();
  if (!shared[tab.openerTabId]) return;
  const { powers } = await getLocal();
  if (!powers.newTabs) return;
  await shareNew(tab.id);
  recentChildren.push({ id: tab.id, t: Date.now() });
  if (recentChildren.length > 20) recentChildren.shift();
  await addLog("new tab opened by the page");
});

// ---------- downloads ----------
const trackedDl = []; // { id, t }
async function sharedHosts() {
  const hosts = new Set();
  for (const id of Object.keys(await getShared())) { const t = await chrome.tabs.get(Number(id)).catch(() => null); if (t) hosts.add(hostOf(t.url)); }
  return hosts;
}
chrome.downloads.onCreated.addListener(async (item) => {
  if (Date.now() - lastActionAt > 20000) return; // only what Claude's own action just caused
  if (trackedDl.some((d) => d.id === item.id)) return;
  const hosts = await sharedHosts();
  const near = [item.referrer, item.url, item.finalUrl].some((u) => hosts.has(hostOf(u)));
  if (!near) return;
  const { powers } = await getLocal();
  if (!powers.downloads) {
    chrome.downloads.cancel(item.id).catch(() => {});
    chrome.downloads.erase({ id: item.id }).catch(() => {});
    trackedDl.push({ id: item.id, t: Date.now(), blocked: true, host: hostOf(item.url) });
    await addLog("download blocked (power is off)", hostOf(item.url));
    return;
  }
  trackedDl.push({ id: item.id, t: Date.now(), host: hostOf(item.url) });
  await addLog("download started", hostOf(item.url));
});
const baseName = (p) => String(p || "").split(/[\\/]/).pop();
async function dlInfo(d) {
  if (d.blocked) return { id: d.id, blocked: true, host: d.host };
  const [it] = await chrome.downloads.search({ id: d.id });
  if (!it) return { id: d.id, state: "gone", host: d.host };
  return { id: it.id, name: baseName(it.filename), path: it.filename, state: it.state, error: it.error, bytes: it.bytesReceived, total: it.totalBytes, host: hostOf(it.url) };
}
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// real mouse click on a ref (main page only); inside iframes a normal click is used
async function realClick(tab, f, l, ref) {
  if (f !== 0) { const r = await inPage(tab.id, clickFn, [l], f); return { message: `${r.message} (inside an iframe, so a normal click was used instead of a real one)` }; }
  await toFront(tab);
  const r = await inPage(tab.id, rectFn, [l]);
  await dbgUse(tab.id, "input", 30000);
  await cdpMouse(tab.id, r.x + r.w / 2, r.y + r.h / 2, "click");
  return { message: `Clicked ${ref} with a real mouse click.${r.covered ? ` Note: something else was on top at that point (${r.top}).` : ""}` };
}
async function realType(tab, f, l, text, submit, clear, ref) {
  const fallback = async (why) => { const r = await inPage(tab.id, typeFn, [l, text, submit, clear], f); return { message: `${r.message} (${why}, so normal typing was used)` }; };
  if (f !== 0) return fallback("inside an iframe");
  await toFront(tab);
  const prep = await inPage(tab.id, prepTypeFn, [l, clear]);
  if (prep.kind !== "text") return fallback("this is not a text box");
  await dbgUse(tab.id, "input", 30000);
  if (clear && !text) await cdpKey(tab.id, "Delete");
  else if (text) await cdpType(tab.id, text);
  if (submit) await cdpKey(tab.id, "Enter");
  return { message: `Typed ${text.length} characters into ${ref} with the real keyboard${submit ? " and pressed Enter" : ""}.` };
}

async function dispatch(method, p) {
  switch (method) {
    case "tabs.list": {
      const shared = await getShared();
      const out = [];
      for (const id of Object.keys(shared)) {
        const t = await chrome.tabs.get(Number(id)).catch(() => null);
        if (t) out.push({ id: t.id, title: t.title, url: t.url });
      }
      await addLog(method);
      return out;
    }
    case "tab.navigate": {
      const tab = await guard(p.tabId);
      if (!isWeb(p.url)) throw new Error("Only http and https addresses are allowed.");
      const { deny } = await getLocal();
      if (isDenied(hostOf(p.url), deny)) throw new Error(`${hostOf(p.url)} is on the user's blocked list.`);
      await chrome.tabs.update(tab.id, { url: p.url });
      const t = await waitLoaded(tab.id, 55000);
      if (isDenied(hostOf(t.url), deny)) {
        const shared = await getShared(); delete shared[tab.id]; await setShared(shared);
        throw new Error(`The page ended on ${hostOf(t.url)}, which is blocked. Sharing of this tab was stopped.`);
      }
      await addLog(method, hostOf(t.url));
      return { title: t.title, url: t.url };
    }
    case "tab.history": {
      const tab = await guard(p.tabId);
      if (p.direction === "back") await chrome.tabs.goBack(tab.id); else await chrome.tabs.goForward(tab.id);
      const t = await waitLoaded(tab.id, 25000);
      await addLog(method, hostOf(t.url));
      return { title: t.title, url: t.url };
    }
    case "tab.screenshot": {
      const tab = await guard(p.tabId);
      const modes = [p.fullPage, p.ref, p.annotate, p.region].filter(Boolean).length;
      if (modes > 1) throw new Error("Use only one of fullPage, ref, annotate and region.");
      const maxW = Math.max(400, Math.min(2600, Number(p.maxWidth) || 1600));
      const r = p.fullPage ? await shotFull(tab, maxW) : p.ref ? await shotRef(tab, String(p.ref)) : p.annotate ? await shotAnnotated(tab) : p.region ? await shotRegion(tab, p.region, p.zoom) : await shotVisible(tab, maxW);
      await addLog(method + (p.fullPage ? " (full page)" : p.ref ? " (element)" : p.annotate ? " (marked)" : p.region ? " (region)" : ""), hostOf(tab.url));
      return r;
    }
    case "page.snapshot": {
      const tab = await guard(p.tabId);
      const r = await takeSnapshot(tab, { maxEls: Math.min(Number(p.maxElements) || 0, 1000) || undefined, maxText: Math.min(Number(p.maxText) || 0, 40000) || undefined });
      await addLog(method, hostOf(tab.url));
      return r;
    }
    case "page.layout": {
      const tab = await guard(p.tabId);
      let scopeRef = null;
      if (p.ref) { const h = await resolveRef(tab.id, String(p.ref)); if (h.f !== 0) throw new Error("Layout of an element inside an iframe is not supported."); scopeRef = h.l; }
      const r = await inPage(tab.id, layoutFn, [Math.min(Number(p.maxBlocks) || 90, 200), scopeRef]);
      await addLog(method, hostOf(tab.url));
      return r;
    }
    case "page.find": {
      const tab = await guard(p.tabId);
      const r = await inPage(tab.id, findFn, [String(p.text), Math.min(Number(p.limit) || 15, 50)]);
      await addLog(method, hostOf(tab.url));
      return r;
    }
    case "page.inspect": {
      const tab = await guard(p.tabId);
      let f = 0, l = null;
      if (p.ref) ({ f, l } = await resolveRef(tab.id, String(p.ref)));
      else if (!(Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))) throw new Error("Give a ref, or x and y (page coordinates).");
      const r = await inPage(tab.id, inspectFn, [l, p.ref ? null : Number(p.x), p.ref ? null : Number(p.y)], f);
      await addLog(method, hostOf(tab.url));
      return r;
    }
    case "page.colors": {
      const tab = await guard(p.tabId);
      const r = await shotColors(tab, p);
      await addLog(method, hostOf(tab.url));
      return r;
    }
    case "page.click": {
      const tab = await guard(p.tabId);
      if (p.real) await requirePower("realInput", "Real mouse and keyboard");
      const since = Date.now(); touch();
      const { f, l } = await resolveRef(tab.id, String(p.ref));
      const el = await inPage(tab.id, describeFn, [l, false], f);
      await gate(tab, { action: p.real ? "Click (real mouse)" : "Click", el });
      const r = p.real ? await realClick(tab, f, l, String(p.ref)) : await inPage(tab.id, clickFn, [l], f);
      await setLastFrame(tab.id, f);
      await addLog(method + (p.real ? " (real)" : ""), hostOf(tab.url));
      touch();
      return { message: await settle(tab.id, r.message, since) };
    }
    case "page.type": {
      const tab = await guard(p.tabId);
      if (p.real) await requirePower("realInput", "Real mouse and keyboard");
      const since = Date.now(); touch();
      const { f, l } = await resolveRef(tab.id, String(p.ref));
      const text = String(p.text);
      const el = await inPage(tab.id, describeFn, [l, !!p.submit], f);
      if (el.sensitive) throw new Error("This is a password or payment card field. For safety, Claude does not type there: ask the user to enter it.");
      await gate(tab, { action: p.submit ? "Type text and press Enter" : "Type text", el, rows: [["Text", text.slice(0, 120) + (text.length > 120 ? "…" : "")]] });
      const r = p.real ? await realType(tab, f, l, text, !!p.submit, p.clear !== false, String(p.ref)) : await inPage(tab.id, typeFn, [l, text, !!p.submit, p.clear !== false], f);
      await setLastFrame(tab.id, f);
      await addLog(method + (p.real ? " (real)" : ""), hostOf(tab.url)); // the text typed is never logged
      touch();
      return { message: await settle(tab.id, r.message, since) };
    }
    case "page.key": {
      const tab = await guard(p.tabId);
      if (p.real) await requirePower("realInput", "Real mouse and keyboard");
      const since = Date.now(); touch();
      const key = String(p.key);
      let f = await lastFrame(tab.id);
      if (/^(enter|space| )$/i.test(key.split("+").pop())) {
        const el = await inPage(tab.id, describeFn, [null, true], f).catch(() => inPage(tab.id, describeFn, [null, true], 0));
        await gate(tab, { action: `Press ${key}`, el });
      }
      let r;
      if (p.real) {
        await toFront(tab);
        await dbgUse(tab.id, "input", 30000);
        await cdpKey(tab.id, key);
        r = { message: `Pressed ${key} with the real keyboard.` };
      } else {
        try { r = await inPage(tab.id, keyFn, [key], f); }
        catch (e) { if (f === 0) throw e; f = 0; r = await inPage(tab.id, keyFn, [key], 0); }
      }
      await addLog(method + (p.real ? " (real)" : ""), hostOf(tab.url));
      touch();
      return { message: await settle(tab.id, r.message, since) };
    }
    case "page.mouse": {
      await requirePower("realInput", "Real mouse and keyboard");
      const tab = await guard(p.tabId);
      const since = Date.now(); touch();
      const act = String(p.action);
      const a = await inPage(tab.id, pointFn, [Number(p.x), Number(p.y)]);
      let to = null;
      if (act === "drag") {
        to = { x: a.x + (Number(p.toX) - Number(p.x)), y: a.y + (Number(p.toY) - Number(p.y)) };
        if (!(to.x >= 0 && to.y >= 0 && to.x <= a.iw && to.y <= a.ih)) throw new Error("The drag ends outside the visible part of the page. Scroll first, or drag a shorter distance.");
      }
      const el = await inPage(tab.id, describeFn, [null, false, a.x, a.y]);
      if (act !== "hover") await gate(tab, { action: `Mouse ${act.replace("_", " ")}`, el });
      await toFront(tab);
      await dbgUse(tab.id, "input", 30000);
      await cdpMouse(tab.id, a.x, a.y, act, to && to.x, to && to.y);
      await addLog(`${method} (${act})`, hostOf(tab.url));
      touch();
      const what = el && el.label ? ` on ${el.role || "element"} “${el.label}”` : "";
      return { message: await settle(tab.id, `Mouse ${act.replace("_", " ")} at page position ${p.x},${p.y}${what}.`, since) };
    }
    case "page.console": {
      await requirePower("devtools", "Console and network");
      const tab = await guard(p.tabId);
      const { cap, fresh } = await startCapture(tab.id);
      const lv = p.level || "all";
      const list = cap.console.filter((e) => lv === "all" || (lv === "error" && e.level === "error") || (lv === "warning" && (e.level === "error" || e.level === "warning")));
      const out = list.slice(-100);
      if (p.clear) cap.console.length = 0;
      await addLog(method, hostOf(tab.url));
      return { entries: out, total: list.length, fresh };
    }
    case "page.network": {
      await requirePower("devtools", "Console and network");
      const tab = await guard(p.tabId);
      const { cap, fresh } = await startCapture(tab.id);
      const { deny } = await getLocal();
      let hidden = 0;
      let reqs = cap.order.map((id) => cap.reqs.get(id)).filter(Boolean).filter((r) => { if (isDenied(hostOf(r.url), deny)) { hidden++; return false; } return true; });
      if (p.filter) reqs = reqs.filter((r) => r.url.toLowerCase().includes(String(p.filter).toLowerCase()));
      if (p.failedOnly) reqs = reqs.filter((r) => r.error || r.status >= 400);
      const out = reqs.slice(-80).map((r) => ({ method: r.method, url: redactUrl(r.url), type: r.type, status: r.status, mime: r.mime, size: r.size, ms: r.ms, error: r.error }));
      let early;
      if (fresh) {
        const e = await inPage(tab.id, perfFn).catch(() => ({ entries: [] }));
        early = e.entries.filter((x) => !isDenied(hostOf(x.url), deny)).map((x) => ({ ...x, url: redactUrl(x.url) }));
      }
      if (p.clear) { cap.reqs.clear(); cap.order.length = 0; }
      await addLog(method, hostOf(tab.url));
      return { requests: out, hidden, early, total: reqs.length, fresh };
    }
    case "tab.new": {
      await requirePower("newTabs", "New tabs");
      if (!isWeb(p.url)) throw new Error("Only http and https addresses are allowed.");
      const { deny } = await getLocal();
      if (isDenied(hostOf(p.url), deny)) throw new Error(`${hostOf(p.url)} is on the user's blocked list.`);
      const t = await chrome.tabs.create({ url: p.url, active: true });
      await shareNew(t.id);
      const done = await waitLoaded(t.id, 55000);
      if (isDenied(hostOf(done.url), deny)) {
        const shared = await getShared(); delete shared[t.id]; await setShared(shared);
        throw new Error(`The page ended on ${hostOf(done.url)}, which is blocked. Sharing of this tab was stopped.`);
      }
      await addLog(method, hostOf(done.url));
      return { id: t.id, title: done.title, url: done.url };
    }
    case "tab.close": {
      await requirePower("newTabs", "New tabs");
      const tab = await guard(p.tabId);
      const opened = await getSession("opened", {});
      if (!opened[tab.id]) throw new Error("Claude can only close tabs that it (or a shared page) opened. Tabs the user shared are closed by the user.");
      await chrome.tabs.remove(tab.id);
      await addLog(method);
      return { message: `Closed tab ${tab.id}.` };
    }
    case "download.start": {
      await requirePower("downloads", "Downloads");
      if (!isWeb(p.url)) throw new Error("Only http and https addresses can be downloaded.");
      const { deny } = await getLocal();
      if (isDenied(hostOf(p.url), deny)) throw new Error(`${hostOf(p.url)} is on the user's blocked list.`);
      const shared = await getShared();
      const anyId = Object.keys(shared)[0];
      const tab = anyId ? await chrome.tabs.get(Number(anyId)).catch(() => null) : null;
      await gate(tab || { url: p.url }, { action: "Download a file to your computer", always: true, rows: [["From", redactUrl(p.url)]] });
      touch();
      const id = await chrome.downloads.download({ url: p.url, conflictAction: "uniquify" });
      trackedDl.push({ id, t: Date.now(), host: hostOf(p.url) });
      await addLog(method, hostOf(p.url));
      return { id };
    }
    case "downloads.list": {
      await requirePower("downloads", "Downloads");
      const deadline = Date.now() + (p.wait ? 20000 : 0);
      let items;
      for (;;) {
        items = await Promise.all(trackedDl.slice(-10).map(dlInfo));
        if (Date.now() >= deadline || !items.some((i) => i.state === "in_progress")) break;
        await sleep(400);
      }
      return { items };
    }
    case "page.upload": {
      await requirePower("uploads", "Uploads");
      const tab = await guard(p.tabId);
      const { f, l } = await resolveRef(tab.id, String(p.ref));
      const name = baseName(p.name);
      const bytes = Math.floor((String(p.data).length * 3) / 4);
      const input = await inPage(tab.id, fileInputFn, [l], f);
      await gate(tab, { action: "Upload a file from your computer", always: true, el: { label: input.label, role: "file input" }, rows: [["File", name], ["Folder", String(p.dir || "")], ["Size", fmtSize(bytes)], ["Sent to", hostOf(tab.url)]] });
      touch();
      const r = await inPage(tab.id, uploadFn, [l, name, String(p.mime || "application/octet-stream"), String(p.data)], f);
      await addLog(method, hostOf(tab.url)); // file names are not logged
      return { message: r.message };
    }
    case "page.scroll": {
      const tab = await guard(p.tabId);
      const r = await inPage(tab.id, scrollFn, [String(p.direction), p.amount || 0]);
      await addLog(method, hostOf(tab.url));
      return r;
    }
    case "page.wait": {
      const tab = await guard(p.tabId);
      const limit = Math.min(Number(p.ms) || 10000, 10000);
      if (p.text) {
        const start = Date.now();
        while (Date.now() - start < limit) {
          const found = await inPage(tab.id, (deny, t) => ({ found: document.body.innerText.includes(t) }), [String(p.text)]);
          if (found.found) return { message: `The text appeared after ${Date.now() - start} ms.` };
          await sleep(250);
        }
        return { message: `The text did not appear within ${limit} ms.` };
      }
      await sleep(limit);
      await addLog(method, hostOf(tab.url));
      return { message: `Waited ${limit} ms.` };
    }
    default:
      throw new Error(`Unknown command: ${method}`);
  }
}

// ---------- functions that run INSIDE a page or frame (each must be self-contained) ----------
// Every one of them gets the blocked list first and refuses to act in a blocked frame.

function snapshotFn(deny, opts) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { skipped: "blocked" };
  if (!/^https?:$/.test(location.protocol)) return { skipped: "not-web" };
  const isTop = window === window.top;
  if (!isTop && (innerWidth < 24 || innerHeight < 24)) return { skipped: "tiny" };
  const maxEls = isTop ? (opts && opts.maxEls) || 250 : 60, maxText = isTop ? (opts && opts.maxText) || 6000 : 1500;

  const refMap = new Map();
  globalThis.__bbRefs = refMap; // refs live here, so the page's own markup is never touched and shadow DOM works
  const SEL = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=switch],[role=combobox],[role=textbox],[role=option],[role=treeitem],[role=slider],[role=spinbutton],[role=menuitemcheckbox],[role=menuitemradio],[role=row][aria-selected],[role=gridcell][aria-selected],[contenteditable=""],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"])';
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return !(cs.visibility === "hidden" || cs.display === "none" || parseFloat(cs.opacity) === 0);
  };
  const clean = (s, n = 80) => (s || "").replace(/\s+/g, " ").trim().slice(0, n);
  const roleOf = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox" || type === "radio") return type;
      if (type === "file") return "fileinput";
      if (type === "search") return "searchbox";
      return "textbox";
    }
    return el.getAttribute("role") || (el.isContentEditable ? "textbox" : "clickable");
  };
  const nameOf = (el) => {
    const aria = el.getAttribute("aria-label");
    if (aria) return clean(aria);
    const by = el.getAttribute("aria-labelledby");
    if (by) { const t = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" "); if (clean(t)) return clean(t); }
    if (el.labels && el.labels.length) return clean(Array.from(el.labels).map((l) => l.innerText).join(" "));
    const tag = el.tagName.toLowerCase();
    if (tag === "input" && ["button", "submit", "reset"].includes((el.type || "").toLowerCase())) return clean(el.value);
    return clean(el.getAttribute("placeholder") || el.getAttribute("alt") || el.getAttribute("title") || el.innerText || el.textContent);
  };
  // fields where the value is never shown and Claude never types: passwords and card details
  const sensitive = (el) => {
    if (el.tagName.toLowerCase() !== "input") return false;
    if ((el.getAttribute("type") || "").toLowerCase() === "password") return true;
    if (/(^|\s)cc-/.test((el.getAttribute("autocomplete") || "").toLowerCase())) return true;
    return /card.?(number|num|no)\b|cvc|cvv|cvn|security.?code|\biban\b|\bcc-?(num|exp|csc)/i.test([el.name, el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label")].join(" "));
  };
  const regionOf = (el) => {
    for (let p = el; p && p !== document.body; p = p.parentElement || (p.getRootNode() && p.getRootNode().host)) {
      const tag = p.tagName.toLowerCase(), role = p.getAttribute("role");
      if (tag === "dialog" || role === "dialog" || role === "alertdialog" || p.getAttribute("aria-modal") === "true") return "dialog";
      if (role === "banner" || (tag === "header" && !p.closest("article,section,main,aside,nav"))) return "header";
      if (role === "navigation" || tag === "nav") return "nav";
      if (role === "complementary" || tag === "aside") return "aside";
      if (role === "contentinfo" || (tag === "footer" && !p.closest("article,section,main,aside,nav"))) return "footer";
      if (role === "main" || tag === "main") return "main";
    }
    return "page";
  };
  const out = [];
  let more = 0;
  let n = 0;
  // every element that matches, also inside open shadow roots
  const found = [];
  const shadows = [];
  let scanned = 0;
  const gather = (root) => {
    for (const e of root.querySelectorAll("*")) {
      if (++scanned > 30000) return;
      if (e.matches(SEL)) found.push(e);
      if (e.shadowRoot) { shadows.push(e.shadowRoot); gather(e.shadowRoot); }
    }
  };
  gather(document);
  for (const el of found) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (tag === "input" && type === "hidden") continue;
    if (!visible(el)) continue;
    const generic = !/^(a|button|input|select|textarea|summary)$/.test(tag) && !el.getAttribute("role");
    if (generic && el.querySelector("a[href],button,input,select,textarea")) continue;
    if (out.length >= maxEls) { more++; continue; }
    const ref = "e" + (++n);
    refMap.set(ref, el);
    const r = el.getBoundingClientRect();
    const item = {
      ref, role: roleOf(el), name: nameOf(el), region: regionOf(el),
      box: [Math.round(r.left + scrollX), Math.round(r.top + scrollY), Math.round(r.width), Math.round(r.height)],
      inView: r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth,
    };
    if (tag === "input" || tag === "textarea" || tag === "select") {
      if (type) item.type = type;
      if (sensitive(el)) item.sensitive = true;
      else item.value = tag === "select" ? clean(el.options[el.selectedIndex]?.text || "") : clean(el.value);
      if (type === "checkbox" || type === "radio") item.checked = el.checked;
    }
    if (tag === "a") item.href = (el.href || "").slice(0, 140);
    if (el.disabled || el.getAttribute("aria-disabled") === "true") item.disabled = true;
    out.push(item);
  }
  let raw = (document.body && document.body.innerText) || "";
  // innerText does not reach into shadow roots: add their text at the end
  const inner = shadows.map((r) => Array.from(r.children).filter((c) => !/^(style|script|template|link)$/i.test(c.tagName)).map((c) => c.innerText || "").join("\n").trim()).filter(Boolean);
  if (inner.length) raw += "\n\n[text inside shadow components]\n" + inner.join("\n");
  const text = raw.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return {
    url: location.href, title: document.title,
    scrollY: Math.round(scrollY), scrollHeight: document.documentElement.scrollHeight,
    viewport: { w: innerWidth, h: innerHeight },
    elements: out, moreElements: more,
    text: text.slice(0, maxText), textTruncated: text.length > maxText,
  };
}

function clickFn(deny, ref) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { error: "This frame is on the blocked list." };
  const el = globalThis.__bbRefs && globalThis.__bbRefs.get(ref);
  if (!el || !el.isConnected) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
  if (el.disabled) return { error: `Element ${ref} is disabled.` };
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  const o = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
  el.dispatchEvent(new PointerEvent("pointerdown", o));
  el.dispatchEvent(new MouseEvent("mousedown", o));
  if (typeof el.focus === "function") el.focus({ preventScroll: true });
  el.dispatchEvent(new PointerEvent("pointerup", o));
  el.dispatchEvent(new MouseEvent("mouseup", o));
  el.click();
  const label = (el.getAttribute("aria-label") || el.innerText || el.value || el.tagName).replace(/\s+/g, " ").trim().slice(0, 60);
  return { message: `Clicked ${ref} (${label}).` };
}

function typeFn(deny, ref, text, submit, clear) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { error: "This frame is on the blocked list." };
  const el = globalThis.__bbRefs && globalThis.__bbRefs.get(ref);
  if (!el || !el.isConnected) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute("type") || "text").toLowerCase();
  if (tag === "input" && type === "password") return { error: "This is a password field. For safety, Claude does not type passwords: ask the user to type it." };
  if (tag === "input" && (/(^|\s)cc-/.test((el.getAttribute("autocomplete") || "").toLowerCase()) ||
    /card.?(number|num|no)\b|cvc|cvv|cvn|security.?code|\biban\b|\bcc-?(num|exp|csc)/i.test([el.name, el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label")].join(" ")))) {
    return { error: "This looks like a payment card field. For safety, Claude does not type payment details: ask the user to enter them." };
  }
  if (tag === "input" && ["checkbox", "radio", "file", "button", "submit", "reset", "image", "range", "color"].includes(type)) return { error: `A ${type} input cannot be typed into. Use browser_click.` };
  el.scrollIntoView({ block: "center", behavior: "instant" });
  el.focus({ preventScroll: true });
  if (tag === "select") {
    const opt = Array.from(el.options).find((o) => o.text.trim() === text.trim() || o.value === text);
    if (!opt) return { error: `No option "${text}" in this list.` };
    el.value = opt.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { message: `Selected "${opt.text.trim()}".` };
  }
  if (tag === "input" || tag === "textarea") {
    const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, clear ? text : el.value + text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (el.isContentEditable) {
    if (clear) document.execCommand("selectAll", false);
    document.execCommand("insertText", false, text);
  } else {
    return { error: `Element ${ref} is not a text field.` };
  }
  if (submit) {
    if (el.form) el.form.requestSubmit();
    else for (const t of ["keydown", "keypress", "keyup"]) el.dispatchEvent(new KeyboardEvent(t, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
  }
  return { message: `Typed ${text.length} characters into ${ref}${submit ? " and submitted" : ""}.` };
}

function keyFn(deny, key) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { error: "This frame is on the blocked list." };
  const el = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
  const target = el || document.body;
  const codes = { Enter: 13, Escape: 27, Tab: 9, " ": 32, Space: 32, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, PageDown: 34, PageUp: 33, Home: 36, End: 35, Backspace: 8, Delete: 46 };
  const k = key === "Space" ? " " : key;
  const init = { key: k, code: k.length === 1 ? "Key" + k.toUpperCase() : k, keyCode: codes[key] || k.toUpperCase().charCodeAt(0), which: codes[key] || k.toUpperCase().charCodeAt(0), bubbles: true, cancelable: true };
  const notCancelled = target.dispatchEvent(new KeyboardEvent("keydown", init));
  if (k.length === 1) target.dispatchEvent(new KeyboardEvent("keypress", init));
  target.dispatchEvent(new KeyboardEvent("keyup", init));
  if (notCancelled) {
    const tag = target.tagName.toLowerCase();
    if (k === "Enter") {
      if (target.form && tag === "input") target.form.requestSubmit();
      else if (tag === "button" || tag === "a" || target.getAttribute("role") === "button") target.click();
    } else if (k === " " && (tag === "button" || (tag === "input" && ["checkbox", "radio"].includes(target.type)))) {
      target.click();
    } else if (k === "Tab") {
      const list = Array.from(document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])')).filter((e) => !e.disabled && e.offsetParent !== null);
      const i = list.indexOf(target);
      (list[i + 1] || list[0])?.focus();
    } else if (!el || !(tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable)) {
      const step = { ArrowDown: 80, ArrowUp: -80, PageDown: innerHeight * 0.9, PageUp: -innerHeight * 0.9 }[k];
      if (step) scrollBy({ top: step, behavior: "instant" });
      if (k === "Home") scrollTo({ top: 0, behavior: "instant" });
      if (k === "End") scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
    }
  }
  return { message: `Pressed ${key}.` };
}

function scrollFn(deny, direction, amount) {
  const page = amount || Math.round(innerHeight * 0.85);
  if (direction === "top") scrollTo({ top: 0, behavior: "instant" });
  else if (direction === "bottom") scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
  else scrollBy({ top: direction === "down" ? page : -page, behavior: "instant" });
  return { message: `Scrolled ${direction}. Now at ${Math.round(scrollY)}px of ${document.documentElement.scrollHeight}px.` };
}

// ----- what is this element, and is it a risky thing to press? -----
function describeFn(deny, ref, submit, x, y) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { error: "This frame is on the blocked list." };
  const clean = (s, n = 80) => (s || "").replace(/\s+/g, " ").trim().slice(0, n);
  let el = null;
  if (ref) {
    el = globalThis.__bbRefs && globalThis.__bbRefs.get(ref);
    if (!el || !el.isConnected) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
  } else if (typeof x === "number") {
    el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) { const i = el.shadowRoot.elementFromPoint(x, y); if (!i || i === el) break; el = i; }
  } else {
    el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (el === document.body) el = null;
  }
  if (!el) return { label: "", role: "", risk: "", sensitive: false };
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute("type") || "").toLowerCase();
  const sensitive = tag === "input" && (type === "password" || /(^|\s)cc-/.test((el.getAttribute("autocomplete") || "").toLowerCase()) ||
    /card.?(number|num|no)\b|cvc|cvv|cvn|security.?code|\biban\b|\bcc-?(num|exp|csc)/i.test([el.name, el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label")].join(" ")));
  const labelOf = (e) => clean(e.getAttribute("aria-label") || e.innerText || e.value || e.getAttribute("title") || e.getAttribute("alt") || "");
  let target = el.closest ? el.closest('button,a[href],[role=button],input[type=submit],input[type=button],summary,[onclick]') || el : el;
  const isField = tag === "input" || tag === "textarea" || tag === "select";
  if (submit && isField) {
    const form = el.form || (el.closest && el.closest("form"));
    const sb = form && form.querySelector('button[type=submit],input[type=submit],button:not([type])');
    if (sb) target = sb;
  }
  const label = labelOf(target) || labelOf(el);
  const lat = /\b(delete|remove|erase|destroy|wipe|pay|buy|purchase|order|checkout|subscribe|unsubscribe|transfer|withdraw|send|post|publish|submit|confirm|deactivate|terminate|revoke|unlink|donate|reserve|approve|supprimer|effacer|payer|acheter|commander|envoyer|publier|valider|confirmer|virement|résilier)\b/i;
  const arb = /(حذف|إزالة|مسح|دفع|ادفع|شراء|اشتر|إرسال|ارسال|أرسل|نشر|تأكيد|اشتراك|تحويل|سحب|إلغاء|الغاء)/;
  let risk = "";
  if (lat.test(label) || arb.test(label)) risk = `its label says “${label}”`;
  else if (target.tagName.toLowerCase() === "a" && /\/(delete|remove|logout|signout|checkout|pay|purchase|unsubscribe|cancel)\b/i.test(new URL(target.href, location.href).pathname)) risk = "the link address looks like an action (" + new URL(target.href, location.href).pathname.slice(0, 60) + ")";
  return { label, role: target.getAttribute("role") || target.tagName.toLowerCase(), risk, sensitive };
}

// real typing: checks the field, brings it into view, focuses it and selects the old text when it will be replaced
function prepTypeFn(deny, ref, clear) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { error: "This frame is on the blocked list." };
  const el = globalThis.__bbRefs && globalThis.__bbRefs.get(ref);
  if (!el || !el.isConnected) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute("type") || "text").toLowerCase();
  if (tag === "input" && type === "password") return { error: "This is a password field. For safety, Claude does not type passwords: ask the user to type it." };
  if (tag === "input" && (/(^|\s)cc-/.test((el.getAttribute("autocomplete") || "").toLowerCase()) ||
    /card.?(number|num|no)\b|cvc|cvv|cvn|security.?code|\biban\b|\bcc-?(num|exp|csc)/i.test([el.name, el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label")].join(" ")))) {
    return { error: "This looks like a payment card field. For safety, Claude does not type payment details: ask the user to enter them." };
  }
  const textual = (tag === "input" && !["checkbox", "radio", "file", "button", "submit", "reset", "image", "range", "color"].includes(type)) || tag === "textarea";
  if (!textual && !el.isContentEditable) return { kind: "other" };
  el.scrollIntoView({ block: "center", behavior: "instant" });
  el.focus({ preventScroll: true });
  if (clear) {
    if (textual) el.select();
    else { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
  }
  return { kind: "text" };
}

// page position (as in the snapshot) -> position in the window, scrolling there if it is out of sight
function pointFn(deny, px, py) {
  let vx = px - scrollX, vy = py - scrollY;
  if (vx < 0 || vy < 0 || vx > innerWidth || vy > innerHeight) {
    scrollTo({ left: Math.max(0, px - innerWidth / 2), top: Math.max(0, py - innerHeight / 2), behavior: "instant" });
    vx = px - scrollX; vy = py - scrollY;
  }
  if (vx < 0 || vy < 0 || vx > innerWidth || vy > innerHeight) return { error: "That position is outside the page." };
  return { x: vx, y: vy, iw: innerWidth, ih: innerHeight };
}

function fileInputFn(deny, ref) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { error: "This frame is on the blocked list." };
  const el = globalThis.__bbRefs && globalThis.__bbRefs.get(ref);
  if (!el || !el.isConnected) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
  if (el.tagName.toLowerCase() !== "input" || (el.getAttribute("type") || "").toLowerCase() !== "file") return { error: `Element ${ref} is not a file input. Look for an element with the role "fileinput" in the snapshot.` };
  const lab = el.labels && el.labels.length ? el.labels[0].innerText : el.getAttribute("aria-label") || el.name || "";
  return { label: String(lab).replace(/\s+/g, " ").trim().slice(0, 60), multiple: el.multiple, accept: el.accept || "" };
}
function uploadFn(deny, ref, name, mime, b64) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { error: "This frame is on the blocked list." };
  const el = globalThis.__bbRefs && globalThis.__bbRefs.get(ref);
  if (!el || !el.isConnected) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const dt = new DataTransfer();
  if (el.multiple) for (const old of el.files) dt.items.add(old);
  dt.items.add(new File([bytes], name, { type: mime }));
  el.files = dt.files;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { message: `Attached ${name} (${bytes.length} bytes) to ${ref}. The page now has ${el.files.length} file(s) selected there.` };
}

// what the page loaded before the bridge started watching
function perfFn() {
  return { entries: performance.getEntriesByType("resource").slice(-60).map((e) => ({ url: e.name, kind: e.initiatorType, ms: Math.round(e.duration), size: e.transferSize })) };
}

// where is this text on the page? (also inside shadow roots), and which element with a ref holds it
function findFn(deny, text, limit) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { error: "This page is on the blocked list." };
  const needle = String(text).toLowerCase();
  const rev = new Map();
  if (globalThis.__bbRefs) for (const [k, v] of globalThis.__bbRefs) rev.set(v, k);
  const out = [];
  const visit = (root) => {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (w.nextNode() && out.length < limit) {
      const n = w.currentNode;
      if (!n.nodeValue.toLowerCase().includes(needle)) continue;
      const el = n.parentElement;
      if (!el || /^(script|style|noscript|template)$/i.test(el.tagName)) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none" || parseFloat(cs.opacity) === 0) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      let ref = null;
      for (let q = el; q; q = q.parentElement || (q.getRootNode() && q.getRootNode().host)) if (rev.has(q)) { ref = rev.get(q); break; }
      out.push({ text: n.nodeValue.replace(/\s+/g, " ").trim().slice(0, 80), rect: [Math.round(r.left + scrollX), Math.round(r.top + scrollY), Math.round(r.width), Math.round(r.height)], ref, tag: el.tagName.toLowerCase(), inView: r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth });
    }
    for (const e of root.querySelectorAll("*")) if (e.shadowRoot && out.length < limit) visit(e.shadowRoot);
  };
  visit(document.body);
  return { matches: out };
}

// ----- picture helpers (run in the page) -----
function pageInfoFn() {
  return { sh: document.documentElement.scrollHeight, ih: innerHeight, iw: innerWidth, sy: Math.round(scrollY) };
}
function scrollToFn(deny, y) {
  scrollTo({ top: y, behavior: "instant" });
  return { y: Math.round(scrollY) };
}
function hideFixedFn(deny, hide) {
  if (!hide) {
    document.querySelectorAll("[data-bb-hid]").forEach((e) => { e.style.removeProperty("visibility"); e.removeAttribute("data-bb-hid"); });
    return { ok: true };
  }
  for (const e of document.body.querySelectorAll("*")) {
    const p = getComputedStyle(e).position;
    if ((p === "fixed" || p === "sticky") && e.getBoundingClientRect().height > 0) { e.setAttribute("data-bb-hid", "1"); e.style.setProperty("visibility", "hidden", "important"); }
  }
  return { ok: true };
}
function rectFn(deny, ref) {
  const el = globalThis.__bbRefs && globalThis.__bbRefs.get(ref);
  if (!el || !el.isConnected) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  let hit = document.elementFromPoint(cx, cy);
  while (hit && hit.shadowRoot) { const i = hit.shadowRoot.elementFromPoint(cx, cy); if (!i || i === hit) break; hit = i; }
  const within = (a, b) => { for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true; return false; };
  const covered = !!hit && !within(el, hit) && !within(hit, el);
  const top = covered ? (hit.getAttribute("aria-label") || hit.innerText || hit.tagName).replace(/\s+/g, " ").trim().slice(0, 50) : "";
  return { x: r.left, y: r.top, w: r.width, h: r.height, iw: innerWidth, ih: innerHeight, covered, top };
}
// numbered boxes over the elements that are on screen (set-of-marks), removed again after the picture
function marksFn(deny, items) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return [];
  document.getElementById("__bb_marks")?.remove();
  const layer = document.createElement("div");
  layer.id = "__bb_marks";
  layer.style.cssText = "all:initial;position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647;";
  const done = [];
  for (const it of items) {
    const el = globalThis.__bbRefs && globalThis.__bbRefs.get(it.l);
    if (!el || !el.isConnected) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
    const box = document.createElement("div");
    box.style.cssText = `position:absolute;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;outline:2px solid #ff2d55;outline-offset:-1px;background:rgba(255,45,85,.08);`;
    const tag = document.createElement("div");
    tag.textContent = it.g;
    tag.style.cssText = `position:absolute;left:${r.left}px;top:${Math.max(0, r.top - 14)}px;background:#ff2d55;color:#fff;font:700 11px/14px Arial,sans-serif;padding:0 4px;border-radius:3px;`;
    layer.append(box, tag);
    done.push(it.g);
  }
  document.documentElement.append(layer);
  return done;
}
function clearMarksFn() {
  document.getElementById("__bb_marks")?.remove();
  return { ok: true };
}

// ----- how the page looks: structure, positions, fonts, colours, spacing -----
function layoutFn(deny, maxBlocks, scopeRef) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { error: "This page is on the blocked list." };
  let scope = document.body;
  if (scopeRef) {
    scope = globalThis.__bbRefs && globalThis.__bbRefs.get(scopeRef);
    if (!scope || !scope.isConnected) return { error: `Element ${scopeRef} was not found. Take a new snapshot first.` };
  }
  const clean = (s, n = 60) => (s || "").replace(/\s+/g, " ").trim().slice(0, n);
  // any CSS colour (rgb, hsl, oklch, color-mix...) -> #rrggbb, by letting the browser paint one pixel
  const px = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const cache = new Map();
  const hex = (c) => {
    if (!c || c === "transparent") return null;
    if (cache.has(c)) return cache.get(c);
    let out = null;
    const m = String(c).match(/^rgba?\(([^)]+)\)$/);
    if (m) {
      const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number);
      if ((p.length > 3 ? p[3] : 1) >= 0.05) out = "#" + p.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
    } else {
      px.clearRect(0, 0, 1, 1); px.fillStyle = "#000"; px.fillStyle = c; px.fillRect(0, 0, 1, 1);
      const d = px.getImageData(0, 0, 1, 1).data;
      if (d[3] >= 13) out = "#" + [d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, "0")).join("");
    }
    cache.set(c, out);
    return out;
  };
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return !(cs.visibility === "hidden" || cs.display === "none" || parseFloat(cs.opacity) === 0);
  };
  const rectOf = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left + scrollX), Math.round(r.top + scrollY), Math.round(r.width), Math.round(r.height)]; };
  const fam = (cs) => cs.fontFamily.split(",")[0].replace(/["']/g, "").trim();
  const px0 = (v) => Math.round(parseFloat(v) || 0);
  const vw = innerWidth, vh = innerHeight, vArea = vw * vh;
  const LAND = /^(header|nav|main|aside|footer|section|article|form|dialog|table|ul|ol|figure|details)$/;
  const LROLE = /^(banner|navigation|main|complementary|contentinfo|dialog|alertdialog|search|region|form|tablist|list|table|grid|toolbar|menu)$/;
  const spacing = new Map();
  const tally = (m, k, w = 1) => { if (k) m.set(k, (m.get(k) || 0) + w); };

  // the children of an element that are worth listing; plain wrappers are looked through
  function candidates(el, parentRect, hops, out) {
    const tp = el.tagName ? el.tagName.toLowerCase() : "";
    let list = (el.shadowRoot || el).children;
    if (tp === "slot") { const a = el.assignedElements({ flatten: true }); list = a.length ? a : el.children; }
    for (const ch of list) {
      const tag = ch.tagName.toLowerCase();
      if (/^(script|style|link|meta|noscript|svg|path|br|template)$/.test(tag)) continue;
      if (tag === "slot") { if (hops < 30) candidates(ch, parentRect, hops + 1, out); continue; }
      const cs = getComputedStyle(ch);
      if (cs.display === "contents") { if (hops < 30) candidates(ch, parentRect, hops + 1, out); continue; }
      if (!vis(ch)) continue;
      const r = ch.getBoundingClientRect();
      const area = r.width * r.height;
      const role = ch.getAttribute("role") || "";
      const bg = hex(cs.backgroundColor);
      const boxed = !!bg || (parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== "none") || cs.boxShadow !== "none";
      const flexgrid = /flex|grid/.test(cs.display);
      const pinned = cs.position === "fixed" || cs.position === "sticky";
      const semantic = (LAND.test(tag) || LROLE.test(role)) && r.width >= 40 && r.height >= 12;
      const same = parentRect && Math.abs(r.width - parentRect[2]) <= 3 && Math.abs(r.height - parentRect[3]) <= 3;
      const meaningful = semantic || (r.width >= 24 && r.height >= 12 && (pinned || (!same && (area >= 0.025 * vArea || (boxed && area >= 3000) || (flexgrid && ch.children.length >= 2 && area >= 6000)))));
      if (meaningful) out.push({ ch, cs, r, area, bg, pinned, semantic });
      else if (hops < 30 && ch.children.length) candidates(ch, parentRect, hops + 1, out);
    }
  }

  const rootRect = rectOf(scope);
  const tree = { kids: [], el: scope, rect: rootRect, depth: 0 };
  const queue = [tree];
  let count = 0;
  while (queue.length && count < maxBlocks) {
    const cur = queue.shift();
    if (cur.depth >= 5) continue;
    const found = [];
    candidates(cur.el, cur.rect, 0, found);
    found.sort((a, b) => (b.semantic - a.semantic) || (b.pinned - a.pinned) || (b.area - a.area));
    for (const c of found.slice(0, 14)) {
      if (count >= maxBlocks) break;
      count++;
      const { ch, cs } = c;
      let how = "block";
      if (cs.display.includes("grid")) { const cols = cs.gridTemplateColumns.split(" ").filter((x) => x && x !== "none").length; how = `grid${cols ? " " + cols + " columns" : ""}`; }
      else if (cs.display.includes("flex")) how = "flex " + (cs.flexDirection.startsWith("column") ? "column" : "row") + (cs.flexWrap !== "nowrap" ? " wrap" : "");
      const head = ch.querySelector("h1,h2,h3,h4,h5,h6");
      const id = ch.id ? "#" + ch.id.slice(0, 24) : "";
      const cls = typeof ch.className === "string" && ch.className.trim() ? "." + ch.className.trim().split(/\s+/).slice(0, 2).map((x) => x.slice(0, 24)).join(".") : "";
      const pad = [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].map(px0);
      const gap = /flex|grid/.test(cs.display) ? px0(cs.rowGap) || px0(cs.columnGap) : 0;
      for (const v of [...pad, gap]) if (v > 0) tally(spacing, v);
      const node = {
        tag: ch.tagName.toLowerCase() + id + cls, role: ch.getAttribute("role") || undefined, rect: rectOf(ch), how,
        label: clean(ch.getAttribute("aria-label")) || (head ? clean(head.innerText) : "") || clean(ch.innerText, 40),
        pinned: c.pinned ? cs.position : undefined, bg: c.bg || undefined,
        pad: pad.some((v) => v) ? (pad.every((v) => v === pad[0]) ? String(pad[0]) : pad.join(" ")) : undefined,
        gap: gap || undefined, radius: px0(cs.borderTopLeftRadius) || undefined, shadow: cs.boxShadow !== "none" ? true : undefined,
        links: ch.querySelectorAll("a[href]").length, buttons: ch.querySelectorAll("button,[role=button],input[type=submit]").length,
        fields: ch.querySelectorAll("input:not([type=hidden]),select,textarea").length, images: ch.querySelectorAll("img,picture,video,canvas").length,
        kids: [], el: ch, depth: cur.depth + 1,
      };
      cur.kids.push(node);
      queue.push(node);
    }
    // reading order = how a person scans it: top to bottom, left to right
    cur.kids.sort((a, b) => (Math.abs(a.rect[1] - b.rect[1]) < 12 ? a.rect[0] - b.rect[0] : a.rect[1] - b.rect[1]));
  }
  const strip = (n) => { delete n.el; delete n.depth; n.kids.forEach(strip); return n; };
  const blocks = tree.kids.map(strip);

  const headings = [];
  for (const h of scope.querySelectorAll("h1,h2,h3,h4,h5,h6,[role=heading]")) {
    if (headings.length >= 40) break;
    if (!vis(h)) continue;
    const cs = getComputedStyle(h);
    headings.push({ level: Number(h.tagName[1]) || Number(h.getAttribute("aria-level")) || 2, text: clean(h.innerText, 80), rect: rectOf(h), size: cs.fontSize, weight: cs.fontWeight, color: hex(cs.color), font: fam(cs) });
  }
  const images = [];
  for (const im of scope.querySelectorAll("img,video,canvas,svg")) {
    if (images.length >= 30) break;
    const r = im.getBoundingClientRect();
    const isSvg = im.tagName.toLowerCase() === "svg";
    if (r.width < (isSvg ? 48 : 24) || r.height < (isSvg ? 48 : 24) || !vis(im)) continue;
    let src = "";
    try { const u = new URL(im.currentSrc || im.src || "", location.href); src = u.protocol === "data:" ? "data:" : u.host + u.pathname.slice(0, 40); } catch { /* ignore */ }
    images.push({ kind: im.tagName.toLowerCase(), rect: rectOf(im), alt: clean(im.getAttribute("alt") || im.getAttribute("aria-label"), 60), src });
  }
  const frames = [];
  for (const f of scope.querySelectorAll("iframe")) {
    if (frames.length >= 10 || !vis(f)) continue;
    let src = "";
    try { const u = new URL(f.src, location.href); src = u.host + u.pathname.slice(0, 40); } catch { /* ignore */ }
    frames.push({ rect: rectOf(f), src });
  }

  // text styles, colours, radii, shadows: counted by how much text or how many elements use them
  const fonts = new Map(), sizes = new Map(), weights = new Map(), colors = new Map(), radii = new Map(), accents = new Map(), shadows = new Map(), borders = new Map();
  const styles = new Map();
  const grey = (h) => { const v = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)); return Math.max(...v) - Math.min(...v) < 24; };
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
  let seen = 0;
  while (walker.nextNode() && seen < 2500) {
    const el = walker.currentNode;
    if (!vis(el)) continue;
    seen++;
    const cs = getComputedStyle(el);
    let len = 0, sample = "";
    for (const nd of el.childNodes) if (nd.nodeType === 3) { const t = nd.nodeValue.trim(); len += t.length; if (!sample) sample = t; }
    if (len > 0) {
      const col = hex(cs.color);
      tally(fonts, fam(cs), len); tally(sizes, cs.fontSize, len); tally(weights, cs.fontWeight, len); tally(colors, col, len);
      const key = [fam(cs), cs.fontSize, cs.fontWeight, cs.lineHeight, col, cs.letterSpacing === "normal" ? "" : cs.letterSpacing].join("|");
      const cur = styles.get(key) || { font: fam(cs), size: cs.fontSize, weight: cs.fontWeight, lineHeight: cs.lineHeight, color: col, letterSpacing: cs.letterSpacing === "normal" ? "" : cs.letterSpacing, len: 0, sample: clean(sample, 36) };
      cur.len += len; styles.set(key, cur);
    }
    const bg = hex(cs.backgroundColor);
    const bw = parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== "none";
    if ((bg || bw) && parseFloat(cs.borderTopLeftRadius) > 0) tally(radii, cs.borderTopLeftRadius);
    if (cs.boxShadow !== "none") tally(shadows, cs.boxShadow.replace(/rgba?\([^)]*\)/g, (c) => hex(c) || c).slice(0, 90));
    if (bw) tally(borders, `${px0(cs.borderTopWidth)}px ${cs.borderTopStyle} ${hex(cs.borderTopColor) || ""}`);
    if (/^(a|button)$/.test(el.tagName.toLowerCase()) || el.getAttribute("role") === "button") {
      for (const c of [bg, hex(cs.color)]) if (c && !grey(c)) tally(accents, c);
    }
  }
  const top = (m, n) => { const tot = [...m.values()].reduce((a, b) => a + b, 0) || 1; return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ value: k, share: Math.round((v / tot) * 100) })); };

  // what is really visible: sample a grid of points and find the background that paints each one
  const deep = (x, y) => { let e = document.elementFromPoint(x, y); while (e && e.shadowRoot) { const i = e.shadowRoot.elementFromPoint(x, y); if (!i || i === e) break; e = i; } return e; };
  const bgSeen = new Map(), media = new Map();
  let samples = 0;
  for (let gy = 0; gy < 10; gy++) for (let gx = 0; gx < 16; gx++) {
    const e = deep((gx + 0.5) * vw / 16, (gy + 0.5) * vh / 10);
    if (!e) continue;
    samples++;
    const kind = e.tagName.toLowerCase();
    if (/^(canvas|video|img|picture|svg)$/.test(kind)) { tally(media, kind); continue; }
    let c = null, image = false;
    for (let n = e; n && n.nodeType === 1; n = n.parentElement || (n.getRootNode() && n.getRootNode().host)) {
      const s = getComputedStyle(n);
      c = hex(s.backgroundColor);
      if (s.backgroundImage !== "none") image = true;
      if (c || image) break;
    }
    tally(bgSeen, image && !c ? "(image or gradient)" : c || "#ffffff (browser default)");
  }
  const pct = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ value: k, share: Math.round((v / Math.max(1, samples)) * 100) }));
  const bcs = getComputedStyle(document.body);
  const visibleBg = pct(bgSeen);
  const styleList = [...styles.values()].sort((a, b) => b.len - a.len).slice(0, 10);
  return {
    url: location.href, title: document.title, scope: scopeRef || null,
    viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
    page: { w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight },
    scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
    blocks, headings, images, frames,
    design: {
      pageBackground: (visibleBg[0] && visibleBg[0].value) || "#ffffff",
      visibleBackgrounds: visibleBg.slice(0, 5),
      media: pct(media),
      bodyText: { font: fam(bcs), size: bcs.fontSize, lineHeight: bcs.lineHeight, color: hex(bcs.color) },
      fonts: top(fonts, 4), sizes: top(sizes, 7), weights: top(weights, 4), textColors: top(colors, 6),
      textStyles: styleList, accents: top(accents, 4), radii: top(radii, 4), shadows: top(shadows, 3), borders: top(borders, 4),
      spacing: top(spacing, 8),
      darkScheme: matchMedia("(prefers-color-scheme: dark)").matches,
    },
    truncated: count >= maxBlocks,
  };
}

// every style of ONE element that a designer needs, by ref or by page position
function inspectFn(deny, ref, px, py) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { error: "This frame is on the blocked list." };
  let el;
  if (ref) {
    el = globalThis.__bbRefs && globalThis.__bbRefs.get(ref);
    if (!el || !el.isConnected) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
  } else {
    const x = px - scrollX, y = py - scrollY;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return { error: "That position is not in the visible part of the page. Scroll there first (browser_scroll) or use a ref." };
    el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) { const i = el.shadowRoot.elementFromPoint(x, y); if (!i || i === el) break; el = i; }
    if (!el) return { error: "Nothing at that position." };
  }
  const cv = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const cache = new Map();
  const hex = (c) => {
    if (!c || c === "transparent") return null;
    if (cache.has(c)) return cache.get(c);
    cv.clearRect(0, 0, 1, 1); cv.fillStyle = "#000"; cv.fillStyle = c; cv.fillRect(0, 0, 1, 1);
    const d = cv.getImageData(0, 0, 1, 1).data;
    const out = d[3] < 13 ? null : "#" + [d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, "0")).join("") + (d[3] < 255 ? ` @${Math.round((d[3] / 255) * 100)}%` : "");
    cache.set(c, out);
    return out;
  };
  const rc = (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.left + scrollX), Math.round(r.top + scrollY), Math.round(r.width * 10) / 10, Math.round(r.height * 10) / 10]; };
  const clean = (s, n = 80) => (s || "").replace(/\s+/g, " ").trim().slice(0, n);
  const sides = (cs, p, suf = "") => [cs[p + "Top" + suf], cs[p + "Right" + suf], cs[p + "Bottom" + suf], cs[p + "Left" + suf]].map((v) => Math.round((parseFloat(v) || 0) * 10) / 10);
  const describe = (e) => {
    const cs = getComputedStyle(e);
    const o = { tag: e.tagName.toLowerCase() + (e.id ? "#" + e.id.slice(0, 24) : "") + (typeof e.className === "string" && e.className.trim() ? "." + e.className.trim().split(/\s+/).slice(0, 2).join(".") : ""), rect: rc(e) };
    o.display = cs.display + (cs.position !== "static" ? `, ${cs.position}` : "");
    if (/flex/.test(cs.display)) o.flex = `${cs.flexDirection}${cs.flexWrap !== "nowrap" ? " " + cs.flexWrap : ""}, align ${cs.alignItems}, justify ${cs.justifyContent}, gap ${cs.rowGap}/${cs.columnGap}`;
    if (/grid/.test(cs.display)) o.grid = `columns ${cs.gridTemplateColumns}, rows ${cs.gridTemplateRows}, gap ${cs.rowGap}/${cs.columnGap}`;
    return { o, cs };
  };
  const { o: me, cs } = describe(el);
  me.text = clean(el.innerText, 100);
  me.font = { family: cs.fontFamily.slice(0, 80), size: cs.fontSize, weight: cs.fontWeight, style: cs.fontStyle, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing, align: cs.textAlign, transform: cs.textTransform, decoration: cs.textDecorationLine, color: hex(cs.color) };
  me.background = { color: hex(cs.backgroundColor), image: cs.backgroundImage !== "none" ? cs.backgroundImage.slice(0, 120) : null };
  me.border = parseFloat(cs.borderTopWidth) || parseFloat(cs.borderRightWidth) || parseFloat(cs.borderBottomWidth) || parseFloat(cs.borderLeftWidth)
    ? { width: sides(cs, "border", "Width"), style: cs.borderTopStyle, color: hex(cs.borderTopColor) } : null;
  me.radius = ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius"].map((k) => cs[k]);
  me.padding = sides(cs, "padding");
  me.margin = sides(cs, "margin");
  me.shadow = cs.boxShadow !== "none" ? cs.boxShadow.replace(/rgba?\([^)]*\)/g, (c) => hex(c) || c).slice(0, 160) : null;
  me.opacity = Number(cs.opacity) !== 1 ? Number(cs.opacity) : null;
  me.overflow = cs.overflow !== "visible" ? cs.overflow : null;
  me.zIndex = cs.zIndex !== "auto" ? cs.zIndex : null;
  me.transform = cs.transform !== "none" ? cs.transform.slice(0, 80) : null;
  me.filter = cs.filter !== "none" ? cs.filter.slice(0, 80) : (cs.backdropFilter && cs.backdropFilter !== "none" ? "backdrop " + cs.backdropFilter.slice(0, 80) : null);
  // spacing between this element's visible children, measured on screen
  const kids = Array.from(el.children).filter((k) => { const r = k.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(k).display !== "none"; }).slice(0, 12);
  me.children = kids.length;
  if (kids.length > 1) {
    const rs = kids.map((k) => k.getBoundingClientRect());
    const vert = rs.every((r, i) => i === 0 || r.top >= rs[i - 1].bottom - 1);
    me.childGaps = rs.slice(1).map((r, i) => Math.round((vert ? r.top - rs[i].bottom : r.left - rs[i].right) * 10) / 10);
    me.childDirection = vert ? "stacked" : "side by side";
  }
  const parents = [];
  for (let p = el.parentElement, n = 0; p && p !== document.documentElement && n < 3; p = p.parentElement, n++) {
    const { o, cs: pc } = describe(p);
    o.background = hex(pc.backgroundColor); o.padding = sides(pc, "padding");
    parents.push(o);
  }
  me.parents = parents;
  return me;
}

// ---------- messages from the popup (our own pages only) ----------
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !String(sender.url || "").startsWith(chrome.runtime.getURL(""))) return false; // our own pages only
  (async () => {
    if (msg.cmd === "share") {
      const tab = await chrome.tabs.get(msg.tabId);
      const url = tab.url || "";
      const { deny } = await getLocal();
      if (!isWeb(url)) return reply({ ok: false, error: "Only normal web pages (http or https) can be shared." });
      if (isDenied(hostOf(url), deny)) return reply({ ok: false, error: `${hostOf(url)} is on your blocked list.` });
      const shared = await getShared(); shared[msg.tabId] = true; await setShared(shared);
      await addLog("share", hostOf(url));
      reply({ ok: true });
    } else if (msg.cmd === "unshare") {
      const shared = await getShared(); delete shared[msg.tabId]; await setShared(shared);
      await addLog("unshare");
      reply({ ok: true });
    } else if (msg.cmd === "unshareAll") {
      await setShared({}); await addLog("unshare all"); reply({ ok: true });
    } else if (msg.cmd === "confirmAnswer") {
      const a = pendingAsk.get(msg.rid);
      if (a && ["once", "site", "deny"].includes(msg.answer)) { a.finish(msg.answer); reply({ ok: true }); } else reply({ ok: false, error: "expired" });
    } else if (msg.cmd === "reconnect") {
      disconnect(); await connect(); reply({ ok: true });
    } else reply({ ok: false });
  })().catch((e) => reply({ ok: false, error: e.message }));
  return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.enabled || changes.token || changes.port)) { disconnect(); connect(); }
  if (area === "local" && changes.powers) {
    const now = changes.powers.newValue || {};
    if (!now.devtools) for (const id of [...caps.keys()]) dbgDone(id, "devtools");
    if (!now.realInput) for (const [id, st] of dbgState) if (st.reasons.has("input")) dbgDone(id, "input");
  }
});

// Stop sharing when a tab closes, or when it lands on a blocked site.
chrome.tabs.onRemoved.addListener(async (id) => {
  dbgState.delete(id); caps.delete(id);
  const shared = await getShared();
  if (shared[id]) { delete shared[id]; await setShared(shared); }
});
chrome.tabs.onUpdated.addListener(async (id, info, tab) => {
  if (!info.url && info.status !== "complete") return;
  const shared = await getShared();
  if (!shared[id]) return;
  const { deny } = await getLocal();
  if (!isWeb(tab.url) || isDenied(hostOf(tab.url), deny)) { delete shared[id]; await setShared(shared); }
  else refreshBadges();
});

chrome.alarms.create("reconnect", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "reconnect") connect(); });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
