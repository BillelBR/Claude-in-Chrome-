// Bundles the MCP server and its dependencies into ONE file, so people only need Node.js (no npm install).
import { build } from "esbuild";
import fs from "node:fs";

fs.mkdirSync("dist", { recursive: true });
await build({
  entryPoints: ["server/src/index.js"],
  outfile: "dist/browser-bridge-server.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  legalComments: "none",
});
console.log("dist/browser-bridge-server.mjs", Math.round(fs.statSync("dist/browser-bridge-server.mjs").size / 1024) + " KB");
