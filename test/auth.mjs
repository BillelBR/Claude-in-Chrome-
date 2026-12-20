// Server-side token checks, with no browser: strength, pairing string, rotation, lockout.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const server = process.env.BB_SERVER || path.join(root, "server", "src", "index.js");
const { WebSocket } = createRequire(path.join(root, "server", "package.json"))("ws");

let failed = 0;
const check = (name, cond, extra = "") => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  " + extra}`); if (!cond) failed++; };
const home = fs.mkdtempSync(path.join(os.tmpdir(), "bb-auth-"));
const env = { ...process.env, BROWSER_BRIDGE_HOME: home };
const port = 20000 + Math.floor(Math.random() * 20000);
const run = (...a) => spawnSync(process.execPath, [server, ...a], { env, encoding: "utf8" }).stdout;

let out = run("token", "--port", String(port));
const tok1 = (out.match(/Token (\S+)/) || [])[1];
check("a token is made on first use: 256 random bits, url-safe", /^[A-Za-z0-9_-]{43}$/.test(tok1 || ""), out);
check("the same token comes back the next time", run("token").includes(tok1));
check("the pairing string has the form bb1:port:token", new RegExp(`bb1:\\d{4,5}:${tok1}`).test(out), out);
const other = new Set(Array.from({ length: 20 }, () => { const h = fs.mkdtempSync(path.join(os.tmpdir(), "bb-t-")); const o = spawnSync(process.execPath, [server, "token"], { env: { ...process.env, BROWSER_BRIDGE_HOME: h }, encoding: "utf8" }).stdout; fs.rmSync(h, { recursive: true, force: true }); return (o.match(/Token (\S+)/) || [])[1]; }));
check("20 fresh installs give 20 different tokens", other.size === 20);
out = run("token", "--new");
const tok2 = (out.match(/Token (\S+)/) || [])[1];
check("token --new rotates the token", tok2 && tok2 !== tok1 && /^[A-Za-z0-9_-]{43}$/.test(tok2) && JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")).token === tok2, out);

const srv = spawn(process.execPath, [server, "--port", String(port)], { env, stdio: ["pipe", "pipe", "pipe"] });
await new Promise((r) => setTimeout(r, 1200));
const hello = (token) => new Promise((resolve) => {
  const w = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "chrome-extension://abcdefghijklmnop" });
  let result = "closed";
  w.on("open", () => w.send(JSON.stringify({ type: "hello", token })));
  w.on("message", (m) => { if (JSON.parse(m).type === "ready") { result = "ready"; w.close(); } });
  w.on("close", (code) => resolve(result === "ready" ? "ready" : code));
  w.on("error", () => {});
});
try {
  check("the old (rotated) token is refused", (await hello(tok1)) === 4003);
  check("the new token is accepted", (await hello(tok2)) === "ready");
  check("a wrong token is refused", (await hello("wrong0")) === 4003);
  for (let i = 1; i < 5; i++) await hello("wrong" + i);
  const locked = await hello(tok2);
  check("after five wrong tokens even the right one is refused for a minute", locked === 4029, String(locked));
} finally {
  srv.kill();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
