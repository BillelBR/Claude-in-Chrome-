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
- **Blocked sites.** A list (Google sign-in, Microsoft sign-in, PayPal, Stripe dashboard... editable) where Claude can never act, even in a shared tab. If a shared tab lands on one, sharing stops by itself.
- **Local only.** The server listens on `127.0.0.1`, accepts only the extension's own origin, and needs a secret token. No cloud service is involved. The code makes no network request other than to localhost and to the pages you shared.
- **No passwords.** Claude is refused when it tries to type in a password field, and password values are never read.
- **Activity log.** The popup lists what Claude did (action and site). Page content and typed text are never logged.
- **Page text is treated as untrusted** (see [SECURITY.md](SECURITY.md) for what that does and does not protect against).

## Install (about 3 minutes)

You need Chrome 116 or newer and Node.js 18 or newer.

1. **Get the code**
   ```bash
   git clone https://github.com/BillelBR/Claude-in-Chrome-.git browser-bridge
   cd browser-bridge && npm install
   ```
2. **Load the extension.** Open `chrome://extensions`, turn on *Developer mode*, press *Load unpacked*, choose the `extension` folder. Pin the icon.
3. **Connect it to Claude.**
   - *Claude Code:*
     ```bash
     claude mcp add browser-bridge -- node /full/path/to/browser-bridge/server/src/index.js
     ```
   - *Claude Desktop:* add this to `claude_desktop_config.json` and restart it:
     ```json
     { "mcpServers": { "browser-bridge": { "command": "node", "args": ["/full/path/to/browser-bridge/server/src/index.js"] } } }
     ```
4. **Pair once.** Run `node server/src/index.js token`. In the extension popup open *Pair with the server*, paste the port and token, press *Save and connect*, and switch on *Allow Claude to connect*.
5. **Use it.** Open the page you want, click the extension icon, press **Share this tab**, then ask Claude, for example: *"Look at the tab I shared and tell me what the form asks for."*

Tip: for extra safety pin the server to your extension. Copy the extension ID from `chrome://extensions` and add `--extension-id <id>` to the server arguments.

## What Claude can do

| Tool | What it does |
|---|---|
| `browser_tabs` | List the tabs you shared |
| `browser_snapshot` | Read a tab: title, address, interactive elements with refs (`e12`), visible text |
| `browser_click` | Click an element by ref |
| `browser_type` | Type into a field or choose an option (never passwords) |
| `browser_press_key` | Enter, Escape, Tab, arrows, PageDown... |
| `browser_scroll` | Scroll up, down, top or bottom |
| `browser_screenshot` | A picture of the visible part of the tab |
| `browser_navigate` | Go to an http(s) address (not on the blocked list) |
| `browser_history` | Back and forward |
| `browser_wait` | Wait for a time or for some text |

## Known limits (v0.1)

- Works with a Chromium browser on desktop. It is not on the Chrome Web Store yet: you load it unpacked.
- Elements inside iframes and shadow DOM are not listed yet.
- Clicks and keys are sent as page events, so a few sites that insist on "real" input may ignore them.
- One Claude app at a time can use the server (they share one port). Use `--port` for a second one.
- Screenshots need the tab visible: the tab is brought to the front of its window.
- No file upload, no downloads, no new tabs opened by Claude (links that open a new tab will not be followed).
- The token file is plain text in `~/.browser-bridge/config.json`. On Windows the file permissions are those of your user folder.

## Develop and test

```bash
npm test      # real Chromium + this extension + the real server, driven by an MCP client (28 checks)
```
The test needs Playwright's Chromium (`npx playwright install chromium`). Set `PW_CHROMIUM` to use another Chromium binary. Chrome 137 and later branded builds ignore `--load-extension`, so use Chromium for tests.

Layout: `extension/` (Manifest V3, no build step), `server/` (MCP server), `test/`.

## License

MIT. See [LICENSE](LICENSE). Read [SECURITY.md](SECURITY.md) and [PRIVACY.md](PRIVACY.md).
