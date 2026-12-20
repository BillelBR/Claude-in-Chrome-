// End-to-end test: real Chromium + the real extension + the real MCP server driven by an MCP client.
// Run:  npm test   (from the repo root; needs `npx playwright install chromium` once)
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const require = createRequire(process.env.PW_FROM || path.join(root, "package.json"));
const { chromium } = require("playwright");

let failed = 0;
const check = (name, cond, extra = "") => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  " + extra}`); if (!cond) failed++; };

// ---- a tiny test website ----
const PAGE = (port) => `<!doctype html><title>Bridge test</title><body style="margin:0">
<header style="background:#211d1d;color:#fff;padding:12px"><a href="#top" style="color:#f0f879">Home</a></header>
<nav><a href="/second">Go second</a></nav>
<main>
<h1>Hello bridge</h1>
<form id=f onsubmit="event.preventDefault();document.getElementById('out').textContent='Sent: '+document.getElementById('q').value+' / '+document.getElementById('c').value">
 <label for=q>Search</label><input id=q name=q placeholder="Type here">
 <label for=c>Colour</label><select id=c><option>red</option><option>blue</option></select>
 <label for=pw>Password</label><input id=pw type=password>
 <button type=submit>Send</button>
</form>
<button id=b onclick="document.getElementById('out').textContent='Clicked!'">Click me</button>
<p id=out>nothing yet</p>
<label for=cc>Card number</label><input id=cc autocomplete="cc-number" placeholder="Card number">
<label for=ti>Trusted input</label><input id=ti>
<button id=rb>Real btn</button><p id=out2></p>
<a href="/second" target="_blank">Open new</a> <a href="/file.txt">Get file</a>
<label for=up>Upload</label><input type=file id=up><p id=upout></p>
<x-card></x-card>
<script>
console.log("early log");
rb.addEventListener("click", (e) => { out2.textContent = "trusted=" + e.isTrusted; });
rb.addEventListener("dblclick", () => { out2.textContent += " dbl"; });
window.__ev = [];
ti.addEventListener("keydown", (e) => __ev.push("kd:" + e.isTrusted));
ti.addEventListener("input", (e) => __ev.push("in:" + e.isTrusted));
up.addEventListener("change", async () => { const f = up.files[0]; upout.textContent = f.name + ":" + f.size + ":" + (await f.text()); });
customElements.define("x-card", class extends HTMLElement {
  constructor() { super(); const r = this.attachShadow({ mode: "open" });
    r.innerHTML = "<h3>Shadow title</h3><input placeholder='Shadow input'><button id=sb>Shadow go</button><p id=so></p>";
    r.getElementById("sb").onclick = () => { r.getElementById("so").textContent = "Shadow clicked: " + r.querySelector("input").value; }; }
});
</script>
<iframe src="http://localhost:${port}/frame" width=400 height=160 title="inner"></iframe>
</main>
<div style="height:3000px">tall</div>
<div style="position:fixed;bottom:0;left:0;right:0;height:40px;background:#f0f879">Fixed bar</div>`;
const DARK = `<!doctype html><title>Dark app</title><body style="margin:0"><div style="background:#2c2c2c;min-height:100vh;color:#fff;font-family:Arial">
<header style="display:flex;gap:24px;padding:12px 20px;background:#1c1c1c"><b>Logo</b><a href="#" style="color:#7cc4f8">Docs</a><a href="#" style="color:#7cc4f8">Pricing</a></header>
<div style="display:flex;gap:20px;padding:20px">
<aside style="width:240px;background:#383838;border-radius:8px;padding:12px"><h3 style="margin:0 0 8px">Layers</h3><p>one</p></aside>
<main style="flex:1">
<section id=card style="background:#fff;color:#111;border-radius:12px;padding:16px;box-shadow:0 4px 12px rgba(0,0,0,.25);width:360px">
<h2 style="margin:0 0 12px;font:700 24px/30px Georgia">Card title</h2>
<p style="margin:0 0 12px;font:400 14px/20px Arial">Body text of the card.</p>
<button style="padding:8px 16px;border-radius:6px;background:#ff8800;color:#000;border:0">Learn more</button>
</section>
<canvas id=cv width=300 height=120 style="display:block;margin-top:20px"></canvas>
</main></div></div>
<div style="padding:20px;color:#ccc">${"Long text for the reading limit. ".repeat(400)}</div>
<script>const c=document.getElementById("cv").getContext("2d");c.fillStyle="#ff8800";c.fillRect(0,0,300,120);c.fillStyle="#0066ff";c.fillRect(150,0,150,120);</script>`;
const FRAME = `<!doctype html><title>Inner</title><body><h2>Frame says hi</h2>
<label for=n>Inner name</label><input id=n>
<button onclick="document.getElementById('fout').textContent='Frame got: '+document.getElementById('n').value">Inner go</button><p id=fout></p>`;
const srv = http.createServer((req, res) => {
  if (req.url.startsWith("/api/data")) { res.setHeader("content-type", "application/json"); res.end('{"ok":true}'); return; }
  if (req.url.startsWith("/missing")) { res.statusCode = 404; res.end("nope"); return; }
  if (req.url.startsWith("/file.txt")) { res.setHeader("content-type", "text/plain"); res.setHeader("content-disposition", 'attachment; filename="hello.txt"'); res.end("hello from the server"); return; }
  res.setHeader("content-type", "text/html");
  if (req.url.startsWith("/dark")) { res.end(DARK); return; }
  res.end(req.url.startsWith("/second") ? "<title>Second page</title><h1>Second</h1>" : req.url.startsWith("/frame") ? FRAME : PAGE(srv.address().port));
}).listen(0, "127.0.0.1");
await new Promise((r) => srv.once("listening", r));
const base = `http://127.0.0.1:${srv.address().port}`;
const webPort = srv.address().port;

// ---- browser with the extension ----
const home = fs.mkdtempSync(path.join(os.tmpdir(), "bb-home-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bb-prof-"));
const extPath = path.join(root, "extension");
const ctx = await chromium.launchPersistentContext(profile, {
  headless: false,
  executablePath: process.env.PW_CHROMIUM || undefined,
  args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`, "--window-size=1100,800", "--host-resolver-rules=MAP accounts.google.com 127.0.0.1"],
});
let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker");
const extId = new URL(sw.url()).host;

// ---- MCP client starting our server (this is what Claude does) ----
const PORT = 20000 + Math.floor(Math.random() * 20000);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [process.env.BB_SERVER || path.join(root, "server", "src", "index.js"), "--port", String(PORT), "--extension-id", extId],
  env: { ...process.env, BROWSER_BRIDGE_HOME: home },
  stderr: "pipe",
});
const client = new Client({ name: "e2e", version: "0" });
await client.connect(transport);
const cfg = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { err: !!r.isError, text: (r.content.find((c) => c.type === "text") || {}).text || "", image: r.content.find((c) => c.type === "image") };
};

try {
  const tools = (await client.listTools()).tools.map((t) => t.name);
  check("server lists 22 tools", tools.length === 22, tools.join(","));

  // not connected yet
  let r = await call("browser_tabs");
  let r2;
  check("tool says the extension is not connected", r.err && /not connected/i.test(r.text), r.text);

  // security: a web page / wrong origin cannot connect
  const bad = await new Promise((resolve) => {
    const w = new WebSocket(`ws://127.0.0.1:${PORT}`); // Node's client sends no Origin
    w.onopen = () => resolve("open"); w.onerror = () => resolve("refused"); w.onclose = () => resolve("refused");
  });
  check("a connection without a chrome-extension origin is refused", bad === "refused", bad);

  // pair the extension
  await sw.evaluate(async ({ port, token }) => { await chrome.storage.local.set({ enabled: true, port, token, confirmMode: "off" }); }, { port: PORT, token: cfg.token });
  for (let i = 0; i < 40; i++) {
    const st = await sw.evaluate(async () => (await chrome.storage.session.get({ status: {} })).status);
    if (st.connected) break; await new Promise((r) => setTimeout(r, 250));
  }
  const st = await sw.evaluate(async () => (await chrome.storage.session.get({ status: {} })).status);
  check("extension connects with the token", st.connected === true, JSON.stringify(st));

  // nothing shared yet
  const page = await ctx.newPage();
  await page.goto(base + "/");
  r = await call("browser_tabs");
  check("no tab is visible before the user shares one", /No tab is shared/.test(r.text), r.text);

  const tabId = await sw.evaluate(async (url) => (await chrome.tabs.query({ url: url + "/*" }))[0].id, base);
  r = await call("browser_snapshot", { tabId });
  check("an unshared tab is refused", r.err && /not shared/i.test(r.text), r.text);

  // user shares the tab through the popup's own message (same code path as the button)
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForTimeout(500);
  check("popup says connected", /Connected/.test(await popup.textContent("#status")), await popup.textContent("#status"));
  const share = await popup.evaluate((id) => chrome.runtime.sendMessage({ cmd: "share", tabId: id }), tabId);
  check("sharing through the popup works", share && share.ok === true, JSON.stringify(share));
  const shareChrome = await popup.evaluate(async () => { const t = await chrome.tabs.create({ url: "chrome://version" }); return chrome.runtime.sendMessage({ cmd: "share", tabId: t.id }); });
  check("a chrome:// page cannot be shared", shareChrome && shareChrome.ok === false, JSON.stringify(shareChrome));
  await popup.screenshot({ path: path.join(root, "test", "popup.png") });
  await popup.close();

  r = await call("browser_tabs");
  check("the shared tab is listed", r.text.includes(`#${tabId}`) && r.text.includes("Bridge test"), r.text);

  r = await call("browser_snapshot", { tabId });
  check("snapshot has refs, text and the untrusted marker", /\[e1\]/.test(r.text) && /Hello bridge/.test(r.text) && /<untrusted_page_content>/.test(r.text), r.text.slice(0, 300));
  check("snapshot lists the password field without a value", /textbox "Password" type=password(?! value)/.test(r.text), r.text);
  const ref = (label) => { const m = r.text.match(new RegExp(`\\[(e\\d+)\\] [a-z]+ "${label}"`)); return m && m[1]; };

  const q = ref("Search"), btn = ref("Click me"), pw = ref("Password"), sel = ref("Colour"), send = ref("Send");
  r = await call("browser_type", { tabId, ref: q, text: "hello world" });
  check("type into a text field", !r.err, r.text);
  r = await call("browser_type", { tabId, ref: sel, text: "blue" });
  check("choose an option in a list", !r.err, r.text);
  r = await call("browser_type", { tabId, ref: pw, text: "secret" });
  check("typing into a password field is refused", r.err && /password/i.test(r.text), r.text);
  r = await call("browser_click", { tabId, ref: btn });
  check("click a button", !r.err && (await page.textContent("#out")) === "Clicked!", r.text);
  r = await call("browser_click", { tabId, ref: send });
  check("submit the form with a click", (await page.textContent("#out")) === "Sent: hello world / blue", await page.textContent("#out"));

  r = await call("browser_type", { tabId, ref: q, text: "via enter", submit: true });
  check("type and submit", (await page.textContent("#out")) === "Sent: via enter / blue", await page.textContent("#out"));

  // ---- areas, positions, iframes, card fields ----
  r = await call("browser_snapshot", { tabId });
  check("snapshot groups elements by page area", /## header/.test(r.text) && /## nav/.test(r.text) && /## main/.test(r.text), r.text.slice(0, 600));
  check("snapshot gives positions", /@\d+,\d+ \d+×\d+/.test(r.text), r.text.slice(0, 600));
  check("snapshot lists the elements inside an iframe", /inside iframe 1/.test(r.text) && /"Inner name"/.test(r.text) && /text inside iframe 1/.test(r.text) && /Frame says hi/.test(r.text), r.text.slice(-900));
  check("a card number field is shown as sensitive, without value", /"Card number".*sensitive/.test(r.text), r.text);
  const inName = ref("Inner name"), inGo = ref("Inner go"), card = ref("Card number");
  r2 = await call("browser_type", { tabId, ref: inName, text: "from claude" });
  check("type inside an iframe", !r2.err, r2.text);
  r2 = await call("browser_click", { tabId, ref: inGo });
  const fr = page.frames().find((f) => f.url().includes("/frame"));
  check("click inside an iframe", !r2.err && (await fr.textContent("#fout")) === "Frame got: from claude", r2.text + " | " + (await fr.textContent("#fout")));
  r2 = await call("browser_type", { tabId, ref: card, text: "4242424242424242" });
  check("typing into a card number field is refused", r2.err && /payment card/i.test(r2.text), r2.text);
  // a frame that becomes blocked after the snapshot is refused, and a new snapshot leaves it out
  await sw.evaluate(async () => { await chrome.storage.local.set({ denyCustom: ["localhost"] }); });
  r2 = await call("browser_click", { tabId, ref: inGo });
  check("an iframe on a blocked site is refused", r2.err && /blocked/i.test(r2.text), r2.text);
  const r3 = await call("browser_snapshot", { tabId });
  check("a blocked iframe is left out of the snapshot", !/Inner name/.test(r3.text) && /left out/.test(r3.text) && /Hello bridge/.test(r3.text), r3.text.slice(-500));
  await sw.evaluate(async () => { await chrome.storage.local.set({ denyCustom: [] }); });
  r = await call("browser_snapshot", { tabId }); // refs again for the steps below

  // ---- seeing the page like a person ----
  r2 = await call("browser_layout", { tabId });
  check("layout lists structure in order with positions", /## Structure/.test(r2.text) && /- header.*@0,0/.test(r2.text) && /- nav/.test(r2.text) && /- main/.test(r2.text), r2.text.slice(0, 900));
  check("layout lists headings, the fixed bar and the iframe", /h1 "Hello bridge"/.test(r2.text) && /fixed/.test(r2.text) && /Embedded frames/.test(r2.text), r2.text);
  check("layout has a design summary with fonts and colours", /## Design summary/.test(r2.text) && /Fonts \(by amount of text\): /.test(r2.text) && /#211d1d/.test(r2.text) && /#f0f879/.test(r2.text), r2.text.slice(-900));
  const order = [...r2.text.matchAll(/- (header|nav|main|div\.?\S*)/g)].map((m) => m[1].split(".")[0]);
  check("layout blocks are in reading order (header, nav, main)", order.indexOf("header") < order.indexOf("nav") && order.indexOf("nav") < order.indexOf("main"), order.join(","));

  r = await call("browser_scroll", { tabId, direction: "bottom" });
  check("scroll to the bottom", !r.err && (await page.evaluate(() => scrollY)) > 1000, r.text);
  await call("browser_click", { tabId, ref: btn }); // focus a button (Home inside a text box would move the caret, as in a real browser)
  await call("browser_scroll", { tabId, direction: "bottom" });
  r = await call("browser_press_key", { tabId, key: "Home" });
  check("press a key (Home scrolls to the top)", !r.err && (await page.evaluate(() => scrollY)) === 0, r.text);

  r = await call("browser_screenshot", { tabId });
  check("screenshot returns a JPEG image", !!r.image && r.image.mimeType === "image/jpeg" && r.image.data.length > 2000, r.text);

  const dims = (t) => { const m = t.match(/Picture (\d+)×(\d+)px/); return m ? [Number(m[1]), Number(m[2])] : [0, 0]; };
  const [vw, vh] = dims(r.text);
  check("screenshot reports its size", vw > 300 && vh > 200, r.text);
  await page.evaluate(() => scrollTo(0, 400));
  r = await call("browser_screenshot", { tabId, fullPage: true });
  const [fw, fh] = dims(r.text);
  fs.writeFileSync(path.join(root, "test", "out-full.jpg"), Buffer.from(r.image.data, "base64"));
  check("full page screenshot is much taller than the screen", !r.err && fw === vw && fh > vh * 2, `${vw}x${vh} vs ${fw}x${fh} ${r.text}`);
  check("full page screenshot puts scroll and fixed bar back", (await page.evaluate(() => scrollY)) === 400 && (await page.evaluate(() => getComputedStyle(document.querySelector("div[style*=fixed]")).visibility)) === "visible");
  r = await call("browser_snapshot", { tabId });
  const bRef = ref("Click me");
  r = await call("browser_screenshot", { tabId, ref: bRef });
  const [cw, ch] = dims(r.text);
  check("element screenshot is only that element", !r.err && cw > 20 && cw < vw / 2 && ch > 10 && ch < 150, r.text);
  fs.writeFileSync(path.join(root, "test", "out-ref.jpg"), Buffer.from(r.image.data, "base64"));
  r = await call("browser_screenshot", { tabId, annotate: true });
  fs.writeFileSync(path.join(root, "test", "out-annotated.jpg"), Buffer.from(r.image.data, "base64"));
  check("annotated screenshot returns the picture and the list of marked refs", !r.err && !!r.image && /Marked elements/.test(r.text) && /\[e\d+\]/.test(r.text), r.text);
  check("the marks are removed from the page afterwards", (await page.evaluate(() => !document.getElementById("__bb_marks"))) && (await fr.evaluate(() => !document.getElementById("__bb_marks"))));
  r = await call("browser_screenshot", { tabId, fullPage: true, annotate: true });
  check("two picture options at once are refused", r.err, r.text);
  await page.evaluate(() => scrollTo(0, 0));

  r = await call("browser_snapshot", { tabId });
  const link = ref("Go second");
  r = await call("browser_click", { tabId, ref: link });
  check("clicking a link reports the new page", /second/.test(page.url()), page.url() + " | " + r.text);

  r = await call("browser_history", { tabId, direction: "back" });
  check("history back", /Bridge test/.test(r.text), r.text);

  r = await call("browser_navigate", { tabId, url: base + "/second" });
  check("navigate", !r.err && /Second page/.test(r.text), r.text);

  r = await call("browser_wait", { tabId, text: "Second", ms: 2000 });
  check("wait for text", /appeared/.test(r.text), r.text);

  // =========================== v0.3 ===========================
  let askShot = false;
  const gone = (p) => p.isClosed();
  const answer = async (id) => {
    let pg;
    for (let i = 0; i < 50 && !pg; i++) { pg = ctx.pages().find((p) => !gone(p) && p.url().includes("confirm.html")); if (!pg) await new Promise((r) => setTimeout(r, 200)); }
    if (!pg) return null;
    await pg.waitForSelector("#rows div");
    const text = await pg.textContent("body");
    if (!askShot) { askShot = true; await pg.screenshot({ path: path.join(root, "test", "confirm.png") }); }
    await pg.click("#" + id);
    await pg.waitForEvent("close", { timeout: 3000 }).catch(() => {});
    return text;
  };
  const askOpen = () => ctx.pages().some((p) => !gone(p) && p.url().includes("confirm.html"));
  const setBridge = (o) => sw.evaluate(async (o) => { await chrome.storage.local.set(o); }, o);
  const ON = { newTabs: true, downloads: true, uploads: true, realInput: true, devtools: true };

  r = await call("browser_navigate", { tabId, url: base + "/" });
  r = await call("browser_snapshot", { tabId });

  // ---- shadow DOM ----
  check("snapshot lists elements inside a shadow root", /"Shadow go"/.test(r.text) && /"Shadow input"/.test(r.text), r.text.slice(0, 1500));
  check("visible text includes text inside a shadow root", /Shadow title/.test(r.text));
  r2 = await call("browser_type", { tabId, ref: ref("Shadow input"), text: "deep" });
  r2 = await call("browser_click", { tabId, ref: ref("Shadow go") });
  const shadowOut = await page.evaluate(() => document.querySelector("x-card").shadowRoot.getElementById("so").textContent);
  check("type and click inside a shadow root", !r2.err && shadowOut === "Shadow clicked: deep", shadowOut + " | " + r2.text);
  check("the page's own markup is not touched by the bridge", (await page.evaluate(() => document.querySelectorAll("[data-bb-ref]").length)) === 0);

  // ---- every power is off until the user switches it on ----
  const tmpFile = path.join(os.tmpdir(), "bb-upload-test.txt");
  fs.writeFileSync(tmpFile, "upload-body-123");
  for (const [name, args, word] of [
    ["browser_new_tab", { url: base + "/second" }, "New tabs"],
    ["browser_mouse", { tabId, action: "click", x: 50, y: 50 }, "Real mouse"],
    ["browser_console", { tabId }, "Console and network"],
    ["browser_network", { tabId }, "Console and network"],
    ["browser_download", { url: base + "/file.txt" }, "Downloads"],
    ["browser_upload", { tabId, ref: ref("Upload"), path: tmpFile }, "Uploads"],
    ["browser_click", { tabId, ref: ref("Real btn"), real: true }, "Real mouse"],
  ]) {
    r2 = await call(name, args);
    check(`${name} is refused while its power is off`, r2.err && r2.text.includes(word) && /off/.test(r2.text), r2.text);
  }
  await setBridge({ powers: ON });

  // ---- real mouse and keyboard ----
  r = await call("browser_snapshot", { tabId });
  const rb = ref("Real btn"), ti = ref("Trusted input");
  await call("browser_click", { tabId, ref: rb });
  check("a normal click is seen by the page as not trusted", (await page.textContent("#out2")) === "trusted=false", await page.textContent("#out2"));
  r2 = await call("browser_click", { tabId, ref: rb, real: true });
  check("a real click is seen by the page as trusted", !r2.err && (await page.textContent("#out2")) === "trusted=true", r2.text + " | " + (await page.textContent("#out2")));
  r2 = await call("browser_type", { tabId, ref: ti, text: "abc", real: true });
  const evs = await page.evaluate(() => window.__ev.join(","));
  check("real typing: key and input events are trusted", !r2.err && (await page.inputValue("#ti")) === "abc" && /kd:true/.test(evs) && /in:true/.test(evs) && !/:false/.test(evs), r2.text + " | " + evs);
  r2 = await call("browser_type", { tabId, ref: ti, text: "xy", real: true });
  check("real typing replaces the old text", (await page.inputValue("#ti")) === "xy", await page.inputValue("#ti"));
  await call("browser_click", { tabId, ref: rb, real: true });
  r2 = await call("browser_press_key", { tabId, key: "End", real: true });
  check("real key press (End scrolls down)", !r2.err && (await page.evaluate(() => scrollY)) > 500, r2.text);
  r2 = await call("browser_press_key", { tabId, key: "Home", real: true });
  check("real key press (Home scrolls up)", (await page.evaluate(() => scrollY)) === 0, r2.text);
  r2 = await call("browser_press_key", { tabId, key: "Ctrl+Shift+K", real: true });
  check("key combinations are accepted", !r2.err, r2.text);
  r2 = await call("browser_press_key", { tabId, key: "Hyper+Q", real: true });
  check("an unknown modifier is refused", r2.err && /modifier/i.test(r2.text), r2.text);
  r = await call("browser_snapshot", { tabId });
  const bm = r.text.match(/"Real btn" @(\d+),(\d+) (\d+)×(\d+)/);
  const bx = Number(bm[1]) + Number(bm[3]) / 2, by = Number(bm[2]) + Number(bm[4]) / 2;
  await page.evaluate(() => { document.getElementById("out2").textContent = ""; });
  r2 = await call("browser_mouse", { tabId, action: "click", x: bx, y: by });
  check("mouse click at page coordinates", !r2.err && (await page.textContent("#out2")) === "trusted=true" && /Real btn/.test(r2.text), r2.text + " | " + (await page.textContent("#out2")));
  r2 = await call("browser_mouse", { tabId, action: "double_click", x: bx, y: by });
  check("mouse double click", /dbl/.test(await page.textContent("#out2")), await page.textContent("#out2"));
  await page.evaluate(() => { window.__d = []; document.body.addEventListener("mousedown", (e) => window.__d.push(["d", e.clientX, e.clientY]), true); document.body.addEventListener("mouseup", (e) => window.__d.push(["u", e.clientX, e.clientY]), true); });
  r2 = await call("browser_mouse", { tabId, action: "drag", x: 100, y: 100, toX: 260, toY: 140 });
  const drag = await page.evaluate(() => window.__d);
  check("mouse drag goes from the start to the end point", !r2.err && drag.length === 2 && drag[0][0] === "d" && drag[1][0] === "u" && drag[1][1] - drag[0][1] === 160 && drag[1][2] - drag[0][2] === 40, JSON.stringify(drag) + r2.text);
  r2 = await call("browser_mouse", { tabId, action: "click", x: 5000, y: 99999 });
  check("a position outside the page is refused", r2.err, r2.text);

  // ---- console and network ----
  await page.evaluate(() => scrollTo(0, 0));
  r2 = await call("browser_console", { tabId });
  check("console: the first call includes what was logged before", !r2.err && /early log/.test(r2.text) && /<untrusted_page_content>/.test(r2.text), r2.text);
  await page.evaluate(() => { console.warn("later warn"); console.error("boom"); fetch("/api/data?token=abc123&x=1"); fetch("/missing"); });
  await page.waitForTimeout(700);
  r2 = await call("browser_console", { tabId });
  check("console: later messages appear", /\[warning\] later warn/.test(r2.text) && /\[error\] boom/.test(r2.text), r2.text);
  r2 = await call("browser_console", { tabId, level: "error" });
  check("console: level filter", /boom/.test(r2.text) && !/later warn/.test(r2.text), r2.text);
  r2 = await call("browser_network", { tabId });
  check("network: requests with status", /GET 200 \S* ?http:\/\/127\.0\.0\.1:\d+\/api\/data/.test(r2.text) && /404/.test(r2.text) && /missing/.test(r2.text), r2.text);
  check("network: secret-looking values are hidden", /token=…/.test(r2.text) && !/abc123/.test(r2.text), r2.text);
  r2 = await call("browser_network", { tabId, failedOnly: true });
  check("network: only failures", /missing/.test(r2.text) && !/api\/data/.test(r2.text), r2.text);
  r2 = await call("browser_network", { tabId, filter: "api/data" });
  check("network: filter by address", /api\/data/.test(r2.text) && !/missing/.test(r2.text), r2.text);
  await setBridge({ powers: { ...ON, devtools: false } });
  await page.waitForTimeout(300);
  r2 = await call("browser_console", { tabId });
  check("console is refused again after the power is switched off", r2.err && /off/.test(r2.text), r2.text);
  await setBridge({ powers: ON });

  // ---- new tabs ----
  r2 = await call("browser_new_tab", { url: base + "/second" });
  const newId = Number((r2.text.match(/#(\d+)/) || [])[1]);
  check("open a new tab (it is shared at once)", !r2.err && newId > 0 && /Second page/.test(r2.text), r2.text);
  r2 = await call("browser_snapshot", { tabId: newId });
  check("the new tab can be read", /Second/.test(r2.text), r2.text);
  r2 = await call("browser_close_tab", { tabId });
  check("a tab the user shared cannot be closed by Claude", r2.err && /only close tabs/.test(r2.text), r2.text);
  r2 = await call("browser_close_tab", { tabId: newId });
  check("close a tab Claude opened", !r2.err, r2.text);
  r = await call("browser_snapshot", { tabId });
  r2 = await call("browser_click", { tabId, ref: ref("Open new"), real: true });
  const childId = Number((r2.text.match(/new tab was opened and is shared: #(\d+)/) || [])[1]);
  check("a link that opens a new tab: the new tab is shared and reported", childId > 0, r2.text);
  r2 = await call("browser_tabs");
  check("the tab opened by the page is listed", r2.text.includes(`#${childId}`), r2.text);
  r2 = await call("browser_close_tab", { tabId: childId });

  // ---- downloads ----
  r = await call("browser_snapshot", { tabId });
  r2 = await call("browser_click", { tabId, ref: ref("Get file"), real: true });
  check("a click that starts a download says so", /download started/i.test(r2.text), r2.text);
  r2 = await call("browser_downloads", { wait: true });
  check("the download is listed and completes (the test browser renames files itself)", /complete/.test(r2.text) && /21\/21 B/.test(r2.text) && /path: /.test(r2.text), r2.text);
  await setBridge({ powers: { ...ON, downloads: false } });
  r = await call("browser_snapshot", { tabId });
  r2 = await call("browser_click", { tabId, ref: ref("Get file"), real: true });
  check("with the Downloads power off a click's download is cancelled and reported", /blocked/i.test(r2.text), r2.text);
  await setBridge({ powers: ON });
  let pr = call("browser_download", { url: base + "/file.txt" });
  let txt = await answer("deny");
  r2 = await pr;
  check("a download by address asks first; refusing stops it", r2.err && /did not allow/.test(r2.text) && /file\.txt/.test(txt || ""), r2.text + " | " + txt);
  pr = call("browser_download", { url: base + "/file.txt" });
  txt = await answer("once");
  r2 = await pr;
  check("allowing starts the download", !r2.err && /started/.test(r2.text), r2.text);
  r2 = await call("browser_downloads", { wait: true });
  check("it completes", (r2.text.match(/complete/g) || []).length >= 2, r2.text);

  // ---- uploads: every file needs approval ----
  r = await call("browser_snapshot", { tabId });
  check("a file input is shown as fileinput", /fileinput "Upload"/.test(r.text), r.text.slice(0, 1200));
  const upRef = ref("Upload");
  pr = call("browser_upload", { tabId, ref: upRef, path: tmpFile });
  txt = await answer("deny");
  r2 = await pr;
  check("upload: the approval shows file, folder, size and site", /bb-upload-test\.txt/.test(txt || "") && /127\.0\.0\.1/.test(txt || "") && /15 B/.test(txt || "") && !(await page.textContent("#upout")), txt);
  check("upload: refusing sends nothing", r2.err && /did not allow/.test(r2.text) && (await page.textContent("#upout")) === "", r2.text);
  pr = call("browser_upload", { tabId, ref: upRef, path: tmpFile });
  txt = await answer("once");
  r2 = await pr;
  check("upload: allowing attaches the file", !r2.err && (await page.textContent("#upout")) === "bb-upload-test.txt:15:upload-body-123", r2.text + " | " + (await page.textContent("#upout")));
  const sshDir = path.join(os.tmpdir(), ".ssh"); fs.mkdirSync(sshDir, { recursive: true });
  const secret = path.join(sshDir, "id_rsa"); fs.writeFileSync(secret, "not a real key");
  r2 = await call("browser_upload", { tabId, ref: upRef, path: secret });
  check("upload: a file that looks like a secret is refused without asking", r2.err && /secrets/.test(r2.text) && !askOpen(), r2.text);
  r2 = await call("browser_upload", { tabId, ref: ref("Search"), path: tmpFile });
  check("upload: an element that is not a file input is refused without asking", r2.err && /not a file input/.test(r2.text) && !askOpen(), r2.text);
  r2 = await call("browser_upload", { tabId, ref: upRef, path: path.join(os.tmpdir(), "bb-does-not-exist.txt") });
  check("upload: a missing file is reported", r2.err && /not found/i.test(r2.text), r2.text);
  fs.rmSync(sshDir, { recursive: true, force: true }); fs.rmSync(tmpFile, { force: true });

  // ---- confirmation before risky actions ----
  await setBridge({ confirmMode: "risky" });
  await sw.evaluate(async () => { await chrome.storage.session.set({ grants: {} }); });
  r = await call("browser_snapshot", { tabId });
  const sendRef = ref("Send"), qRef = ref("Search"), cm = ref("Click me");
  await page.evaluate(() => { document.getElementById("out").textContent = "before"; });
  pr = call("browser_click", { tabId, ref: sendRef });
  txt = await answer("deny");
  r2 = await pr;
  check("risky button: the user is asked and sees the page and the button", /127\.0\.0\.1/.test(txt || "") && /Send/.test(txt || "") && /Why you are asked/.test(txt || ""), txt);
  check("risky button: refusing does nothing", r2.err && /did not allow/.test(r2.text) && (await page.textContent("#out")) === "before", r2.text);
  r2 = await call("browser_click", { tabId, ref: cm });
  check("a harmless button is not asked about", !r2.err && !askOpen() && (await page.textContent("#out")) === "Clicked!", r2.text);
  pr = call("browser_type", { tabId, ref: qRef, text: "typed", submit: true });
  txt = await answer("deny");
  r2 = await pr;
  check("typing with Enter into a form with a Send button is asked about, and refusable", r2.err && /did not allow/.test(r2.text) && /typed/.test(txt || "") && (await page.textContent("#out")) === "Clicked!", r2.text + " | " + txt);
  pr = call("browser_click", { tabId, ref: sendRef });
  txt = await answer("once");
  r2 = await pr;
  check("risky button: allowing once clicks it", !r2.err && /^Sent:/.test(await page.textContent("#out")), r2.text);
  pr = call("browser_click", { tabId, ref: sendRef });
  txt = await answer("site");
  r2 = await pr;
  await page.evaluate(() => { document.getElementById("out").textContent = "again"; });
  r2 = await call("browser_click", { tabId, ref: sendRef });
  check("allowing for the site for 10 minutes: the next risky click is not asked", !r2.err && !askOpen() && /^Sent:/.test(await page.textContent("#out")), r2.text);
  await sw.evaluate(async () => { await chrome.storage.session.set({ grants: {} }); });
  await setBridge({ confirmMode: "all" });
  pr = call("browser_click", { tabId, ref: cm });
  txt = await answer("once");
  r2 = await pr;
  check("'every action' mode asks even for a harmless button", !r2.err && /Click me/.test(txt || ""), r2.text + " | " + txt);
  r2 = await call("browser_type", { tabId, ref: ref("Password"), text: "secret" });
  check("a password field is refused without even asking", r2.err && /password/i.test(r2.text) && !askOpen(), r2.text);
  const noAnswer = call("browser_click", { tabId, ref: cm });
  await sw.evaluate(async () => { await chrome.storage.session.set({ grants: {} }); });
  const pg0 = await (async () => { for (let i = 0; i < 40; i++) { const p = ctx.pages().find((x) => !gone(x) && x.url().includes("confirm.html")); if (p) return p; await new Promise((r) => setTimeout(r, 150)); } })();
  await pg0.close();
  r2 = await noAnswer;
  check("closing the approval window counts as no", r2.err && /did not allow/.test(r2.text), r2.text);
  await setBridge({ confirmMode: "off" });

  // ---- reading a design precisely ----
  await call("browser_navigate", { tabId, url: base + "/dark" });
  r = await call("browser_layout", { tabId });
  const lay = r.text;
  fs.writeFileSync(path.join(root, "test", "out-layout.txt"), lay);
  check("layout: the page background is what is really painted (dark), not the empty body", /Page background: #2c2c2c/.test(lay), lay.slice(-1600));
  check("layout: says that a canvas is on screen and its content is not in the structure", /canvas \d+%/.test(lay) && /look at a screenshot/.test(lay), lay.slice(-1600));
  check("layout: blocks carry padding, gap, radius, shadow and colour", /- header .*flex row.*bg #1c1c1c.*pad 12 20 12 20.*gap 24/.test(lay) && /section#card[^\n]*bg #ffffff[^\n]*pad 16[^\n]*radius 12[^\n]*shadow/.test(lay), lay.slice(0, 1500));
  check("layout: the sidebar and the main column are separate blocks in reading order", /- aside[^\n]*bg #383838/.test(lay) && lay.indexOf("- aside") < lay.indexOf("- main"), lay.slice(0, 1500));
  check("layout: text styles list font, size, line height, weight and colour", /Georgia 24px\/30px w700 #111111/.test(lay) && /Arial 14px\/20px w400 #111111/.test(lay), lay.slice(-1200));
  check("layout: spacing and radii are summarised", /Spacing values in px[^\n]*16/.test(lay) && /Corner radii: [^\n]*12px/.test(lay), lay.slice(-1200));
  const cvm = lay.match(/canvas @(\d+),(\d+) 300×120/);
  check("layout: the canvas is listed with its position", !!cvm, lay);
  r = await call("browser_snapshot", { tabId });
  const learn = ref("Learn more");
  r2 = await call("browser_find", { tabId, text: "learn more" });
  check("find: text with its position, centre and the ref that holds it", new RegExp(`"Learn more" @\\d+,\\d+ \\d+×\\d+ <button> centre \\d+,\\d+\\s+inside \\[${learn}\\]`).test(r2.text), r2.text + " | " + learn);
  r2 = await call("browser_find", { tabId, text: "Card title" });
  check("find: text that is not a button says to use the mouse", /<h2>/.test(r2.text) && /browser_mouse/.test(r2.text), r2.text);
  r2 = await call("browser_find", { tabId, text: "no such words here" });
  check("find: nothing found is said plainly", /No visible text/.test(r2.text), r2.text);
  r2 = await call("browser_inspect", { tabId, ref: learn });
  check("inspect: exact button styles", /background: #ff8800/.test(r2.text) && /radius \(tl tr br bl\): 6px 6px 6px 6px/.test(r2.text) && /padding \(top right bottom left\): 8 16 8 16/.test(r2.text), r2.text);
  check("inspect: parents are described (the card, with its padding and colour)", /parent: section#card[^\n]*bg #ffffff padding 16 16 16 16/.test(r2.text), r2.text);
  const hm = lay.match(/h2 "Card title" @(\d+),(\d+)/);
  r2 = await call("browser_inspect", { tabId, x: Number(hm[1]) + 5, y: Number(hm[2]) + 5 });
  check("inspect by position: font, size, weight, line height, colour, gaps between children", /Georgia/.test(r2.text) && /24px \/ line 30px; weight 700/.test(r2.text) && /colour #111111/.test(r2.text), r2.text);
  r2 = await call("browser_inspect", { tabId, ref: learn });
  r2 = await call("browser_inspect", { tabId, x: 5, y: 5 });
  check("inspect: the page header is found by position", !r2.err && /header/.test(r2.text) && /padding \(top right bottom left\): 12 20 12 20/.test(r2.text), r2.text);
  const cx = Number(cvm[1]), cy = Number(cvm[2]);
  r2 = await call("browser_colors", { tabId, points: [{ x: cx + 40, y: cy + 40 }, { x: cx + 230, y: cy + 40 }, { x: 3, y: 300 }] });
  const near = (hexa, hexb) => [1, 3, 5].every((i) => Math.abs(parseInt(hexa.slice(i, i + 2), 16) - parseInt(hexb.slice(i, i + 2), 16)) <= 2);
  const cols = [...r2.text.matchAll(/@[\d.]+,[\d.]+\s+(#[0-9a-f]{6})/g)].map((m) => m[1]);
  check("colors: exact pixels on a canvas (orange, blue) and on the page background", cols.length === 3 && near(cols[0], "#ff8800") && near(cols[1], "#0066ff") && near(cols[2], "#2c2c2c"), r2.text);
  r2 = await call("browser_colors", { tabId, region: { x: cx, y: cy, w: 300, h: 120 } });
  check("colors: the palette of a region with shares", /#ff8800\s+(49|50|51)(\.\d)?%/.test(r2.text) && /#0066ff\s+(49|50|51)(\.\d)?%/.test(r2.text), r2.text);
  r2 = await call("browser_screenshot", { tabId, region: { x: cx, y: cy, w: 200, h: 100 } });
  check("region screenshot: the screen's own pixels, lossless", !r2.err && r2.image.mimeType === "image/png" && dims(r2.text)[0] === 200 && dims(r2.text)[1] === 100 && /200×100 real screen pixels/.test(r2.text), r2.text);
  r2 = await call("browser_screenshot", { tabId, region: { x: cx, y: cy, w: 200, h: 100 }, zoom: 2 });
  check("region screenshot with zoom is enlarged", dims(r2.text)[0] === 400 && dims(r2.text)[1] === 200 && /enlarged/.test(r2.text), r2.text);
  r2 = await call("browser_screenshot", { tabId, region: { x: 0, y: 0, w: 5000, h: 100 } });
  check("a region bigger than the window is explained", r2.err && /bigger than the visible window/.test(r2.text), r2.text);
  r2 = await call("browser_screenshot", { tabId, fullPage: true, maxWidth: 2200 });
  check("maxWidth keeps more of the detail", !r2.err && dims(r2.text)[0] >= 1200, r2.text);
  r2 = await call("browser_layout", { tabId, ref: learn });
  check("layout of one element only", !r2.err && !/Layers/.test(r2.text), r2.text.slice(0, 600));
  r = await call("browser_snapshot", { tabId });
  const small = r.text.length;
  r2 = await call("browser_snapshot", { tabId, maxText: 20000 });
  check("snapshot maxText lets Claude read much more of a long page", r2.text.length > small + 5000, `${small} -> ${r2.text.length}`);
  await call("browser_navigate", { tabId, url: base + "/second" });

  // ---- popup: powers and confirmation setting ----
  const pop3 = await ctx.newPage();
  await pop3.goto(`chrome-extension://${extId}/popup.html`);
  await pop3.locator("#powersBox summary").click();
  await setBridge({ powers: {} });
  await pop3.waitForTimeout(300);
  check("popup lists the five powers, all off by default", (await pop3.locator("#powers input").count()) === 5 && (await pop3.locator("#powers input:checked").count()) === 0);
  await pop3.locator('#powers input[data-id="uploads"]').click();
  await pop3.waitForTimeout(300);
  check("switching a power on in the popup is saved", (await sw.evaluate(async () => (await chrome.storage.local.get({ powers: {} })).powers)).uploads === true);
  await pop3.selectOption("#confirmMode", "all");
  await pop3.waitForTimeout(300);
  check("the confirmation setting is saved", (await sw.evaluate(async () => (await chrome.storage.local.get("confirmMode")).confirmMode)) === "all");
  await pop3.locator("#pairBox > summary").click();
  await pop3.fill("#pairString", "bb1:notaport:xx");
  await pop3.click("#savePair");
  check("a wrong pairing string is explained and not saved", /not a pairing string/.test(await pop3.textContent("#pairNote")) && (await sw.evaluate(async () => (await chrome.storage.local.get("token")).token)) === cfg.token);
  await pop3.fill("#pairString", `bb1:${PORT}:${cfg.token}`);
  await pop3.click("#savePair");
  await pop3.waitForTimeout(500);
  check("a pairing string sets port and token in one paste", (await sw.evaluate(async () => (await chrome.storage.local.get(["port", "token"])))).token === cfg.token && /Saved/.test(await pop3.textContent("#pairNote")));
  await pop3.screenshot({ path: path.join(root, "test", "popup-powers.png") });
  await pop3.close();
  await setBridge({ powers: {}, confirmMode: "off" });
  r = await call("browser_navigate", { tabId, url: base + "/second" });

  // each blocked-site preset can be switched on or off
  const { effectiveDeny, hostMatches, PRESETS } = await import(pathToFileURL(path.join(extPath, "defaults.js")).href);
  check("all presets are on by default and match their sites", PRESETS.length >= 6 && hostMatches("www.paypal.com", effectiveDeny()) && hostMatches("js.stripe.com", effectiveDeny()) && hostMatches("accounts.google.com", effectiveDeny()) && !hostMatches("notpaypal.com", effectiveDeny()));
  check("a preset switched off no longer matches, the others still do", !hostMatches("www.paypal.com", effectiveDeny(["paypal"])) && hostMatches("accounts.google.com", effectiveDeny(["paypal"])));
  check("own sites are added, with subdomains", hostMatches("a.bank.test", effectiveDeny([], ["*.bank.test"])) && hostMatches("bank.test", effectiveDeny([], ["*.bank.test"])));
  r = await call("browser_navigate", { tabId, url: `http://accounts.google.com:${webPort}/second` });
  check("a preset site (Google sign-in) is refused", r.err && /blocked/i.test(r.text), r.text);
  await sw.evaluate(async () => { await chrome.storage.local.set({ denyOff: ["google"] }); });
  r = await call("browser_navigate", { tabId, url: `http://accounts.google.com:${webPort}/second` });
  check("after that preset is switched off, the site is allowed", !r.err && /Second page/.test(r.text), r.text);
  r = await call("browser_navigate", { tabId, url: base + "/second" });
  await sw.evaluate(async () => { await chrome.storage.local.set({ denyOff: [] }); });
  const pop2 = await ctx.newPage();
  await pop2.goto(`chrome-extension://${extId}/popup.html`);
  await pop2.locator("#denyBox summary").click();
  check("popup shows one switch per preset, all on", (await pop2.locator("#presets input").count()) === PRESETS.length && (await pop2.locator("#presets input:checked").count()) === PRESETS.length);
  await pop2.locator('#presets input[data-id="paypal"]').click();
  await pop2.waitForTimeout(300);
  check("switching a preset off in the popup is saved", JSON.stringify((await sw.evaluate(async () => (await chrome.storage.local.get({ denyOff: [] })).denyOff))) === '["paypal"]');
  await pop2.screenshot({ path: path.join(root, "test", "popup-blocked.png") });
  await pop2.locator('#presets input[data-id="paypal"]').click();
  await pop2.waitForTimeout(300);
  check("and back on", (await sw.evaluate(async () => (await chrome.storage.local.get({ denyOff: [] })).denyOff)).length === 0);
  const custom = () => sw.evaluate(async () => (await chrome.storage.local.get({ denyCustom: [] })).denyCustom);
  await pop2.fill("#newSite", "https://WWW.MyBank.com/login?x=1");
  await pop2.click("#addSite");
  await pop2.waitForTimeout(300);
  check("adding a site cleans it and saves it", JSON.stringify(await custom()) === '["www.mybank.com"]', JSON.stringify(await custom()));
  check("the added site is listed", /www\.mybank\.com/.test(await pop2.textContent("#customList")));
  await pop2.fill("#newSite", "not a site!!");
  await pop2.press("#newSite", "Enter");
  check("something that is not a site is refused", (await custom()).length === 1 && /does not look like a site/.test(await pop2.textContent("#denyNote")));
  await pop2.fill("#newSite", "*.corp.test");
  await pop2.press("#newSite", "Enter");
  await pop2.waitForTimeout(300);
  check("Enter adds too, wildcard kept", (await custom()).includes("*.corp.test"));
  await pop2.screenshot({ path: path.join(root, "test", "popup-custom.png") });
  await pop2.click('#customList button[aria-label="Remove www.mybank.com"]');
  await pop2.waitForTimeout(300);
  check("a site can be removed", JSON.stringify(await custom()) === '["*.corp.test"]', JSON.stringify(await custom()));
  await sw.evaluate(async () => { await chrome.storage.local.set({ denyCustom: [] }); });
  await pop2.close();

  // blocked list
  await sw.evaluate(async () => { await chrome.storage.local.set({ denyCustom: ["127.0.0.1"] }); });
  r = await call("browser_snapshot", { tabId });
  check("a blocked site is refused and sharing stops", r.err && /blocked/i.test(r.text), r.text);
  r = await call("browser_tabs");
  check("the blocked tab is no longer shared", /No tab is shared/.test(r.text), r.text);

  // log never holds typed text
  const log = await sw.evaluate(async () => JSON.stringify((await chrome.storage.session.get({ log: [] })).log));
  check("activity log does not contain typed text", !/hello world|via enter|secret/.test(log), log.slice(0, 200));

  // wrong token is refused
  await sw.evaluate(async () => { await chrome.storage.local.set({ token: "x".repeat(32) }); });
  await new Promise((r) => setTimeout(r, 1500));
  const st2 = await sw.evaluate(async () => (await chrome.storage.session.get({ status: {} })).status);
  check("a wrong token is refused", st2.connected === false, JSON.stringify(st2));
} catch (e) {
  console.error("ERROR", e);
  failed++;
} finally {
  await client.close().catch(() => {});
  await ctx.close().catch(() => {});
  srv.close();
  fs.rmSync(home, { recursive: true, force: true });
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
