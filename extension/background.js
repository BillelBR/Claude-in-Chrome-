// Browser Bridge for Claude: service worker.
//
// It connects to a server on 127.0.0.1 (started by Claude Code / Claude Desktop) and runs commands
// ONLY on tabs the user has shared by hand, and never on sites in the blocked list.
// No data is sent anywhere except to that local server. See SECURITY.md.

const VERSION = chrome.runtime.getManifest().version;
import { DEFAULT_PORT, DEFAULT_DENY } from "./defaults.js";

// ---------- storage helpers ----------
const getLocal = async () => {
  const s = await chrome.storage.local.get({ enabled: false, port: DEFAULT_PORT, token: "", deny: DEFAULT_DENY });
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
function isDenied(host, deny) {
  return deny.some((p) => {
    p = String(p).trim().toLowerCase();
    if (!p) return false;
    if (p.startsWith("*.")) { const b = p.slice(2); return host === b || host.endsWith("." + b); }
    return host === p;
  });
}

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

async function inPage(tabId, func, args = []) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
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
      await chrome.tabs.update(tab.id, { active: true });
      await sleep(120);
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 70 });
      await addLog(method, hostOf(tab.url));
      return { data: dataUrl.split(",")[1] };
    }
    case "page.snapshot": {
      const tab = await guard(p.tabId);
      const r = await inPage(tab.id, snapshotFn, [250, 6000]);
      await addLog(method, hostOf(tab.url));
      return r;
    }
    case "page.click": {
      const tab = await guard(p.tabId);
      const r = await inPage(tab.id, clickFn, [String(p.ref)]);
      await addLog(method, hostOf(tab.url));
      return { message: await settle(tab.id, r.message) };
    }
    case "page.type": {
      const tab = await guard(p.tabId);
      const r = await inPage(tab.id, typeFn, [String(p.ref), String(p.text), !!p.submit, p.clear !== false]);
      await addLog(method, hostOf(tab.url)); // the text typed is never logged
      return { message: await settle(tab.id, r.message) };
    }
    case "page.key": {
      const tab = await guard(p.tabId);
      const r = await inPage(tab.id, keyFn, [String(p.key)]);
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
          const found = await inPage(tab.id, (t) => ({ found: document.body.innerText.includes(t) }), [String(p.text)]);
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

// ---------- functions that run INSIDE the page (must be self-contained) ----------
function snapshotFn(maxEls, maxText) {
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
    const item = { ref, role: roleOf(el), name: nameOf(el) };
    if (tag === "input" || tag === "textarea" || tag === "select") {
      if (type) item.type = type;
      if (type !== "password") {
        item.value = tag === "select" ? clean(el.options[el.selectedIndex]?.text || "") : clean(el.value);
      }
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
    elements: out, moreElements: more,
    text: text.slice(0, maxText), textTruncated: text.length > maxText,
  };
}

function clickFn(ref) {
  const el = document.querySelector(`[data-bb-ref="${ref}"]`);
  if (!el) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
  if (el.disabled) return { error: `Element ${ref} is disabled.` };
  el.scrollIntoView({ block: "center", inline: "center" });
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

function typeFn(ref, text, submit, clear) {
  const el = document.querySelector(`[data-bb-ref="${ref}"]`);
  if (!el) return { error: `Element ${ref} was not found. Take a new snapshot first.` };
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute("type") || "text").toLowerCase();
  if (tag === "input" && type === "password") return { error: "This is a password field. For safety, Claude does not type passwords: ask the user to type it." };
  if (tag === "input" && ["checkbox", "radio", "file", "button", "submit", "reset", "image", "range", "color"].includes(type)) return { error: `A ${type} input cannot be typed into. Use browser_click.` };
  el.scrollIntoView({ block: "center" });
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

function keyFn(key) {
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
      if (step) scrollBy(0, step);
      if (k === "Home") scrollTo(0, 0);
      if (k === "End") scrollTo(0, document.documentElement.scrollHeight);
    }
  }
  return { message: `Pressed ${key}.` };
}

function scrollFn(direction, amount) {
  const page = amount || Math.round(innerHeight * 0.85);
  if (direction === "top") scrollTo({ top: 0 });
  else if (direction === "bottom") scrollTo({ top: document.documentElement.scrollHeight });
  else scrollBy({ top: direction === "down" ? page : -page });
  return { message: `Scrolled ${direction}. Now at ${Math.round(scrollY)}px of ${document.documentElement.scrollHeight}px.` };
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
