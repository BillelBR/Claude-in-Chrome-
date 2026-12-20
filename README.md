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
4. **Pair once.** Run `node /full/path/to/browser-bridge/server/browser-bridge-server.mjs token --copy`. That puts one line (`bb1:17615:…`) on your clipboard. In the extension popup open *Pair with the server*, paste it in *Pairing string*, press *Save and connect*, and switch on *Allow Claude to connect*.
   The token is 256 random bits from your operating system's secure generator, made on first run and kept in `~/.browser-bridge/config.json`. It cannot be guessed. Five wrong tokens in a minute lock the server's door for a minute. `token --new` makes a new one (pair again after restarting Claude).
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

## Powers (all off by default) and approvals

Open the popup, **Powers**. Each one is a switch you turn on only if you need it:

| Power | What it allows | Note |
|---|---|---|
| New tabs | Claude opens tabs; links that open a tab are followed and shared | Claude can close only tabs it (or a shared page) opened |
| Downloads | Download a file by address and see downloads | You approve each download. With the power off, a download that Claude's click starts is cancelled |
| Uploads | Attach a file from your computer to a page | You see the file name, folder, size and site, and approve **each file**. Secret-looking files and files over 10 MB are never sent |
| Real mouse and keyboard | Clicks, typing, keys and mouse moves that the page cannot tell from yours (also drag, double click, Ctrl+A...) | Uses Chrome's debugger: Chrome shows a "debugging" bar while it is used |
| Console and network | Read console messages and the list of requests of a tab | Addresses and statuses only. No headers, cookies or bodies. Secret-looking query values are hidden. Same debugging bar |

**Ask me before...** (popup, same section): *risky actions* (default: buttons and links whose name says delete, pay, buy, order, send, post, publish, submit, confirm, and the French and Arabic equivalents), *every click and typing*, or *nothing*. A small window made by the extension (not by the page) shows what Claude wants to do and where; you choose *Don't allow*, *Allow once*, or *Allow on this site for 10 minutes*. No answer in 2 minutes, or closing the window, counts as no. If you say no, Claude is told not to try again.

Uploads and downloads always ask, whatever you chose.

## Seeing a page like a person, and reading a design precisely

Claude works from the whole to the detail:

1. **The overall picture.** `browser_screenshot` (visible part, `fullPage`, or `annotate` for numbered boxes matching the refs) and `browser_layout`: the blocks of the page in reading order with position and size, columns and rows, padding, gaps, corner radius, shadow and colour of each block, fixed bars and pop-ups, headings, images, and a design summary: what is really painted on screen (sampled, so a dark app is reported as dark), fonts, sizes, weights, text colours, accent colours, radii, shadows, borders, the spacing values in use, and the most used **text styles** (font, size, line height, weight, colour, with an example). `ref` limits it to one part.
2. **The detail.** `browser_screenshot` with `region` (a rectangle in page coordinates) gives that part at the screen's own pixels, lossless, and `zoom` enlarges it (1 to 4) so small text and fine details can be read. `maxWidth` keeps more detail in the other pictures.
3. **The exact values.** `browser_inspect` (by ref, or by position) returns everything a designer needs for one element as the browser computed it: font, colours, background, border, radii, padding, margin, shadow, flex/grid, the measured gaps between its children and its three parent boxes. `browser_colors` returns the exact colour of pixels and the palette of a region.

Numbers from the page's own structure (`layout`, `inspect`) are exact. What Claude only sees in a picture is an estimate. Where a page draws on a canvas, an image or a video (Figma's canvas, a map, a photo), the page has no structure to read: `browser_colors` still gives exact colours, and screenshots with `region` and `zoom` show the details. In Figma, select a layer and read its values (size, fill, font) from the properties panel with `browser_snapshot` (raise `maxText`).

`browser_snapshot` also lists elements with their position and page area (header, nav, main, aside, footer, dialog), including inside iframes and open shadow roots.

## What Claude can do

| Tool | What it does |
|---|---|
| `browser_tabs` | List the tabs you shared |
| `browser_snapshot` | Read a tab: title, address, interactive elements with refs (`e12`, iframes included), position and page area of each, visible text |
| `browser_layout` | Structure in reading order with position, size, padding, gap, radius, shadow and colour; headings; images; design summary and text styles |
| `browser_find` | Where some text is on the page (position, centre, and the ref that holds it): finds things that are not in the element list, such as layer names |
| `browser_inspect` | Every computed style of one element (by ref or position) |
| `browser_colors` | Exact colours of pixels and palette of a region, as painted (works on canvas) |
| `browser_click` | Click an element by ref (`real` = a real mouse click) |
| `browser_type` | Type into a field or choose an option (never passwords or card numbers; `real` = real keyboard) |
| `browser_press_key` | Enter, Escape, Tab, arrows, PageDown... (`real` also accepts Ctrl+A, Shift+Tab...) |
| `browser_scroll` | Scroll up, down, top or bottom |
| `browser_new_tab`, `browser_close_tab` | Open a tab (shared at once); close one Claude opened (New tabs power) |
| `browser_download`, `browser_downloads` | Download by address; list downloads and their file paths (Downloads power) |
| `browser_upload` | Attach a file to a file input, after you approve it (Uploads power) |
| `browser_mouse` | Real click, double click, right click, hover, drag at page coordinates (Real input power) |
| `browser_console`, `browser_network` | Console messages and requests of a tab (Console and network power) |
| `browser_screenshot` | A picture of the tab: visible part, full page, one element, a zoomable region at full resolution, or with numbered marks |
| `browser_navigate` | Go to an http(s) address (not on the blocked list) |
| `browser_history` | Back and forward |
| `browser_wait` | Wait for a time or for some text |

## Known limits

- Works with a Chromium browser on desktop. It is not on the Chrome Web Store yet: you load it unpacked from the downloaded zip.
- Shadow DOM: open shadow roots are read and used. Closed ones cannot be seen by any extension.
- iframes are supported (up to 8 per page, from http/https sites that are not blocked, so payment-card frames are left out on purpose). Elements inside shadow DOM, and iframes that are empty or `about:blank`, are not listed yet. An element inside an iframe cannot be cropped on its own; use `annotate`.
- Full-page screenshots scroll the window and stitch up to 8 screens (Chrome allows about 2 captures a second, so it takes a few seconds). Pages that scroll inside an inner panel instead of the window are captured only as far as the window scrolls. A scrollbar may show in the picture.
- `browser_layout` describes the top page, not the inside of iframes.
- Clicks and keys are sent as page events, so a few sites that insist on "real" input may ignore them.
- One Claude app at a time can use the server (they share one port). Use `--port` for a second one.
- Screenshots need the tab visible: the tab is brought to the front of its window.
- Drag-and-drop upload zones without a file input are not supported (use `browser_mouse` only for dragging on the page). Upload limit 10 MB.
- Real mouse and keyboard work on the top page; inside iframes a normal click is used. Console and network cover the top page.
- Chrome shows warnings at install (debugger, downloads) because these powers exist; they do nothing until you switch them on.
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
