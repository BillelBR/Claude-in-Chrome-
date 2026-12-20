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
<iframe src="http://localhost:${port}/frame" width=400 height=160 title="inner"></iframe>
</main>
<div style="height:3000px">tall</div>
<div style="position:fixed;bottom:0;left:0;right:0;height:40px;background:#f0f879">Fixed bar</div>`;
const FRAME = `<!doctype html><title>Inner</title><body><h2>Frame says hi</h2>
<label for=n>Inner name</label><input id=n>
<button onclick="document.getElementById('fout').textContent='Frame got: '+document.getElementById('n').value">Inner go</button><p id=fout></p>`;
const srv = http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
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
  check("server lists 11 tools", tools.length === 11, tools.join(","));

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
