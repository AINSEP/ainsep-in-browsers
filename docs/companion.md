# AINSEP in Browsers companion

The companion connects the browser's Native Messaging stream to local MCP stdio clients through a private Unix socket. The extension owns the browser session and decides which tabs and actions each client can use.

## Register for Google Chrome

1. Load [AINSEP in Browsers](extension.md) unpacked and copy its extension ID from `chrome://extensions`.
2. From the checkout root or extracted portable ZIP, substitute that ID and run the installer with Node.js 22 or later.

   ```sh
   node src/companion/ainsep.mjs install YOUR_EXTENSION_ID
   ```

3. Open the AINSEP sidebar, go to **Settings → External agents**, and choose **Connect companion**. If Chrome cannot find a newly registered host, restart Chrome.

Once enabled, the companion reconnects after a browser restart and retries brief disconnects. Every new MCP connection starts with its own empty set of tab grants. **Disconnect companion** disables automatic reconnection.

Append `--dry-run` to show the exact installation paths and extension ID before writing. The installer supports Google Chrome, Chromium, Chrome for Testing and Firefox on macOS and Linux. It registers only the specified extension ID and writes a user-local launcher. Rerun it if you move the checkout or change the Node executable. If your launcher points to `apps/chrome-native-host/ainsep.mjs`, re-run `install` with the command above. The old entry works for one release.

## Register for Chromium, Chrome for Testing or a separate profile directory

Pass `--browser chromium` or `--browser chrome-for-testing` to register with that browser's own Native Messaging directory instead of Google Chrome's. To register inside a browser started with `--user-data-dir`, also pass the same absolute directory. The host manifest is then written to `<dir>/NativeMessagingHosts/`.

```sh
node src/companion/ainsep.mjs install YOUR_EXTENSION_ID --browser chrome-for-testing --user-data-dir /absolute/path/to/profile
```

Add the same `--browser` value to the MCP command, for example `mcp --browser chrome-for-testing`. Each browser and alias gets its own launcher in `~/.local/share/ainsep/` and its own socket, so Chrome, Chromium and Chrome for Testing can stay connected at the same time. Google Chrome keeps the names earlier releases used. A second `--user-data-dir` for the same browser and alias is refused; give it a different `--profile` alias.

## Register for Mozilla Firefox

Load the Firefox build temporarily from `about:debugging#/runtime/this-firefox`. Register its stable add-on ID with Node.js 22 or later.

```sh
node src/companion/ainsep.mjs install ainsep-in-firefox@ainsep.local --browser firefox
```

Open the AINSEP sidebar, go to **Settings → External agents**, and choose **Connect companion**. Add `--browser firefox` to the MCP command. Chrome and Firefox use separate host registrations and sockets.

### Connect multiple browser profiles

Use a different companion alias for each profile of the same browser you want to connect. Register a host for the alias, then save the same alias under **Settings → External agents → Companion profile** in that profile before connecting.

```sh
node src/companion/ainsep.mjs install YOUR_EXTENSION_ID --profile work
```

Configure that profile's MCP server with `mcp --profile work`. Use up to 24 lowercase letters, numbers, or underscores, starting with a letter. A blank field connects to the default companion. Each alias has its own socket and tab sessions.

## Configure MCP

Configure any local MCP client with the absolute Node executable as the command and the absolute path to `ainsep.mjs` followed by `mcp` as its arguments.

```json
{
  "command": "/absolute/path/to/node",
  "args": ["/absolute/path/to/ainsep-in-browsers/src/companion/ainsep.mjs", "mcp"]
}
```

In DoItForMe, open **Integrations → External MCP**, add a **Stdio** server named **Ainsep**, and enter the same command and arguments. Grant read access to `browser_list_tabs` and `browser_snapshot`. Add `browser_find`, `browser_element`, and the other reads as needed. Grant write access to `browser_request_tab` and the actions you want the agent to use. Granting `browser_batch` lets it request any action listed in that tool's schema. Each browser write still prompts for review. Select Claude Code in DoItForMe and ask it to request a tab through Ainsep. Approve requested page actions in the Ainsep side panel. If the client times out, inspect the page state before retrying. Ainsep compresses screenshots to 14 KB of base64 data for the DoItForMe client so its MCP media limit admits them.

DoItForMe currently gives each MCP tool call 30 seconds, including a batch and its approval prompts.

For Codex or Claude Code, register the same command from your terminal. Replace the paths with your local paths.

```sh
codex mcp add ainsep -- /absolute/path/to/node "/absolute/path/to/ainsep-in-browsers/src/companion/ainsep.mjs" mcp
claude mcp add --transport stdio ainsep -- /absolute/path/to/node "/absolute/path/to/ainsep-in-browsers/src/companion/ainsep.mjs" mcp
```

## Tool deadlines

The companion sets an absolute deadline when it accepts a call. It allows 110 seconds per approval opportunity, with a 110-second minimum and a six-opportunity cap. `browser_batch` counts steps that can prompt for approval. `browser_fill_form` counts fields. Each approval still expires after 100 seconds. A client may end the call sooner with its own timeout.

At the companion deadline, a batch or form returns a normal MCP `structuredContent` result with `complete: false`, `status: 'inspect_before_continuing'`, the completed `entries` (or `[]`), and an `error` explaining the uncertain delivery. When another step remains, the result includes `failedTool` for a batch or the one-based `failedField` for a form. Forms also return `tabId`. Inspect the page before continuing or retrying. Other tools return an MCP timeout error.
