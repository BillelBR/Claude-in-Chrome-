# Privacy

Browser Bridge for Claude has no server, no analytics and no telemetry.

- The extension talks only to `127.0.0.1` (the local MCP server) and to the web pages in tabs you shared.
- Page content you share is passed to the Claude app you connected (Claude Code or Claude Desktop). From there it is handled under **that app's** terms and privacy policy, because the page content becomes part of your conversation with Claude.
- Stored on your computer: your settings and the pairing token (extension local storage), the list of shared tabs and the activity log (cleared when Chrome closes), and the token file `~/.browser-bridge/config.json`.
- Nothing is sent to the author of this project.

With the optional powers switched on: file names and folders of uploads are shown to you in the approval window and are not logged; console messages and request addresses of a tab are held in memory only while that tab is watched (never written to disk, never sent anywhere except to the Claude app you connected, in answer to Claude's request); download file paths are given to Claude so it can find the file.
