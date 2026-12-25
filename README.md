<p align="center"><img src="assets/brand/ainsep-logo.png" width="96" height="96" alt="AINSEP logo"></p>

# AINSEP in Browsers

AINSEP lets external MCP agents work in your signed-in Chrome or Firefox browser. An agent can open an HTTP(S) site in a new tab, or find and use a tab you already have open, and act without a site or action approval prompt. Tabs stay shared with their owning session across site changes. The sidebar and local MCP companion use the same browser tools. Chrome 123 or later is required.

## Install in Chrome

From a source checkout, run `npm ci` and `npm run build:dev` before loading either browser package.

1. Open `chrome://extensions` and enable Developer mode.
2. Choose **Load unpacked** and select `dist/chrome` from a checkout or `apps/chrome-extension` from the extracted portable ZIP.
3. Choose **Open AINSEP** from the toolbar. **Agents** opens by default and remembers your last tab. It shows connected agents and their work. Sidebar Chat is coming soon. The **Task history** icon opens Activity. The **⋯** menu opens Settings or Shortcuts and workflows. The native companion connects automatically when installed. Find its controls, the current tab and visual recording in Settings.
4. Connect an MCP client and ask it to open a site or use a tab you already have open. Both browser packages declare host access at installation.

On macOS and Linux, the companion uses Node.js 22 or later. [Extension guide](docs/extension.md) · [Companion setup](docs/companion.md)

## Install temporarily in Firefox

Use Firefox 153 or later. Open `about:debugging#/runtime/this-firefox` and choose **Load Temporary Add-on**. Select `dist/firefox/manifest.json` from a checkout, the Firefox XPI from `dist/release/`, or `apps/firefox-extension/manifest.json` from the extracted ZIP. Open the AINSEP toolbar action to show the Firefox sidebar.

Firefox supports tab sharing, accessibility tree reads, synthetic pointer and keyboard input, JavaScript evaluation, console and network logs, and the local companion. Its MCP tool list reflects the tools the Firefox build supports. For a separate Firefox connection, follow the [Firefox companion registration](docs/companion.md#register-for-mozilla-firefox).

## Use another local AI client

The AINSEP agent plugin covers tool discovery, opening and sharing tabs, and verifying actions. It starts the companion registered on the same machine. [Agent plugin setup](agent-plugin/README.md)

Host apps can offer an **Enable browser control** button. Check the per-user `companion.json` and run the verified shared installer if it is missing or older than you need. Once setup succeeds, tell the user to add AINSEP from the [Chrome Web Store (listing pending)](https://chromewebstore.google.com/) or [Firefox Add-ons (listing pending)](https://addons.mozilla.org/). At MCP startup, launch the recorded `node` with `entry` and `mcp` as separate arguments. Hosts must not vendor private copies of the companion. [Host setup, release downloads and offline backups](docs/companion.md#enable-browser-control-from-a-host-app)

The companion connects automatically. If you turned it off, choose **Connect companion** in **⋯ → Settings → Companion**. The agent can call `browser_open` and snapshot the returned tab immediately after it loads. To use a tab you already have, ask the agent to request it, activate the tab and choose **Share with MCP session**. For Firefox, add `"--browser", "firefox"` after `"mcp"` in the client arguments. [Client-specific setup](docs/companion.md)

## Build and verify from source

- `npm test` runs the controller, provider, and MCP tests.
- After `npm ci`, `npm run test:coverage` measures the shipped JavaScript and release builder and writes coverage reports under `dist/coverage/`. `npm run test:coverage:check` requires every measured file to reach 100% line, branch, function and statement coverage. The baseline requires 100% in both aggregate reports and forbids per-file floors. Each coverage-ignore directive requires a reason after `--` in the same comment. The ignore count must match the baseline and can only shrink. `npm run test:coverage:chrome` also collects a report from the Chromium smoke test.
- `npm run smoke` checks the extension and companion in an isolated Playwright Chromium or Chrome for Testing profile against local fixtures. Set `AINSEP_CHROME` to the browser binary.
- `npm run lint` runs ESLint. The limits are 50 lines per function, cyclomatic and cognitive complexity of 11, three parameters, and three levels of nesting. See `AGENTS.md` for function-length exemptions. `eslint-suppressions.json` stays empty.
- `npm run format` and `npm run format:check` apply Prettier to new files. Files listed in `.prettierignore` predate the formatter and are not reformatted in bulk.
- `npm run lint:firefox` builds the release, which runs `web-ext lint` on the staged Firefox add-on before packaging the XPI. `node scripts/lint-firefox.mjs` lints an already built XPI. Errors fail; warnings list Chrome-only APIs that shared code still references.
- CI (`.github/workflows/ci.yml`) runs `npm test`, the coverage ratchet, the three linters, and `npm run smoke:release` in headless Chrome for Testing on Node 22.
- After `npm ci`, `npm run build` uses the system `zip` and `unzip` commands to produce a Chrome extension ZIP, Firefox XPI, agent plugin ZIP, and portable ZIP containing both extensions, the companion, and the agent plugin sources. It checks the package imports and runs `web-ext lint` before writing the archives and checksums to `dist/release/`. It also builds the shared installer archive with both extension packages and a SHA-256 sidecar.
- From a source checkout, run `npm ci` and `npm run build:dev` to build unpacked packages in `dist/chrome` and `dist/firefox`. Add `-- --watch` to rebuild on source changes. To build one browser, run `node scripts/build.mjs --browser chrome --mode dev` or use `firefox` for the browser.
- `npm run smoke:release` builds the archives and tests the extracted extension and companion before writing them to `dist/release/`.
- `npm run smoke:firefox` builds and exercises the temporary Firefox add-on and its native companion with a loopback fixture. Set `AINSEP_FIREFOX` if Firefox is installed outside the standard macOS app location. Set `AINSEP_GECKODRIVER` to test through geckodriver.
- `node test/e2e/headed-demo.mjs dist/release/ainsep-in-browsers-0.7.0-portable.zip` runs the visible macOS Chromium demo in a temporary profile.

The Chromium checks use Playwright's bundled browser from its cache. `AINSEP_CHROME` can point to that executable or a separate Chrome for Testing build. Use a disposable test profile for hand-checks and reserve the regular Chrome app and profile for personal browsing.

The agent scenario suite drives the packaged extensions through MCP and the native companion against local fixtures. It covers opening a page for the agent and acting on it, typing, scrolling, same-site and cross-site navigation, history, sensitive-field guards and masking, and screenshot geometry at DPR 1 and 2 where supported. CI runs the scenarios headless and adds a pass, fail, or skip table to the job summary. Phase-B scenarios cover dialog and debugger leases, partial batch and form receipts, sensitive actions and handoff, workflow recording, Firefox native reconnect, shadow DOM, and stale node identity across frames.

After `npm ci` and `node scripts/release.mjs`, set `PORTABLE_ZIP` to the built archive and run either command with paths to the test browser binaries.

```sh
AINSEP_CHROME=/path/to/chrome-for-testing node test/e2e/scenarios/run.mjs "$PORTABLE_ZIP" --browser chrome --dpr 1,2
AINSEP_FIREFOX=/path/to/firefox AINSEP_GECKODRIVER=/path/to/geckodriver node test/e2e/scenarios/run.mjs "$PORTABLE_ZIP" --browser firefox --dpr 1,2
```

The runner writes JSON and Markdown reports and tails of failed runs under `dist/scenarios/<browser>/`. Use `--out <dir>` to change that location or `--only <id,id>` to select scenarios.

The portable ZIP contains the unpacked packages under `apps/chrome-extension/` and `apps/firefox-extension/`, the CLI and its protocol under `src/`, and the documentation and agent plugin sources. Extract it first and follow the local install steps above.

If you previously installed from `apps/chrome-native-host/ainsep.mjs`, re-run `install` from `src/companion/ainsep.mjs` and switch your MCP client to companion discovery. The old entry keeps existing launchers working for one release.

Chrome advertises 54 MCP tools. Firefox advertises 50 MCP tools. The packaged smoke tests exercise agent-opened tabs, prompt-free clicks, cross-site history, stale references, reconnect, and Stop.

In the earlier 0.6.0 live run with a regular Chrome 158 profile and the native companion, a local MCP client discovered 32 tools. The client shared a loopback fixture, read its button, verified that Chrome delivered a trusted click after sidebar approval, and released the tab. The first share request appeared after one sidebar reopen.

## Brand assets

`assets/brand/ainsep-logo.png` is the 1216 × 1216 master of the AINSEP logo, with transparent corners. The extension icons in `src/core/icons/` (16, 32, 48 and 128 px) are downscaled from it. The 16 and 32 px icons enlarge the "A" slightly so it stays legible in the toolbar.

## Capabilities

| Capability | AINSEP in Browsers |
| --- | --- |
| Connected agents | Connect a local MCP client through the companion and follow its steps in **Agents**. Sidebar Chat is coming soon. |
| Page inspection | Bounded snapshots, readable page text or Markdown, search, waits, structured extraction, and assertions. Open shadow roots are inspectable. Sharing a tab covers its cross-origin, blank and `srcdoc` frames, so an agent can read them and act in them. |
| Browser actions | Click, type, select, check, scroll, navigate, traverse history, resize the window, and fill multiple fields by ref or label with `browser_form_fill`. Both browsers support screenshot-bound gestures, coordinate mouse input, and focused keyboard input. Chrome sends trusted events and supports JavaScript dialogs. Firefox sends synthetic input events. The page-action guards require manual handoff for password fields and detected payment or credential actions. |
| Multiple sites and profiles | List and search every open web tab with `browser_list_tabs` (`all` or `query`), and use one with `browser_request_tab` and its `tabId`. Open a background tab with `browser_open`, in the window that holds the session's latest tab. Open and read several pages in one call with its `urls` and `read` options. After a client restart, take back the session's tabs with `browser_request_tab` and its `sessionKey`. Or open a child with `browser_tab`. Shared tabs retain ownership across origins and navigation invalidates references. Use `list_connected_browsers` and `select_browser` or `switch_browser` to route one MCP session among connected profile aliases. |
| Screenshots and recordings | Chrome captures masked viewport, regional, element, and stable full-page images. The sidebar and `browser_record` export masked WebM and GIF clips with optional pointer, click and caption overlays. Clips can follow navigation on the recording's site. |
| Login and verification handoff | Use `browser_handoff` to pause and wait for **Continue** or a detected signed-in page. The sidebar also has **Take over**. Pause and resume a whole task with `browser_handoff` actions `pause_task` and `resume_task`. Desktop alerts are on by default for handoffs and finished tasks. Change them in **Settings → Desktop alerts**. |
| Files and diagnostics | Upload staged attachments or companion-local files on Chrome and Firefox. Chrome can also attach a masked viewport screenshot. Both browsers save files from HTTP(S) URLs and export PDFs; completed saves and staged attachments become reusable artifacts with portable IDs. Firefox opens its save dialog. Both browsers sample console and network counts with `browser_diagnostics`. Chrome detail can include source positions. |
| Workflows | Use **Shortcuts and workflows** or `browser_shortcuts` to manage saved prompts, replay workflows, and see their latest recorded outcomes. Saved items grow to the browser storage quota. Scheduled page checks are read-only. |
| Saved workflows                | Agents use `browser_shortcuts` to create and schedule page checks and record workflows in the same store as the sidebar.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Browser history and bookmarks  | Search or browse the browser’s saved visits and bookmarks with `browser_history`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Site storage                   | Use `browser_storage` for application cookies, local storage, session storage and IndexedDB in the shared document. Sensitive values are marked hidden.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Developer tooling | Inspect browser timing and Core Web Vitals, and record performance traces. Chrome and Firefox evaluate JavaScript in the shared page and read console messages, uncaught exceptions, and network request metadata. Console subscriptions deliver live page messages through MCP. Chrome can also include associated service workers. Chrome also supports script logpoints, `browser_emulate` for tab emulation, and `browser_webauthn` for disposable passkey testing. Use `browser_network` to look up requests, export a redacted HAR, block requests or replace response bodies. Chrome can also fulfill requests from fixtures. |

**Agents** shows each client’s shared tabs and steps and lets you stop individual clients. The tab glow, pill and yellow **AINSEP** group are temporary indicators of tool activity, not of whether a tab is shared. Activity and `browser_history` with `action: "list_tasks"` show saved task prompts, tabs, steps, outcomes and results. The companion keeps its 256 KiB message budget, chunks file transfers, and preserves oversized batch step results as session artifacts. Clients can set their own call timeouts.

The sidebar follows the system appearance and browser language by default. Change either preference in **Settings**. The sidebar is available in English, Spanish, Brazilian Portuguese, French, German, Japanese, Korean, Simplified and Traditional Chinese, Vietnamese, Thai, Hindi and Swahili. Give instructions in your MCP client while sidebar Chat is disabled. The existing MCP chat tools remain available, but the sidebar does not send or display chat messages.

| Tool | Behavior |
| --- | --- |
| `browser_chat_inbox` | Read new sidebar requests, optionally waiting `waitMs`, with message ID, text and active tab context. |
| `browser_chat_reply` | Post text to the sidebar, using the request's `messageId` to target its window. |
| `browser_wait` | Wait with `timeoutMs` for text in the main document or any readable frame, ref or selector states, a URL change or match, navigation commit, a tracked download, or network idle. For `url_matches`, pass the destination URL, with `*` for any part that varies. `absent` succeeds only when every frame was read to its end, and a timeout can list `unreadFrames` from the last completed scan. Pass `frameId` to check one frame, with 0 for the main document. A selector wait keeps looking while its page or frame loads and returns a ref for the element. For `navigation_committed`, pass a destination URL or wait for a new top-level document. Network idle leaves out sockets, event streams and requests open for more than 5 seconds, and reports how many are still open as `openRequests`. |
| `browser_tab` | Open, focus or close a shared tab. Closing the last tab in a browser window leaves an empty tab, so the window stays open. Use `list_popups` with the shared opener's `tabId`, then `adopt_popup` with the opener's `tabId` and the selected `popupTabId`. Use the adopted `tabId` to interact with or close that target. |
| `browser_download` | Save a file and verify its local path and size. Set `startOnly` to receive a `downloadId` when saving starts, then pass it with the same `tabId` to `browser_wait` with `until: "download_complete"`. |
| `browser_artifact` | List or read generated results, completed downloads, extraction results and selected attachments by ID. Read text and images, or format table-like JSON as CSV or Markdown. Pass an ID to `browser_upload` to reuse a file. |
| `browser_batch` | Run typed steps in order. An oversized step returns a summary and a complete session file. Read it with `browser_artifact` using the ID in `entries[].result.file.fileId`. |

Common browser tool errors include a stable `code` and a `retryable` flag in MCP `structuredContent`, alongside the existing text. Refresh the ref for `STALE_REF`, inspect the page for `NAVIGATION_CHANGED` or `TIMEOUT`, restore sharing for `NO_ACCESS`, select another tab for `TAB_CLOSED`, and correct the expression for `INVALID_PATTERN`. Batch and form receipts with a classified failure carry the same metadata in `errorDetails`.

The browser smokes use local fixtures and local MCP clients. The Chrome smoke also exercises the background chat path with a mock model. [Extension tools](docs/extension.md) · [Capability audit](docs/parity.md)
