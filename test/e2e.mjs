// End-to-end test: real Chromium + the real extension + the real MCP server driven by an MCP client.
// Run:  npm test   (from the repo root; needs `npx playwright install chromium` once)
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const require = createRequire(process.env.PW_FROM || path.join(root, "package.json"));
const { chromium } = require("playwright");

let failed = 0;
const check = (name, cond, extra = "") => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  " + extra}`); if (!cond) failed++; };

// ---- a tiny test website ----
const PAGE = `<!doctype html><title>Bridge test</title><body>
<h1>Hello bridge</h1>
<form id=f onsubmit="event.preventDefault();document.getElementById('out').textContent='Sent: '+document.getElementById('q').value+' / '+document.getElementById('c').value">
 <label for=q>Search</label><input id=q name=q placeholder="Type here">
 <label for=c>Colour</label><select id=c><option>red</option><option>blue</option></select>
 <label for=pw>Password</label><input id=pw type=password>
 <button type=submit>Send</button>
</form>
<button id=b onclick="document.getElementById('out').textContent='Clicked!'">Click me</button>
<p id=out>nothing yet</p>
<a href="/second">Go second</a>
<div style="height:3000px">tall</div>`;
const srv = http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(req.url.startsWith("/second") ? "<title>Second page</title><h1>Second</h1>" : PAGE);
}).listen(0, "127.0.0.1");
await new Promise((r) => srv.once("listening", r));
const base = `http://127.0.0.1:${srv.address().port}`;

// ---- browser with the extension ----
const home = fs.mkdtempSync(path.join(os.tmpdir(), "bb-home-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bb-prof-"));
const extPath = path.join(root, "extension");
const ctx = await chromium.launchPersistentContext(profile, {
  headless: false,
  executablePath: process.env.PW_CHROMIUM || undefined,
  args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`, "--window-size=1100,800"],
});
let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker");
const extId = new URL(sw.url()).host;

// ---- MCP client starting our server (this is what Claude does) ----
const PORT = 20000 + Math.floor(Math.random() * 20000);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, "server", "src", "index.js"), "--port", String(PORT), "--extension-id", extId],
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
  check("server lists 10 tools", tools.length === 10, tools.join(","));

  // not connected yet
  let r = await call("browser_tabs");
  check("tool says the extension is not connected", r.err && /not connected/i.test(r.text), r.text);

  // security: a web page / wrong origin cannot connect
  const bad = await new Promise((resolve) => {
    const w = new WebSocket(`ws://127.0.0.1:${PORT}`); // Node's client sends no Origin
    w.onopen = () => resolve("open"); w.onerror = () => resolve("refused"); w.onclose = () => resolve("refused");
  });
  check("a connection without a chrome-extension origin is refused", bad === "refused", bad);

  // pair the extension
  await sw.evaluate(async ({ port, token }) => { await chrome.storage.local.set({ enabled: true, port, token }); }, { port: PORT, token: cfg.token });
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

  r = await call("browser_scroll", { tabId, direction: "bottom" });
  check("scroll to the bottom", !r.err && (await page.evaluate(() => scrollY)) > 1000, r.text);
  await call("browser_click", { tabId, ref: btn }); // focus a button (Home inside a text box would move the caret, as in a real browser)
  await call("browser_scroll", { tabId, direction: "bottom" });
  r = await call("browser_press_key", { tabId, key: "Home" });
  check("press a key (Home scrolls to the top)", !r.err && (await page.evaluate(() => scrollY)) === 0, r.text);

  r = await call("browser_screenshot", { tabId });
  check("screenshot returns a JPEG image", !!r.image && r.image.mimeType === "image/jpeg" && r.image.data.length > 2000, r.text);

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

  // blocked list
  await sw.evaluate(async () => { await chrome.storage.local.set({ deny: ["127.0.0.1"] }); });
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
