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
  const s = await chrome.storage.local.get({ enabled: false, port: DEFAULT_PORT, token: "", denyOff: [], denyCustom: [] });
  s.deny = effectiveDeny(s.denyOff, s.denyCustom);
  return s;
};
const getSession = async (key, fallback) => {
  const v = await chrome.storage.session.get({ [key]: fallback });
  return v[key];
};
const setSession = (key, value) => chrome.storage.session.set({ [key]: value });

const getShared = () => getSession("shared", {});
async function setShared(map) {
  await setSession("shared", map);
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
async function settle(tabId, base) {
  await sleep(350);
  let t = await chrome.tabs.get(tabId).catch(() => null);
  if (!t) return base;
  if (t.status === "loading") t = await waitLoaded(tabId, 10000);
  const { deny } = await getLocal();
  if (isDenied(hostOf(t.url), deny)) {
    const shared = await getShared(); delete shared[tabId]; await setShared(shared);
    return `${base}\nThe page moved to ${hostOf(t.url)}, which is on the blocked list, so sharing of this tab was stopped.`;
  }
  return base;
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
async function takeSnapshot(tab) {
  const { deny } = await getLocal();
  const results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: snapshotFn, args: [deny] });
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
async function encodeJpeg(canvas, quality = 0.72) {
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
// Cut a region out of a bitmap or canvas, shrink it to at most maxW wide, return a JPEG.
async function jpegOf(src, sx, sy, sw, sh, maxW = 1500) {
  const k = Math.min(1, maxW / sw);
  const w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, w, h);
  g.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
  return { data: await encodeJpeg(c), width: w, height: h };
}
async function toFront(tab) { await chrome.tabs.update(tab.id, { active: true }); await sleep(150); }

async function shotVisible(tab) {
  await toFront(tab);
  const bmp = await capture(tab);
  return jpegOf(bmp, 0, 0, bmp.width, bmp.height);
}

async function shotFull(tab) {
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
  const out = await jpegOf(canvas, 0, 0, canvas.width, H, 1400);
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
      const modes = [p.fullPage, p.ref, p.annotate].filter(Boolean).length;
      if (modes > 1) throw new Error("Use only one of fullPage, ref and annotate.");
      const r = p.fullPage ? await shotFull(tab) : p.ref ? await shotRef(tab, String(p.ref)) : p.annotate ? await shotAnnotated(tab) : await shotVisible(tab);
      await addLog(method + (p.fullPage ? " (full page)" : p.ref ? " (element)" : p.annotate ? " (marked)" : ""), hostOf(tab.url));
      return r;
    }
    case "page.snapshot": {
      const tab = await guard(p.tabId);
      const r = await takeSnapshot(tab);
      await addLog(method, hostOf(tab.url));
      return r;
    }
    case "page.layout": {
      const tab = await guard(p.tabId);
      const r = await inPage(tab.id, layoutFn, [90]);
      await addLog(method, hostOf(tab.url));
      return r;
    }
    case "page.click": {
      const tab = await guard(p.tabId);
      const { f, l } = await resolveRef(tab.id, String(p.ref));
      const r = await inPage(tab.id, clickFn, [l], f);
      await setLastFrame(tab.id, f);
      await addLog(method, hostOf(tab.url));
      return { message: await settle(tab.id, r.message) };
    }
    case "page.type": {
      const tab = await guard(p.tabId);
      const { f, l } = await resolveRef(tab.id, String(p.ref));
      const r = await inPage(tab.id, typeFn, [l, String(p.text), !!p.submit, p.clear !== false], f);
      await setLastFrame(tab.id, f);
      await addLog(method, hostOf(tab.url)); // the text typed is never logged
      return { message: await settle(tab.id, r.message) };
    }
    case "page.key": {
      const tab = await guard(p.tabId);
      let f = await lastFrame(tab.id);
      let r;
      try { r = await inPage(tab.id, keyFn, [String(p.key)], f); }
      catch (e) { if (f === 0) throw e; f = 0; r = await inPage(tab.id, keyFn, [String(p.key)], 0); }
      await addLog(method, hostOf(tab.url));
      return { message: await settle(tab.id, r.message) };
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

function snapshotFn(deny) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { skipped: "blocked" };
  if (!/^https?:$/.test(location.protocol)) return { skipped: "not-web" };
  const isTop = window === window.top;
  if (!isTop && (innerWidth < 24 || innerHeight < 24)) return { skipped: "tiny" };
  const maxEls = isTop ? 250 : 60, maxText = isTop ? 6000 : 1500;

  document.querySelectorAll("[data-bb-ref]").forEach((e) => e.removeAttribute("data-bb-ref"));
  const SEL = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=switch],[role=combobox],[role=textbox],[role=option],[contenteditable=""],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"])';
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
    for (let p = el; p && p !== document.body; p = p.parentElement) {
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
  for (const el of document.querySelectorAll(SEL)) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (tag === "input" && type === "hidden") continue;
    if (!visible(el)) continue;
    const generic = !/^(a|button|input|select|textarea|summary)$/.test(tag) && !el.getAttribute("role");
    if (generic && el.querySelector("a[href],button,input,select,textarea")) continue;
    if (out.length >= maxEls) { more++; continue; }
    const ref = "e" + (++n);
    el.setAttribute("data-bb-ref", ref);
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
  const raw = (document.body && document.body.innerText) || "";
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
  const el = document.querySelector(`[data-bb-ref="${ref}"]`);
  if (!el) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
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
  const el = document.querySelector(`[data-bb-ref="${ref}"]`);
  if (!el) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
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
  const el = document.querySelector(`[data-bb-ref="${ref}"]`);
  if (!el) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height, iw: innerWidth, ih: innerHeight };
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
    const el = document.querySelector(`[data-bb-ref="${it.l}"]`);
    if (!el) continue;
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

// ----- how the page looks: structure, positions, fonts and colours -----
function layoutFn(deny, maxBlocks) {
  const host = location.hostname.toLowerCase();
  if (deny.some((p) => { p = String(p).trim().toLowerCase(); return p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p; })) return { error: "This page is on the blocked list." };
  const clean = (s, n = 60) => (s || "").replace(/\s+/g, " ").trim().slice(0, n);
  const hex = (c) => {
    const m = String(c).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number);
    if ((p.length > 3 ? p[3] : 1) === 0) return null;
    return "#" + p.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
  };
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return !(cs.visibility === "hidden" || cs.display === "none" || parseFloat(cs.opacity) === 0);
  };
  const rect = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left + scrollX), Math.round(r.top + scrollY), Math.round(r.width), Math.round(r.height)]; };
  const LAND = /^(header|nav|main|aside|footer|section|article|form|dialog|table|ul|ol|figure|details)$/;
  const LROLE = /^(banner|navigation|main|complementary|contentinfo|dialog|alertdialog|search|region|form|tablist|list|table|grid|toolbar|menu)$/;
  let count = 0;

  function build(parent, depth, hops) {
    const kids = [];
    if (depth > 6 || hops > 40) return kids;
    for (const ch of parent.children) {
      if (count >= maxBlocks) break;
      const tag = ch.tagName.toLowerCase();
      if (/^(script|style|link|meta|noscript|svg|path|br|template)$/.test(tag)) continue;
      if (!vis(ch)) continue;
      const cs = getComputedStyle(ch);
      const r = ch.getBoundingClientRect();
      const role = ch.getAttribute("role") || "";
      const bg = hex(cs.backgroundColor);
      const boxed = !!bg || (parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== "none") || cs.boxShadow !== "none";
      const flexgrid = /flex|grid/.test(cs.display);
      const pinned = cs.position === "fixed" || cs.position === "sticky";
      const big = r.width >= 80 && r.height >= 32;
      const semantic = (LAND.test(tag) || LROLE.test(role)) && r.width >= 40 && r.height >= 12;
      const keep = semantic || (big && (pinned || (flexgrid && ch.children.length >= 2) || (boxed && ch.children.length >= 1 && r.height >= 40)));
      if (!keep) { kids.push(...build(ch, depth, hops + 1)); continue; }
      count++;
      let how = "block";
      if (cs.display.includes("grid")) { const cols = cs.gridTemplateColumns.split(" ").filter((x) => x && x !== "none").length; how = `grid${cols ? " " + cols + " columns" : ""}`; }
      else if (cs.display.includes("flex")) how = "flex " + (cs.flexDirection.startsWith("column") ? "column" : "row") + (cs.flexWrap !== "nowrap" ? " wrap" : "");
      const head = ch.querySelector("h1,h2,h3,h4,h5,h6");
      const id = ch.id ? "#" + ch.id.slice(0, 24) : "";
      const cls = typeof ch.className === "string" && ch.className.trim() ? "." + ch.className.trim().split(/\s+/).slice(0, 2).map((c) => c.slice(0, 24)).join(".") : "";
      const node = {
        tag: tag + id + cls, role: role || undefined, rect: rect(ch), how,
        label: clean(ch.getAttribute("aria-label")) || (head ? clean(head.innerText) : "") || clean(ch.innerText, 40),
        pinned: pinned ? cs.position : undefined, bg: bg || undefined,
        links: ch.querySelectorAll("a[href]").length, buttons: ch.querySelectorAll("button,[role=button],input[type=submit]").length,
        fields: ch.querySelectorAll("input:not([type=hidden]),select,textarea").length, images: ch.querySelectorAll("img,picture,video,canvas").length,
        kids: [],
      };
      node.kids = build(ch, depth + 1, 0);
      kids.push(node);
    }
    // reading order = how a person scans it: top to bottom, left to right
    kids.sort((a, b) => (Math.abs(a.rect[1] - b.rect[1]) < 12 ? a.rect[0] - b.rect[0] : a.rect[1] - b.rect[1]));
    return kids;
  }
  const blocks = build(document.body, 0, 0);

  const headings = [];
  for (const h of document.querySelectorAll("h1,h2,h3,h4,h5,h6,[role=heading]")) {
    if (headings.length >= 40) break;
    if (!vis(h)) continue;
    const cs = getComputedStyle(h);
    headings.push({ level: Number(h.tagName[1]) || Number(h.getAttribute("aria-level")) || 2, text: clean(h.innerText, 80), rect: rect(h), size: cs.fontSize, weight: cs.fontWeight, color: hex(cs.color), font: cs.fontFamily.split(",")[0].replace(/["']/g, "").trim() });
  }
  const images = [];
  for (const im of document.querySelectorAll("img,video,canvas,svg")) {
    if (images.length >= 30) break;
    const r = im.getBoundingClientRect();
    const isSvg = im.tagName.toLowerCase() === "svg";
    if (r.width < (isSvg ? 48 : 24) || r.height < (isSvg ? 48 : 24) || !vis(im)) continue;
    let src = "";
    try { const u = new URL(im.currentSrc || im.src || "", location.href); src = u.protocol === "data:" ? "data:" : u.host + u.pathname.slice(0, 40); } catch { /* ignore */ }
    images.push({ kind: im.tagName.toLowerCase(), rect: rect(im), alt: clean(im.getAttribute("alt") || im.getAttribute("aria-label"), 60), src });
  }
  const frames = [];
  for (const f of document.querySelectorAll("iframe")) {
    if (frames.length >= 10 || !vis(f)) continue;
    let src = "";
    try { const u = new URL(f.src, location.href); src = u.host + u.pathname.slice(0, 40); } catch { /* ignore */ }
    frames.push({ rect: rect(f), src });
  }

  // fonts, sizes, colours: counted by how much text uses them (or how much area, for backgrounds)
  const add = (m, k, w) => { if (k) m.set(k, (m.get(k) || 0) + w); };
  const fonts = new Map(), sizes = new Map(), colors = new Map(), bgs = new Map(), radii = new Map(), accents = new Map();
  const grey = (h) => { const v = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)); return Math.max(...v) - Math.min(...v) < 24; };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
  let seen = 0;
  while (walker.nextNode() && seen < 2500) {
    const el = walker.currentNode;
    if (!vis(el)) continue;
    seen++;
    const cs = getComputedStyle(el);
    let len = 0;
    for (const nd of el.childNodes) if (nd.nodeType === 3) len += nd.nodeValue.trim().length;
    if (len > 0) { add(fonts, cs.fontFamily.split(",")[0].replace(/["']/g, "").trim(), len); add(sizes, cs.fontSize, len); add(colors, hex(cs.color), len); }
    const bg = hex(cs.backgroundColor);
    const r = el.getBoundingClientRect();
    if (bg) add(bgs, bg, Math.min(r.width, innerWidth * 3) * Math.min(r.height, innerHeight * 6));
    if (bg && parseFloat(cs.borderTopLeftRadius) > 0) add(radii, cs.borderTopLeftRadius, 1);
    if (/^(a|button)$/.test(el.tagName.toLowerCase()) || el.getAttribute("role") === "button") {
      for (const c of [bg, hex(cs.color)]) if (c && !grey(c)) add(accents, c, 1);
    }
  }
  const top = (m, n) => { const tot = [...m.values()].reduce((a, b) => a + b, 0) || 1; return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ value: k, share: Math.round((v / tot) * 100) })); };
  const htmlBg = hex(getComputedStyle(document.documentElement).backgroundColor), bodyBg = hex(getComputedStyle(document.body).backgroundColor);
  const bcs = getComputedStyle(document.body);
  return {
    url: location.href, title: document.title,
    viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
    page: { w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight },
    scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
    blocks, headings, images, frames,
    design: {
      pageBackground: bodyBg || htmlBg || "#ffffff",
      bodyText: { font: bcs.fontFamily.split(",")[0].replace(/["']/g, "").trim(), size: bcs.fontSize, lineHeight: bcs.lineHeight, color: hex(bcs.color) },
      fonts: top(fonts, 4), sizes: top(sizes, 7), textColors: top(colors, 5), backgrounds: top(bgs, 5), accents: top(accents, 4), radii: top(radii, 4),
      darkScheme: matchMedia("(prefers-color-scheme: dark)").matches,
    },
    truncated: count >= maxBlocks,
  };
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
    } else if (msg.cmd === "reconnect") {
      disconnect(); await connect(); reply({ ok: true });
    } else reply({ ok: false });
  })().catch((e) => reply({ ok: false, error: e.message }));
  return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.enabled || changes.token || changes.port)) { disconnect(); connect(); }
});

// Stop sharing when a tab closes, or when it lands on a blocked site.
chrome.tabs.onRemoved.addListener(async (id) => {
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
