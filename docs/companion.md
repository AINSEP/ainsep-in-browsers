# AINSEP in Browsers companion

The companion connects the browser's Native Messaging stream to local MCP stdio clients through a private Unix socket. The extension owns the browser session and decides which tabs and actions each client can use.

## Register for Google Chrome

1. Load [AINSEP in Browsers](extension.md) unpacked and copy its extension ID from `chrome://extensions`.
2. From the checkout root or extracted portable ZIP, substitute that ID and run the installer with Node.js 22 or later.

   ```sh
   node src/companion/ainsep.mjs install YOUR_EXTENSION_ID
   ```

The extension connects automatically on install, update and browser startup, without opening its sidebar. If the host is not registered yet or the connection drops, it keeps retrying with backoff. The sidebar shows a toast when the status changes. Open **⋯ → Settings → Companion** to see the status and install command or to change the connection. **Disconnect companion** disables automatic connection across restarts until you reconnect. Every new MCP connection starts with its own empty set of tab grants.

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

Firefox connects automatically after registration. Add `--browser firefox` to the MCP command. Chrome and Firefox use separate host registrations and sockets.

### Connect multiple browser profiles

Use a different companion alias for each profile of the same browser you want to connect. Register a host for the alias. In that browser profile, use **⋯ → Settings → Companion** to disconnect, save the alias under **Companion profile**, and reconnect.

```sh
node src/companion/ainsep.mjs install YOUR_EXTENSION_ID --profile work
```

Configure that profile's MCP server with `mcp --profile work`. Use up to 24 lowercase letters, numbers, or underscores, starting with a letter. A blank field connects to the default companion. Each alias has its own socket and tab sessions.

## Discover the installed companion

`install` publishes `~/.local/share/ainsep/companion.json` on macOS and Linux. The Windows discovery location is `%LOCALAPPDATA%\ainsep\companion.json`, or `%USERPROFILE%\AppData\Local\ainsep\companion.json` if `LOCALAPPDATA` is unset. Native host registration currently supports macOS and Linux only.

This file is the supported way for host apps and agent plugins to find the companion. Read it at each MCP server launch, or run `node src/companion/ainsep.mjs locate` if you already know where an AINSEP CLI is. `locate` prints only the discovery JSON to stdout. When no companion has been registered it exits non-zero and prints the install command to stderr. Do not vendor or copy `src/companion` into a host app or plugin.

```json
{
  "schema": 1,
  "node": "/absolute/path/to/node",
  "entry": "/absolute/path/to/ainsep-in-browsers/src/companion/ainsep.mjs",
  "version": "0.7.0",
  "bridgeVersion": 14,
  "browsers": [
    {
      "name": "chrome",
      "alias": "",
      "manifest": "/home/alex/.config/google-chrome/NativeMessagingHosts/com.ainsep.browser.json"
    }
  ]
}
```

`schema` describes the file format. `version` is the installed AINSEP package version and `bridgeVersion` is its browser bridge protocol version. A host can check the latter against the minimum it needs. The `browsers` array describes registrations, not live connections. The empty alias means the default profile.

Each successful install atomically replaces the file with the Node executable and companion entry from that install, preserving registrations for other browser and alias pairs. When you update or move AINSEP, rerun `install` for each registration you still use, reload the updated extension, and restart the MCP server.

To remove a registration, use `node src/companion/ainsep.mjs uninstall` with the same `--browser`, `--profile`, and `--user-data-dir` options used to install it. For the default Chrome registration, no options are needed. Uninstall removes that native host manifest, launcher, and discovery entry. It deletes `companion.json` when the last entry is removed. It does not uninstall the browser extension.

## Configure MCP

The [AINSEP agent plugin](../agent-plugin/README.md) discovers the installed companion at startup. For a host app with its own MCP configuration, use the record's `node` as the stdio server command and `[entry, "mcp"]` as the argument array. Pass each argument separately so paths containing spaces work. Append `["--browser", "firefox"]` to pick Firefox, or `["--profile", "work"]` to start on a named profile.

Enable `browser_list_tabs` and `browser_snapshot` for basic reads, `browser_open` for new tabs, and `browser_request_tab` for existing tabs. Enable the action tools you want the agent to use. `browser_batch` can run any step listed in its schema. Page actions on shared tabs run without AINSEP approval prompts. If a call times out, inspect the page state before retrying. The companion uses a 256 KiB message budget and chunks file transfers. Request a smaller `imageBytes` if your client needs a smaller screenshot. Clients set their own call timeouts.

## Browser selection

Connect AINSEP in each browser profile you want to use. From a single MCP session, call `list_connected_browsers` to see the live browser targets and profile aliases in the local companion socket directory. Call `select_browser` or `switch_browser` with a browser target and, for a named connection, its profile alias. Each profile retains its own tab shares and references. When switching engines, call `tools/list` again to see the selected browser's capabilities.

After requesting a login or verification handoff, call `browser_handoff` with `action: "wait"` on the same tab. The call resolves when the user chooses **Continue** or the extension recognizes the completed sign-in after a document change. A client can use `status` if its own request timeout ends the wait.

## Tool deadlines

The companion sets an absolute deadline when it accepts a call. It allows 110 seconds per step in `browser_batch` or per field in `browser_fill_form` and `browser_form_fill`. `browser_handoff` with `wait` can continue until the user resumes or cancels. Other calls use the 110-second deadline. A client may end the call sooner with its own timeout.

At the companion deadline, a batch or form returns a normal MCP `structuredContent` result with `complete: false`, `status: 'inspect_before_continuing'`, the completed `entries` (or `[]`), and an `error` explaining the uncertain delivery. When another step remains, the result includes `failedTool` for a batch or the one-based `failedField` for a form. Forms also return `tabId`. If the receipts exceed the wire budget, `omittedEntries` reports how many were left out. Inspect the page before continuing or retrying. Other tools return an MCP timeout error.
