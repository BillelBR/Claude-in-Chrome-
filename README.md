# Browser Bridge for Claude

A small, open-source Chrome extension that lets **Claude Code** or **Claude Desktop** work in the browser tabs **you choose to share**: read a page, click, type, scroll, take a screenshot.

It runs only on your computer. There is no account to link and no API key to paste: Claude already knows who you are because *you* signed in to Claude Code or Claude Desktop. This project only gives that Claude a way to use your browser, under your control.

> Not affiliated with, endorsed by or sponsored by Anthropic. "Claude" is a trademark of Anthropic, PBC. This is an independent community project. It is **not** the official "Claude in Chrome" extension.

```
Claude Code / Claude Desktop ──(MCP, stdio)──▶ browser-bridge server ──(WebSocket, 127.0.0.1)──▶ Chrome extension ──▶ the tabs you shared
```

## Why it is safe by design

- **Off by default.** Nothing connects until you switch "Allow Claude to connect" on.
- **You pick the tabs.** Claude sees and acts only on tabs where you pressed **Share this tab**. Closing the tab, or pressing Stop, ends it. A restart of Chrome shares nothing.
- **Blocked sites.** Groups (Google sign-in, Microsoft sign-in, Apple ID, PayPal, Stripe, Google Pay) that you can each switch on or off, plus your own sites. Claude can never act on a blocked site, even in a shared tab. If a shared tab lands on one, sharing stops by itself.
- **Local only.** The server listens on `127.0.0.1`, accepts only the extension's own origin, and needs a secret token. No cloud service is involved. The code makes no network request other than to localhost and to the pages you shared.
- **No passwords or card numbers.** Claude is refused when it tries to type in a password or payment-card field, and their values are never read.
- **Activity log.** The popup lists what Claude did (action and site). Page content and typed text are never logged.
- **Page text is treated as untrusted** (see [SECURITY.md](SECURITY.md) for what that does and does not protect against).

## Install (about 3 minutes)

You need Chrome 116 or newer and Node.js 18 or newer. No `npm install`, no build.

1. **Download.** Go to the [Releases page](https://github.com/BillelBR/Claude-in-Chrome-/releases/latest), download `browser-bridge-vX.Y.Z.zip` and unzip it somewhere you will keep it (for example `C:\tools\browser-bridge` or `~/browser-bridge`). It contains `extension/` and `server/browser-bridge-server.mjs`.
2. **Load the extension.** Open `chrome://extensions`, turn on *Developer mode*, press *Load unpacked*, choose the `extension` folder. Pin the icon.
3. **Connect it to Claude.**
   - *Claude Code:*
     ```bash
     claude mcp add browser-bridge -- node /full/path/to/browser-bridge/server/browser-bridge-server.mjs
     ```
   - *Claude Desktop:* add this to `claude_desktop_config.json` and restart it:
     ```json
     { "mcpServers": { "browser-bridge": { "command": "node", "args": ["/full/path/to/browser-bridge/server/browser-bridge-server.mjs"] } } }
     ```
4. **Pair once.** Run `node /full/path/to/browser-bridge/server/browser-bridge-server.mjs token`. In the extension popup open *Pair with the server*, paste the port and token, press *Save and connect*, and switch on *Allow Claude to connect*.
5. **Use it.** Open the page you want, click the extension icon, press **Share this tab**, then ask Claude, for example: *"Look at the tab I shared and tell me what the form asks for."*

Tip: for extra safety pin the server to your extension. Copy the extension ID from `chrome://extensions` and add `--extension-id <id>` to the server arguments.

**From source instead** (to read or change the code): `git clone`, `npm install`, then use `server/src/index.js` in place of `browser-bridge-server.mjs`. `npm run build` makes the one-file server in `dist/`.

**Updating:** download the new zip, replace the folders, and press the reload icon on the extension in `chrome://extensions`. Your settings stay.

## Blocked sites: you decide

Open the popup, *Blocked sites*. Every built-in group has its own switch, so you can turn any of them off, or all of them, or keep them all:

| Group | Sites |
|---|---|
| Google sign-in | accounts.google.com |
| Microsoft sign-in | login.microsoftonline.com, login.live.com |
| Apple ID | appleid.apple.com |
| PayPal | *.paypal.com |
| Stripe | dashboard.stripe.com, checkout.stripe.com, js.stripe.com |
| Google Pay | pay.google.com |

You can also add your own sites: type one (`example.com`, or `*.example.com` to include subdomains) and press Add, or press **Block this site** while you are on it. Each one has a Remove button. Switching a group off means Claude may act on that site in a tab you shared. Passwords and card numbers stay refused whatever you choose.

## Seeing a page like a person

Claude gets three ways to look at a page:

- `browser_screenshot`: the visible part, or `fullPage` (the whole page, top to bottom), or one element (`ref`), or `annotate` (red numbered boxes on every clickable thing, matching the refs, so what it sees and what it clicks are the same).
- `browser_layout`: how the page is built: blocks in reading order with position and size, columns and rows, fixed bars and pop-ups, headings and their size, images, and a design summary (fonts, text sizes, colours, accents, corner radii).
- `browser_snapshot`: the elements and text, grouped by page area (header, nav, main, aside, footer, dialog) with their position. Elements inside iframes are included.

## What Claude can do

| Tool | What it does |
|---|---|
| `browser_tabs` | List the tabs you shared |
| `browser_snapshot` | Read a tab: title, address, interactive elements with refs (`e12`, iframes included), position and page area of each, visible text |
| `browser_layout` | Structure, positions, headings, images, fonts and colours of the page |
| `browser_click` | Click an element by ref |
| `browser_type` | Type into a field or choose an option (never passwords) |
| `browser_press_key` | Enter, Escape, Tab, arrows, PageDown... |
| `browser_scroll` | Scroll up, down, top or bottom |
| `browser_screenshot` | A picture of the tab: visible part, full page, one element, or with numbered marks |
| `browser_navigate` | Go to an http(s) address (not on the blocked list) |
| `browser_history` | Back and forward |
| `browser_wait` | Wait for a time or for some text |

## Known limits

- Works with a Chromium browser on desktop. It is not on the Chrome Web Store yet: you load it unpacked from the downloaded zip.
- iframes are supported (up to 8 per page, from http/https sites that are not blocked, so payment-card frames are left out on purpose). Elements inside shadow DOM, and iframes that are empty or `about:blank`, are not listed yet. An element inside an iframe cannot be cropped on its own; use `annotate`.
- Full-page screenshots scroll the window and stitch up to 8 screens (Chrome allows about 2 captures a second, so it takes a few seconds). Pages that scroll inside an inner panel instead of the window are captured only as far as the window scrolls. A scrollbar may show in the picture.
- `browser_layout` describes the top page, not the inside of iframes.
- Clicks and keys are sent as page events, so a few sites that insist on "real" input may ignore them.
- One Claude app at a time can use the server (they share one port). Use `--port` for a second one.
- Screenshots need the tab visible: the tab is brought to the front of its window.
- No file upload, no downloads, no new tabs opened by Claude (links that open a new tab will not be followed).
- The token file is plain text in `~/.browser-bridge/config.json`. On Windows the file permissions are those of your user folder.

## Develop and test

```bash
npm test      # real Chromium + this extension + the real server, driven by an MCP client 
```
The test needs Playwright's Chromium (`npx playwright install chromium`). Set `PW_CHROMIUM` to use another Chromium binary. Chrome 137 and later branded builds ignore `--load-extension`, so use Chromium for tests.

Layout: `extension/` (Manifest V3, no build step), `server/` (MCP server), `scripts/` (one-file server build), `test/`.

**Release:** bump the version in `extension/manifest.json`, `package.json` and `server/package.json`, then `git tag vX.Y.Z && git push --tags`. The GitHub Action builds the zip and publishes it on the Releases page.

## License

MIT. See [LICENSE](LICENSE). Read [SECURITY.md](SECURITY.md) and [PRIVACY.md](PRIVACY.md).
