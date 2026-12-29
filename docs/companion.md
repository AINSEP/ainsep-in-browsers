# AINSEP in Browsers companion

The companion connects the browser's Native Messaging stream to local MCP stdio clients through a private Unix socket. The extension owns the browser session and decides which tabs and actions each client can use.

## Enable browser control from a host app

1. Read [the per-user discovery file](#discover-the-installed-companion). If it is missing, older than the version or bridge you need, or missing the desired browser and profile registration, run the shared installer with Node.js 22 or newer. Do not vendor private copies of the companion. A host can ship the small standalone [installer bootstrap](../src/companion/self-install.mjs) from a trusted revision without shipping a private runtime.
2. Run one command, for example `node self-install.mjs -- --browser firefox`. The bootstrap downloads the checksum and release archive, verifies the SHA-256, then extracts and runs the installer without prompting. The host can pin a release with `--version <version>`. The same operation is available as `node src/companion/ainsep.mjs self-install` from an existing trusted AINSEP CLI.
3. After success, ask the user to add AINSEP in Browsers from the [Chrome Web Store (listing pending)](https://chromewebstore.google.com/) or [Firefox Add-ons (listing pending)](https://addons.mozilla.org/). These are store homepages until there are listing URLs. The installer does not need the browser or extension installed and does not install the extension for the user.
4. Read discovery again and launch the recorded `node` with `entry`, `mcp`, and the browser/profile arguments as separate arguments. Restart existing MCP processes after an upgrade.

If the MCP client already asks the user to approve tool calls, it can set
`capabilities.experimental["com.ainsep.tool-approvals"]` to `{"enabled": true}`
in its MCP `initialize` request. This uses the client's approval for delete and
grant-access actions. Payment, buy and card form actions still use the AINSEP
sidebar. Clients without the capability continue to use AINSEP approval cards.

GitHub Releases is the only download source. Use these URL patterns:

- Latest published release → `https://github.com/AINSEP/ainsep-in-browsers/releases/latest/download/ainsep-shared-installer.tar.gz`
- Fixed release → `https://github.com/AINSEP/ainsep-in-browsers/releases/download/v<version>/ainsep-shared-installer.tar.gz`

The checksum asset is `ainsep-shared-installer.tar.gz.sha256` in the same release. The bootstrap verifies the archive before extracting or executing any of its contents. Hosts can also pass a trusted expected digest with `--sha256 <hex>`; this avoids fetching or trusting an adjacent checksum at install time.

For an offline backup, ship the unmodified archive and its checksum from the same release, or pin its digest in the host. Pass the file path explicitly. The `--archive` option also accepts an HTTPS URL. A stale backup leaves a newer installed version or bridge untouched.

```sh
node self-install.mjs --archive "/path/to/ainsep-shared-installer.tar.gz" -- --browser firefox --profile work
```

To install from an already verified and extracted archive, run `node src/companion/ainsep.mjs install --silent --json`. Without a browser or extension ID this installs just the shared runtime. Use repeatable `--browser` options (or `--browser all`) to pre-register native messaging. The targets are `chrome`, `chromium`, `chrome-for-testing`, and `firefox`. Firefox uses its stable add-on ID by default. For any Chromium-family targets, pass the exact extension ID using `--chrome-id <id>`. There is no Chrome store ID to assume until the extension has a listing. Use repeated invocations with different aliases to register multiple profiles for one browser.

Silent installs write one JSON object with `status`, `version`, `bridgeVersion` and `entry`. Status is `installed`, `upgraded`, `unchanged` (the runtime was already current), `repaired` (the recorded runtime entry or Node executable was missing), or `newer-present` (the reported runtime is already newer). A repeated install with unchanged registration is a no-op. An explicit browser or profile is registered against the installed runtime even when the status is `newer-present`. If the newer runtime or its recorded Node executable is missing, the registration exits nonzero. A real failure exits nonzero with a message on stderr.

## Register for Google Chrome

1. Load [AINSEP in Browsers](extension.md) unpacked and copy its extension ID from `chrome://extensions`.
2. From the checkout root or extracted portable ZIP, substitute that ID and run the installer with Node.js 22 or later.

   ```sh
   node src/companion/ainsep.mjs install YOUR_EXTENSION_ID
   ```

The extension connects automatically on install, update and browser startup, without opening its sidebar. If the host is not registered yet or the connection drops, it keeps retrying with backoff. The sidebar shows a toast when the status changes. Open **⋯ → Settings → Companion** to see the status and install command or to change the connection. **Disconnect companion** disables automatic connection across restarts until you reconnect. Every new MCP connection starts with its own empty set of tab grants.

Append `--dry-run` to show the exact installation paths and extension ID before writing. The installer supports Google Chrome, Chromium, Chrome for Testing and Firefox on macOS and Linux. It registers only the specified extension ID and writes a user-local launcher. Once installed, the shared runtime does not depend on the checkout or archive. If your launcher points to `apps/chrome-native-host/ainsep.mjs`, re-run `install` with the command above. The old entry works for one release.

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

Use a different companion alias for each profile of the same browser you want to connect. Register a host for the alias. In that browser profile, use **⋯ → Settings → Companion** to save the alias under **Companion profile**. An enabled companion reconnects using the saved alias. The change closes all current MCP browser sessions for that extension.

```sh
node src/companion/ainsep.mjs install YOUR_EXTENSION_ID --profile work
```

Configure that profile's MCP server with `mcp --profile work`. Use up to 24 lowercase letters, numbers, or underscores, starting with a letter. A blank field connects to the default companion. Each alias has its own socket and tab sessions.

## Discover the installed companion

`install` publishes `~/.local/share/ainsep/companion.json` on macOS and Linux. The Windows discovery location is `%LOCALAPPDATA%\ainsep\companion.json`, or `%USERPROFILE%\AppData\Local\ainsep\companion.json` if `LOCALAPPDATA` is unset. Native host registration currently supports macOS and Linux only.

This file is the supported way for host apps and agent plugins to find the companion. Read it at each MCP server launch, or run `node src/companion/ainsep.mjs locate` if you already know where an AINSEP CLI is. `locate` prints only the discovery JSON to stdout. When there is no discovery file it exits non-zero and prints the install command to stderr. Do not vendor or copy `src/companion` into a host app or plugin.

```json
{
  "schema": 1,
  "node": "/absolute/path/to/node",
  "entry": "/absolute/path/to/ainsep/companion/0.7.0/bridge-26/src/companion/ainsep.mjs",
  "version": "0.7.0",
  "bridgeVersion": 26,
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

The shared runtime lives at `companion/<version>/bridge-<bridgeVersion>/` next to `companion.json`. All hosts use the same recorded entry. Upgrades keep existing browser and alias registrations and atomically switch discovery to the new runtime. An existing pre-shared discovery record stays usable until a newer install replaces it. If either the installed package version or bridge version is greater than the candidate, the installer keeps that runtime and uses it for any requested registrations.

To remove a registration, use `node src/companion/ainsep.mjs uninstall` with the same `--browser`, `--profile`, and `--user-data-dir` options used to install it. For the default Chrome registration, no options are needed. Uninstall removes that native host manifest, launcher, and registration from discovery. The shared runtime and its discovery record remain available even if the browser list is empty. It does not uninstall the browser extension.

## Saved model keys

On macOS, a companion with bridge version 22 or later keeps the API keys saved in the sidebar in the login Keychain, under the service `ainsep-model-keys`. It passes each key to `/usr/bin/security` on standard input, never as a process argument. Older companions and other systems leave keys in browser session storage. Upgrade the companion to keep keys across browser restarts.

The Keychain does not hide these items from other programs that run under your account. Any of them can read an item made by `/usr/bin/security`, without a prompt.

## Configure MCP

The [AINSEP agent plugin](../agent-plugin/README.md) discovers the installed companion at startup. For a host app with its own MCP configuration, use the record's `node` as the stdio server command and `[entry, "mcp"]` as the argument array. Pass each argument separately so paths containing spaces work. Append `["--browser", "firefox"]` to pick Firefox, or `["--profile", "work"]` to start on a named profile.

Enable `browser_list_tabs` and `browser_snapshot` for basic reads, `browser_open` for new tabs and for reading several pages in one call, and `browser_request_tab` for existing tabs. An agent can list every open web tab in the profile and use one without a step in the sidebar. After a client restart, `browser_request_tab` with the earlier `sessionKey` takes back that session's tabs. See [Continue a session after a client restarts](extension.md#continue-a-session-after-a-client-restarts). Enable the action tools you want the agent to use. `browser_batch` can run any step listed in its schema. Page actions on shared tabs run without AINSEP approval prompts. If a call times out, inspect the page state before retrying. The companion uses a 1 MiB message budget and chunks file transfers. Request a smaller `imageBytes` if your client needs a smaller screenshot. Clients set their own call timeouts.

## Browser selection

Connect AINSEP in each browser profile you want to use. From a single MCP session, call `list_connected_browsers` to see the live browser targets and profile aliases in the local companion socket directory. Call `select_browser` or `switch_browser` with a browser target and, for a named connection, its profile alias. Each profile retains its own tab shares and references. When switching engines, call `tools/list` again to see the selected browser's capabilities.

A browser on another bridge version is not listed or selectable. `list_connected_browsers` names it under `versionMismatch`, and errors about an unreachable browser end with the same advice. Restart or reconnect the MCP client if the MCP server is the older side. Update and reload the extension if the browser is older.

After requesting a login or verification handoff, call `browser_handoff` with `action: "wait"` on the same tab. The call resolves when the user chooses **Continue** or the extension recognizes the completed sign-in after a document change. A client can use `status` if its own request timeout ends the wait.

## Tool deadlines

The companion sets an absolute deadline when it accepts a call. It allows 110 seconds per step in `browser_batch` or per field in `browser_fill_form` and `browser_form_fill`. `browser_handoff` with `wait` can continue until the user resumes or cancels. Other calls use the 110-second deadline. A client may end the call sooner with its own timeout.

At the companion deadline, a batch or form returns a normal MCP `structuredContent` result with `complete: false`, `status: 'inspect_before_continuing'`, the completed `entries` (or `[]`), and an `error` explaining the uncertain delivery. When another step remains, the result includes `failedTool` for a batch or the one-based `failedField` for a form. Forms also return `tabId`. If the receipts exceed the wire budget, `omittedEntries` reports how many were left out. Inspect the page before continuing or retrying. Other tools return an MCP timeout error.
