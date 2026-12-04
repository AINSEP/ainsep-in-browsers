# Browser capability and gap inventory

This comparison covers AINSEP in Browsers and the tool surfaces exposed by the reviewed references. It tracks product behavior independently of API names and covers the documented interfaces for the specific reference versions below. **Implemented** means there is an AINSEP implementation. **Limited** means AINSEP covers part of the behavior or restricts its scope. **Open** means a capability has no implementation here. **Blocked** means the browser platform or AINSEP permission boundary prevents an equivalent. **Proprietary** means the reference depends on vendor infrastructure. **Unchecked** marks a behavior the cited source does not establish or a flow without execution evidence. **Verified** identifies a completed test in the named environment. See the project README for release verification.

## Remaining work

Each row names a gap or a verification run. Record the browser and client versions, test command or fixture, expected result, actual result, and any platform limit when closing a row. The reference tables below describe which products exercise each capability. The recorded 0.6.0 evidence gives the starting point for this backlog.

### Connection, session lifecycle, and distribution

| Gap | Acceptance evidence |
| --- | --- |
| First request visibility | The sidebar refreshes pending requests even during continuous tab updates and names the tab and site in the request card. Firefox 161 displayed the first request with Chat open. Packaged Playwright Chromium displayed it during rapid title updates. Verify tab switches, a backgrounded sidebar, and two windows. |
| Reconnect and revocation | The companion remembers the user's connection choice, confirms readiness, and retries brief failures. Firefox 161 recovered from a terminated host during a pending click, dropped the approval and grant, and honored explicit disconnect. Packaged Playwright Chromium passed native-host reconnect and a whole-browser restart without inheriting a grant. Verify abrupt forced termination, stale socket recovery, missing hosts and multiple profiles. Firefox removes the temporary add-on when its browser process restarts. Every eligible reconnect starts fresh without replay. |
| Session identity and ownership | Run two MCP clients and two browser profiles simultaneously. Each sees only its grants. Check explicit transfer, tab-group changes, owner exit, profile alias collision, and cancellation during an action. Ensure same-name connections are distinguishable in the sidebar. |
| Pairing, discovery, and routing | The browser switching scenario exercises live alias discovery and isolated tab shares across two connected profiles. Remote transport, signing, and registration recovery remain open. |
| Local MCP lifecycle and limits | Test startup ordering, incompatible versions, unavailable host, malformed frames, message/request limits, cancellation and timeout behavior, plus reconnect after a client process restart. Preserve the difference between dispatch, unknown delivery, and verified outcome. |
| Install, repair, upgrade and remove | Verify fresh setup, moved checkout, stale launcher, changed Node path, browser and companion upgrade or downgrade, and uninstall. Confirm version mismatch has a recovery message and remove only AINSEP-owned registration files. Verify CLI and IDE setup, project versus user settings, and a guided repair when extension discovery fails. |
| OS and browser matrix | Run extension and companion tests on macOS and Linux with supported browser/Node versions. Windows launcher, native-host registration, and IPC are open. Edge, Brave, Arc, Vivaldi and Opera require their own compatibility, host registration and install tests before claiming support. Safari and mobile are outside the current Chrome/Firefox build scope. |
| Store, signing, and enterprise deployment | Verify a signed Firefox build survives restart, store Chrome installs retain their extension identity across upgrades, and managed deployment covers host allowlists and policy precedence. Store listings, release delivery, and organization rollout are open. |
| First-run UX and self-service diagnosis | From a clean profile, install the extension and companion, select the right browser/profile, connect, share a fixture and release it. Capture the actual messages for site denial, disabled permissions, missing host and mismatched versions without exposing local secrets. |
| Remote MCP transport | Define a separate authenticated transport if required. Verify a local user can identify and revoke a remote peer, and that reconnect or transport changes never carry grants between clients. The current bridge uses local stdio and a private Unix socket. |

### Observation, controls, and tab navigation

| Gap | Acceptance evidence |
| --- | --- |
| Rich accessibility snapshots | **Implemented.** `browser_read_page` pages through the main document and permitted frames. Its tree includes roles, names, state, hierarchy and open shadow roots. See the tree unit fixtures and the packaged `find` scenario. |
| Scoped and incremental observation | **Implemented.** Frame, subtree, interactive-only and depth filters work with cursor-based continuation. Tree and find refs survive live-node mutation and expire on navigation. See controller tree tests and the packaged `find` scenario. Incremental diffs remain separate work. |
| Semantic find and portable locators | **Implemented.** Synonyms, role, accessible names, labels, placeholders and nearby context rank scored candidates. Equal scores leave the choice to the caller. The packaged `find` scenario exercises repeated labels and ref lifetime. Portable locator recipes remain separate work. |
| Extraction and assertions | Verify structured extraction over more field and record shapes, nested scope, ignored regions and typed validation. Add list/count and richer visibility/state assertions with positive, negative, partial-scan and sensitive-value cases. |
| Navigation, popups, and multi-site handoff | Exercise same-origin and cross-origin redirects, `window.open`, blocked popups, delayed loads, user-driven sign-in, and file/download links. Verify that navigation preserves the tab share and clears references. Check separate tab ownership for popups. |
| Background and multiple windows | Test background, occluded, minimized, discarded and reactivated shared tabs with multiple windows. Confirm allowed reads work where supported and gestures or captures stop when delivery cannot be verified. Resize affects the shared tab’s window and must report the resulting dimensions. |
| Native editing and control semantics | Verify insertion at the caret, selection replacement, composition or Unicode, repeats and a bounded key/modifier set. Cover radios, switches, custom selects, disabled controls and editable regions. Verify the actual actionable control and current document at dispatch. |
| Pointer operations and actionability | Cover hit-target changes, scrolling, hover and drag, and layout changes under the pointer. Chrome supports direct viewport gestures and wheel input with `browser_mouse`. |
| Form, batch, and wait semantics | **Implemented.** `browser_form_fill` accepts refs or exact labels and gives per-field outcomes. Batches report attempted steps and honor `continueOnError`. Waits cover text presence and absence, element state, URL change and network idle. See the controller and page tests and the packaged `form-fill` scenario. |
| User handoff and site policy | The login scenario exercises pause, the sidebar card, and resume after a new document. Live CAPTCHA sites, complex redirects, and cancellation in third-party clients remain verification work. Plan requests and durable site rules are open. Demonstrate grant scope, revocation and separate sensitive-step handoff before adding policy modes. |
| Firefox platform gaps | Firefox advertises 45 of the 0.7.0 Chrome build's 47 MCP tools. The absent tools are `browser_record` and `browser_dialog`. Firefox does provide `browser_download`. Its diagnostics sample console and same-origin request activity. The packaged `dialogs` scenario checks that Firefox reports native JavaScript dialogs as unavailable through WebExtensions. Firefox sends synthetic input, which pages that check isTrusted can ignore, and its PDF tool opens the browser's save dialog. Chrome supports clip recording from the sidebar and MCP. |

The bridge 8 portable package was exercised at DPR 1 on Linux in Chrome for Testing 158.0.8127.107 and Firefox ESR 153.5.1 with the repository's stdio MCP scenario client. The `find` and `form-fill` scenarios read same- and cross-origin frames, rank repeated controls, retain a ref after mutation, clear it on navigation, and fill all supported field types while preserving password manual entry. The `wait-and-batch` and `diagnostics` scenarios check state and network waits, continuation after failure, and redacted samples. The Firefox `dialogs` scenario checks the capability exclusion and its manual handling message. [Packaged agent scenarios](../test/e2e/scenarios/cases/parity.mjs)

### Capture, files, workflows, and sidebar

| Gap | Acceptance evidence |
| --- | --- |
| Masked full-page screenshots | Chrome provides a masked full-page screenshot for bounded, stable pages. The [real-browser regression](#full-page-capture-verification) checks offscreen masking and stability. Broader layout and Firefox coverage remain open. |
| Screenshot masks and export | Sample the returned and exported images for masks covering password, text, form controls, embeds, closed or unsupported shadow roots, and document or viewport changes. Check non-default scale and background-tab behavior. Verify screenshot-to-chat and any user-selected export destination. |
| Agent recording and visual controls | The Chrome recording scenario exercises agent start, stop, region selection, GIF/WebM export, and exclusion of the glow and pill. Chapters, cross-origin continuation, and Firefox recording are open. |
| Attachments and file results | Add explicitly selected attachment reading and file/data drops. Check file type, bounds, parser failure, and the exact upload target. Agent-selected arbitrary paths stay blocked. Define reviewed destinations and receipts for screenshots, PDF, CSV and Markdown, with retention and cancellation cases. |
| Prompt and workflow catalog | The shortcuts scenario exercises a sidebar-saved prompt, MCP discovery, editing and deletion, and a workflow replay under tab ownership. Scheduled model runs and resumable workflows remain open. |
| Durable browser task history | **Open.** Persist completed task summaries across sidebar restarts, expose prior runs and their status, and support reusing context in later tasks. The shortcuts catalog exposes the latest saved outcome for workflows and checks. |
| Background browser task lifecycle | **Open.** Keep a sidebar model task running after the sidebar closes, restore its progress on reopen, and let the user pause or resume the full task. Detached execution needs a persistent task runner. |
| Browser file workspace | **Open.** Make downloaded artifacts and selected attachments available to later task steps through a managed workspace. Existing tools upload to site inputs and save files with browser receipts. |
| Resumable replay and scheduling | Replay a saved workflow across interruption, browser restart and changed selectors. Preserve checkpoints and show which steps ran. Extend scheduling only with clear separation of read-only checks, model execution and user-started replay. Test missed, duplicate and cancelled runs. |
| Sidebar sessions and history | Verify independent task groups, reusable context, conversation persistence, edit/replay, export and opt-in memory. Test Clear and retention, restart and concurrent tasks. User and provider settings must determine what data leaves the browser. |
| Model/provider interoperability | Run the same tool-call fixture with supported Anthropic, Gemini and OpenAI-compatible endpoints, including a local server. Track dedicated Bedrock, provider presets, tool-capability checks, per-conversation model or reasoning settings, streaming behavior, and voice input as separate open capabilities. Verify model compatibility against representative local servers, including Ollama and LM Studio. |
| Sidebar ergonomics and accessibility | Chat now opens first, the key opens model credentials, and the gear opens settings. Pending shares and handoffs stay visible across views. Firefox 161 verified keyboard navigation and pane visibility. Walk the install, share, handoff, stop, retry and result paths with a screen reader. Verify focus, live announcements, contrast, localization and long labels. Theme follows the browser color scheme. An independent theme preference and a configurable sidebar shortcut are open. Test narrow panels, multiple windows and durable manual connection controls. |

### Developer integrations and test evidence

| Gap | Acceptance evidence |
| --- | --- |
| Scoped style inspection and browser emulation | Exercise computed style reads and user-approved viewport/media, network state, or device settings in a fixture. Report scope and restore previous state on failure, tab release and Stop. Treat browser-wide identity, sensitive debugging, and OS controls separately. |
| Diagnostics, traces, and test-network fixtures | Verify counts, redaction and no unrelated browser data on a controlled fixture. Add bounded developer-only tracing, trace export/analysis, audits or request fixtures only in a clearly isolated context. Raw credentials, payloads, arbitrary live request forwarding and signed-in heap inspection remain blocked. |
| WebMCP and integration adapters | Use a fixture with a declared, typed page tool. Verify per-origin discovery and explicit approval of execution, schema validation and cleared access on navigation. SDK adapters, typed host results, streaming callbacks, CLI commands and caller-owned browser launches are separate open surfaces. Integrated web search is outside the browser-tool catalogue. |
| Tool discoverability and policy tests | Feature schemas match actual support and reject incompatible parameters. Prove MCP and sidebar calls enforce the same ownership and document checks. Add compact client-facing configuration, help and receipts where the tool catalogue alone leaves recovery unclear. |
| Runtime coverage and regression matrix | CI requires 100% line, branch, function and statement coverage for every measured file in the runtime and release reports. The baseline forbids per-file floors. Each coverage-ignore directive requires a reason after `--` in the same comment. The ignore count must match the baseline and can only shrink. At the end of Phase 0, 184 passing Node tests measured 74.82% of runtime lines, 67.6% of branches, 73.8% of functions, and 71.62% of statements across 35 shipped JavaScript modules. The release builder measured 100% of lines, functions, and statements and 97.01% of branches. Packaged Chromium and Firefox smoke checks passed separately. The instrumented smoke in Chrome for Testing 158 measured 75.17% of the lines it loaded. Measure the sidebar, background, injected probes, and platform variants in both browsers. Keep cancellation, stale references, hostile or changing page content, and failure and recovery in the regression matrix. |
| Release reproducibility and reporting | Build all archives under `dist/release/`, verify SHA-256 and unpacked manifests, then run Chrome and Firefox packaged fixtures. For checkout testing, run `npm run build:dev` and load `dist/chrome` or `dist/firefox`. Record platform and browser version, test coverage scope, unaffected gaps and verification failures. CI runs the Node 22 tests, the coverage ratchet, the linters and a headless Chrome for Testing smoke on Linux. Other Node versions, macOS and Firefox in CI are open. |

### Live local agent verification

Run the same controlled flow in each listed client and record the client version, browser, profile alias, selected model, whether the AINSEP skill was loaded and whether its tools were admitted. Ask the agent to open a local fixture, read it, run a write, verify the page changed and release the tab. Check delivery and the page state after a timeout. Package validation, MCP schema discovery and a mock model cover earlier stages of the flow.

| Client | 0.6.0 evidence and remaining check |
| --- | --- |
| Codex local | The plugin was installed and enabled, and the Chrome companion was registered at the renamed path. A model-driven browser flow in a fresh Codex session remains unchecked. |
| Claude Code | Local plugin validation recognized the skill. Live skill use, real MCP calls and browser approval remain unchecked. |
| Local agent client with plugin loader | An isolated loader accepted the ZIP and discovered the skill. Verify live agent calls, client timeouts and the screenshot media cap. |
| OpenCode | V1 and V2 setup is documented. Verify skill discovery, the V2 `legacy` handshake, and the fixture flow in each supported client version. |
| Gemini CLI and Antigravity | Local registration and portable skill setup are documented. Verify Gemini CLI, Antigravity CLI and the Antigravity app or IDE independently. |
| Standalone extension sidebar | The Chrome smoke uses a mock model. Verify actual Anthropic, Gemini and OpenAI-compatible calls with controlled accounts or a local provider, including successful writes and provider failure. |
| Other local clients and hosted agents | Verify each added client's local stdio, image and cancellation behavior. A hosting service needs its own authorization and connectivity design to reach this machine's companion. [Local client setup and supported layouts](../agent-plugin/README.md) |

## Sources and scope

- Claude in Chrome `1.0.109`, build `c62a56f09a565f119e4eac2faf443ac0666b5d0d`. The artifact's manifest, side-panel tool names, options, shortcut service and visible interfaces were reviewed. A tool name in the bundle establishes presence, with server-side behavior unchecked unless explained by Anthropic. [Claude Code browser integration](https://code.claude.com/docs/en/chrome) · [Claude permissions guide](https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide)
- Browser MCP `a51ddc4`, server `2.5.0` and extension `2.2.3`. The tool registry and repository README were reviewed. [Pinned browser command reference](https://github.com/BrowserMCP/mcp/blob/a51ddc4/packages/mcp/src/commands/commands.ts)
- Nanobrowser `f24c0cb`, package `0.3.0`. The README, standalone agent catalogue and controller exports were reviewed. [Pinned Nanobrowser README](https://github.com/nanobrowser/nanobrowser/blob/f24c0cb/README.md)
- Playwright MCP `2337aff`, package `0.0.86`, with the companion extension source at Playwright `a804c19`. [Pinned Playwright MCP README](https://github.com/microsoft/playwright-mcp/blob/2337aff/README.md) · [Pinned companion extension design](https://github.com/microsoft/playwright/blob/a804c19/packages/extension/design.md)
- Chrome DevTools MCP `597b029`, package `1.14.0`. [Pinned DevTools tool reference](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/597b029/docs/tool-reference.md)
- Hangwin MCP Chrome `f48e717`. [Pinned project README](https://github.com/hangwin/mcp-chrome/blob/f48e71751e00bc09725c7e173423cff4f2ccd12a/README.md) · [Pinned tool reference](https://github.com/hangwin/mcp-chrome/blob/f48e71751e00bc09725c7e173423cff4f2ccd12a/docs/TOOLS.md)
- Browserbase Stagehand v3. The comparison uses the maintained v3 documentation. [Stagehand v3 reference](https://docs.stagehand.dev/v3/)
- Browser Use `1.0.0` (`070be98`). [Pinned Browser Use README](https://github.com/browser-use/browser-use/blob/070be98109c03f04a95f704533e8f6e9868d0525/README.md)

## ChatGPT browser agent

The comparison covers delegated browser tasks in ChatGPT Work and the built-in desktop browser. It also uses the original agent announcement for the documented visual workflow. [Cloud browser](https://help.openai.com/en/articles/20001280-using-cloud-browser-in-chatgpt) · [Desktop browser](https://help.openai.com/en/articles/20001277-using-the-built-in-browser-in-the-chatgpt-desktop-app) · [ChatGPT agent introduction](https://openai.com/index/introducing-chatgpt-agent/)

| Capability | AINSEP coverage |
| --- | --- |
| Open and drive websites from one instruction | **Implemented.** Sidebar Chat or a connected MCP client plans and acts with `browser_open`, `browser_snapshot`, `browser_find`, `browser_click`, `browser_navigate`, `browser_wait`, and `browser_batch`. Delegated task execution uses the connected browser and model. |
| Work across several tabs | **Implemented.** `browser_open` opens independent tabs. `browser_tab` opens, focuses, or closes a related tab. `browser_list_tabs` returns the tabs shared with the session. [Desktop browser](https://help.openai.com/en/articles/20001277-using-the-built-in-browser-in-the-chatgpt-desktop-app) |
| Fill and submit forms | **Implemented.** `browser_form_fill` fills by reference or exact label and reports each field outcome. `browser_fill_form` preflights refs before writing. `browser_click` can submit an ordinary form. Passwords, card details, and other sensitive fields require manual interaction. [Cloud browser](https://help.openai.com/en/articles/20001280-using-cloud-browser-in-chatgpt) |
| Hand off sign-in or CAPTCHA | **Implemented.** `browser_handoff` requests `login` or `verification`. The user completes the challenge in the browser. `wait` resumes after **Continue** or a detected completed challenge on navigation. Live CAPTCHA verification remains in [Remaining work](#remaining-work). [Cloud browser](https://help.openai.com/en/articles/20001280-using-cloud-browser-in-chatgpt) |
| Take over and resume the same tab | **Implemented.** Sidebar **Take over** pauses the shared tab. **Continue** restores control to the owner, which can use `browser_handoff` with `status` or `wait` and then take a fresh `browser_snapshot`. [Cloud browser](https://help.openai.com/en/articles/20001280-using-cloud-browser-in-chatgpt) |
| Watch, pause, or stop | **Limited.** Watch the actual tab and sidebar Activity, or use `browser_screenshot` for a masked view. Takeover or `browser_handoff` pauses one tab, and **Stop all** ends the run. Pausing and resuming a whole delegated task is open. [Desktop browser](https://help.openai.com/en/articles/20001277-using-the-built-in-browser-in-the-chatgpt-desktop-app) · [ChatGPT agent introduction](https://openai.com/index/introducing-chatgpt-agent/) |
| Remember or revisit earlier tasks | **Limited.** Sidebar Chat retains context while open. `browser_shortcuts` lists saved prompts and workflows with their latest saved outcome when available. Durable task history and cross-task memory remain open. [ChatGPT capabilities](https://help.openai.com/en/articles/9260256-chatgpt-capabilities-overview) |
| Download files | **Implemented.** `browser_download` saves an HTTP(S) file and returns a browser receipt. `browser_pdf` exports the current page. [Desktop browser](https://help.openai.com/en/articles/20001277-using-the-built-in-browser-in-the-chatgpt-desktop-app) |
| Upload files | **Implemented.** `browser_list_attachments` exposes staged file IDs and `browser_upload` sets site file inputs from those IDs or files on the companion computer. Chrome can attach a masked screenshot. A managed workspace for passing artifacts between tasks remains open. |
| Continue after the user leaves | **Limited.** `browser_shortcuts` can replay saved workflows, and scheduled page checks run through browser alarms. Background model runs that continue after the sidebar closes remain open. [Cloud browser](https://help.openai.com/en/articles/20001280-using-cloud-browser-in-chatgpt) |

## Claude in Chrome

| Reference capability | AINSEP coverage and remaining gap |
| --- | --- |
| Tab sharing | **Implemented.** `browser_open` opens and shares a background tab. The sidebar supports sharing and transferring existing tabs. |
| Origin lock | **Implemented.** The share follows the tab across HTTP(S) origins, including redirects and Back and Forward. Navigation invalidates old references. |
| Per-action approval | **Implemented.** AINSEP dispatches actions without approval prompts. Sensitive controls still use manual handoff. |
| Host permissions | **Implemented.** Chrome and Firefox declare `host_permissions: ["<all_urls>"]` in their packaged manifests. |
| Coordinate clicks | **Implemented on Chrome.** A screenshot-bound coordinate click, double-click, right-click, hover and drag recheck the latest masked viewport capture and target before dispatch. `browser_mouse` also accepts viewport coordinates directly. |
| `get_page_text` | **Implemented.** `browser_page_text` returns the main readable text of the shared page in Chrome and Firefox. It reads the first visible main landmark, else the longest visible article, else the body. Hidden text and form field values are left out, and long text continues from a returned offset using the requested character count and the companion message budget. |
| `read_page`, `read_page_content`, `find` | **Implemented.** `browser_read_page` traverses open shadow roots and same- or cross-origin frames with host access. It supports subtree, frame, interactive-only and depth filters. `browser_find` returns scored, actionable matches and selects a clear winner. The packaged `find` scenario checks synonyms, repeated labels and reference lifetime. |
| `click`, `type`, `form_input`, `wait`, `browser_batch` | **Implemented.** `browser_form_fill` handles text, textarea, select, radio, checkbox, contenteditable, date and range inputs and returns per-field receipts. Typed batches report attempted steps and can continue on error. Waits cover text presence and absence, element state, URL change and network idle. The manual-entry guard remains active for sensitive fields. See the packaged `form-fill` scenario and controller tests. |
| `computer`, `screenshot` | **Implemented.** Chrome and Firefox take masked viewport, region, element and bounded full-page shots, and support ref gestures, `browser_mouse` and screenshot-bound coordinate click, double-click, right-click, hover and drag. Firefox captures with `tabs.captureTab` and sends its pointer and keyboard input as synthetic events, which pages that check isTrusted can ignore. |
| `navigate`, `domain_transition`, tab context, create and close, including `_mcp` variants | **Implemented.** Agents can open, list, focus and close owned tabs. Navigation and history keep the tab shared across sites. |
| `upload_image`, `file_upload` | **Implemented.** `browser_upload` sets a page file input from sidebar attachments, absolute local paths read by the companion, or a masked viewport screenshot in Chrome. |
| `gif_creator` | **Implemented.** Chrome agents start, stop, and export masked GIF or WebM with `browser_record`. The agent can select a viewport region and pointer, click, and caption overlays. The local caller receives a completed file path. The AINSEP glow and pill are hidden for each frame. [Recording scenario](../test/e2e/scenarios/cases/record-clip.mjs) |
| `read_console_messages`, `read_network_requests` | **Implemented on Chrome and Firefox.** `browser_console` reads console messages and uncaught exceptions from the shared site with a regular-expression filter, and `browser_network` lists its requests with method, status, type and timing. Request headers, bodies and cookies are never returned. |
| `resize_window` | **Implemented.** `browser_resize` sets the outer size of the shared tab’s window in Chrome and Firefox. The screen or operating system can limit the result. |
| `shortcuts_list`, `shortcuts_execute` and saved/scheduled prompts | **Implemented.** Sidebar **Shortcuts and workflows** and `browser_shortcuts` share a catalog for saving, editing, listing, deleting and running prompts and workflows. Scheduled page checks remain available. Scheduled model execution is open. [Shortcuts scenario](../test/e2e/scenarios/cases/shortcuts.mjs) |
| `plan_approval`, per-site permission choices and manual/auto/skip modes | **Limited.** Visible, session-owned tab shares. Declarative plan grants, durable Allow/Ask/Block rules and modes remain open. |
| Login/CAPTCHA handoff, `submit_credentials`, `request_access`, `request_full_control`, `request_teach_access` | **Implemented.** `browser_handoff` opens a Continue card for login or verification. `wait` resumes on the same tab when the user continues or the browser detects a completed sign-in after navigation. The credential, payment, and sensitive-field guards remain active. [Login scenario](../test/e2e/scenarios/cases/login-handoff.mjs) |
| `execute_js`, `execute_javascript`, `javascript_tool` | **Implemented on Chrome and Firefox.** `browser_evaluate` runs JavaScript in the shared page's main world. On Firefox, the page’s content security policy can block evaluation. |
| `list_connected_browsers`, `select_browser`, `switch_browser`, `remote_mcp` | **Implemented.** `list_connected_browsers`, `select_browser` and `switch_browser` discover and route across already-connected local browser/profile aliases in one MCP session. Each profile keeps its own tab shares. Remote MCP transport is open. [Browser switching scenario](../test/e2e/scenarios/cases/browser-switch.mjs) |
| Sidebar and Claude Code integration, Claude Desktop/Cowork, account authentication, organization policies, product telemetry | **Limited.** Local sidebar, agent skill and standard local MCP are implemented. Guided CLI and IDE integration, enterprise deployment policies, and live third-party flows remain open or unchecked. Anthropic account, plan, managed policy and Cowork infrastructure are proprietary. [Claude Code integration](https://code.claude.com/docs/en/chrome) |

### Recording, shortcuts, handoff and switching verification

The portable 0.6.0 package with bridge version 8 was exercised on Linux with Chrome for Testing 158.0.8127.107 and Firefox 153.5.1esr through the stdio MCP scenario client. The tests used disposable profiles and the local fixture server.

| Scenario | Expected result | Observed result |
| --- | --- | --- |
| `record-clip` | Start, stop and export both formats from the selected region. Leave the page visible beneath the usual pill. | Chrome returned readable GIF and WebM paths. The GIF measured 160 × 80 pixels and the sampled pixel beneath the pill was the fixture's blue. |
| `saved-shortcuts` | Discover a sidebar-saved prompt from MCP, edit and run it, replay a saved workflow and delete both. | Chrome and Firefox passed. The replay updated the fixture page. |
| `login-handoff` | Show the Continue card, pause while the user signs in, resume in the same tab after navigation and reject old references. | Chrome and Firefox passed. The agent resumed without a sidebar click after the fixture exposed a sign-out control. |
| `browser-switch` | Use one MCP session to list, select and switch browser/profile aliases while keeping each profile's tab shares. | Chrome passed with two profiles. Firefox passed with a Chrome peer in the same session. |

Run `node test/e2e/scenarios/run.mjs dist/release/ainsep-in-browsers-0.6.0-portable.zip --browser chrome --dpr 1 --only record-clip,login-handoff,browser-switch,saved-shortcuts`. Use `--browser firefox --only login-handoff,browser-switch,saved-shortcuts` for the Firefox run. Set the browser paths used by the scenario harness. The switching scenario uses both engines when they are configured.

## Browser MCP

| Reference commands or features | AINSEP coverage and remaining gap |
| --- | --- |
| `goto`, `tab`, `browser` | **Limited.** Tabs have a session owner and stay shared across origins. The bridge exposes only shared tabs and named local endpoints, with no client-side profile switch. |
| `snapshot`, `find`, `get` | **Limited.** Bounded DOM outline, literal search and standard ref properties. The other tool supports scoped/deep Playwright accessibility snapshots, selectors, text targets and richer properties. |
| `click`, `hover`, `drag`, `scroll` | **Limited.** Native Chrome ref gestures, scrolling and protected embedded-frame targeting. Arbitrary selectors, free input and hidden/background parity require separate testing or implementation. |
| `fill`, `type`, `press`, `select`, `check`, `uncheck` | **Limited.** Ref-based editing, with key chords and text insertion: trusted in Chrome, synthetic in Firefox. Richer select/input semantics remain restricted. |
| `upload`, `screenshot`, `pdf`, `download` | **Limited.** Staged attachments, companion-local paths, masked viewport and bounded full-page shots, and download receipts in Chrome and Firefox. Chrome saves PDFs to downloads; Firefox opens its save dialog so the user chooses the file. Screenshot uploads use a masked viewport capture in Chrome. |
| `wait`, `dialog` | **Limited.** Condition-based waits and Chrome dialog watch, status and response. Arbitrary sleeps and blanket dialog handling remain open. |
| `console`, `requests`, `request` | **Limited.** Chrome and Firefox return console messages and request metadata. Request and response bodies and headers are blocked. |
| `eval`, `cdp` | **Limited.** `browser_evaluate` runs JavaScript in the shared page on Chrome and Firefox. Raw CDP is blocked. Chrome uses selected internal protocol methods under tab ownership and document checks. |
| `help`, sequence/batch syntax | **Limited.** MCP exposes schemas and bounded typed sequential batches. Command-language interactive help remains open. |
| Background visibility, cursor overlay, connection recovery, signed pairing, shared daemon, extension-frame workaround | **Limited.** Native messaging with user sharing, tab ownership, Chrome overlays on user recordings, named endpoints and opt-in reconnect. Signed WebSocket pairing, hidden-tab rehabilitation, shared profile discovery and invasive extension-frame workarounds remain open or outside the grant model. |

## Nanobrowser

| Reference tools or features | AINSEP coverage and remaining gap |
| --- | --- |
| `snapshot`, `find`, `read`, `wait` | **Limited.** Bounded DOM outline, literal search, element properties, waits, assertions. Full per-frame accessibility tree, subtree observation, interactive-only filters, incremental diffs and adaptive output remain open. |
| `click`, `hover`, `scroll`, `press`, `set`, `type`, `fill_form` | **Limited.** Action tools with typed receipts and multi-field preflight. Richer control semantics, backend actionability and confidence-based write classification remain open. |
| `navigate`, `tabs`, `handle_dialog`, `ask_user` | **Limited.** Cross-site navigation and tab management, Chrome dialog tracking and tab-level manual handoff. Session assignment is exclusive per shared tab. Concurrent independent sidebar task groups and richer agent questions remain open. |
| `screenshot`, `upload`, attachment reader, save result file | **Limited.** Chrome masked shots, explicit file selection and attachments to site inputs. Agent reading of attached documents, exporting CSV/Markdown content, screenshot attachment to chat and voice input remain open. |
| `done`, conversation continuation, chat history, edit/replay/export, memory and saved prompts | **Limited.** Sidebar session and recorded workflows, with explicit stop and message output. Persistent sidebar conversation history, editable history, Markdown exports, memory and long-run summarization remain open. |
| Ask/Auto and site rules, stop and manual high-impact steps | **Limited.** Tab ownership, Stop and manual handoff. Durable site rules, broad policy modes and automatic risk assessment remain open. |
| Cloud/local model choice, per-task reasoning effort and settings | **Limited.** Anthropic, Gemini and OpenAI-compatible adapters. Dedicated Bedrock, provider presets, voice models, effort controls and local server interoperability tests remain open or unchecked. |
| Localization, theme, shortcut and Firefox/Edge | **Limited.** Browser-specific Chrome and Firefox builds and system color-scheme support. Localization, manual theme selection, a toolbar shortcut, and a verified Edge packaging path remain open. |

## Playwright MCP

| Documented tool names | AINSEP coverage and remaining gap |
| --- | --- |
| `browser_click`, `browser_drag`, `browser_hover`, `browser_press_key`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_file_upload` | **Limited.** Ref operations, Chrome native pointer, Chrome key chords and typed text, form preflight and explicit file uploads. Arbitrary selectors and locator actionability remain outside equivalent coverage. |
| `browser_drop` | **Open.** Dragging within a page is supported on Chrome. External file/data drops require a dedicated explicit attachment path. |
| `browser_navigate`, `browser_navigate_back`, `browser_tabs`, `browser_close`, `browser_handle_dialog` | **Limited.** Scoped tab management, history and Chrome dialog responses. Browser-wide close and access to unowned tabs are outside the tab share. |
| `browser_find`, `browser_snapshot`, `browser_wait_for`, `browser_generate_locator`, `browser_verify_element_visible`, `browser_verify_list_visible`, `browser_verify_text_visible`, `browser_verify_value` | **Limited.** Document-bound refs, literal text search, waits and assertions. Locator code generation, list assertions, selectable snapshot scopes and AX-tree parity remain open. |
| `browser_take_screenshot`, `browser_pdf_save` | **Limited.** Chrome masked viewport, region, element and bounded full-page shots, plus PDFs in browser downloads. Caller-workspace saves remain outside the file boundary. |
| `browser_mouse_click_xy`, `browser_mouse_drag_xy`, `browser_mouse_move_xy`, `browser_mouse_down`, `browser_mouse_up`, `browser_mouse_wheel` | **Limited.** Chrome click/double/right, hover, drag and pixel wheel scrolling at viewport coordinates, plus screenshot-bound gestures. Independent button hold/release remains outside the reviewed gesture design. |
| `browser_console_messages`, `browser_network_requests`, `browser_network_request` | **Limited.** Chrome and Firefox return console messages and request metadata. Request headers and bodies are blocked. |
| `browser_resize`, `browser_emulate_media`, `browser_network_state_set` | **Open.** Browser resize and constrained emulation require separate user-visible controls. |
| `browser_route`, `browser_route_list`, `browser_unroute` | **Open.** Scoped fixture traffic mocking would require an isolated test context. |
| `browser_cookie_clear`, `browser_cookie_delete`, `browser_cookie_get`, `browser_cookie_list`, `browser_cookie_set`, `browser_localstorage_clear`, `browser_localstorage_delete`, `browser_localstorage_get`, `browser_localstorage_list`, `browser_localstorage_set`, `browser_sessionstorage_clear`, `browser_sessionstorage_delete`, `browser_sessionstorage_get`, `browser_sessionstorage_list`, `browser_sessionstorage_set`, `browser_set_storage_state`, `browser_storage_state` | **Blocked.** Direct access to browser-held credentials and session storage is outside the shared-page boundary. |
| `browser_evaluate`, `browser_run_code_unsafe` | **Limited.** `browser_evaluate` runs JavaScript in the shared page on Chrome and Firefox. Automation-library code is blocked. |
| `browser_annotate`, `browser_hide_highlight`, `browser_highlight`, `browser_resume` | **Limited.** Screenshot-review indicators and manual tab resume. Persistent page annotations and independent element highlights remain open. |
| `browser_start_recording`, `browser_stop_recording`, `browser_start_video`, `browser_stop_video`, `browser_video_chapter`, `browser_video_hide_actions`, `browser_video_show_actions`, `browser_start_tracing`, `browser_stop_tracing` | **Limited.** User-controlled Chrome video and workflow recording with optional pointer/caption overlays. Agent controls, chapters, toggles during capture and browser traces remain open. |
| `browser_get_config`, persistent/isolated profiles, CDP or companion connection, MCP HTTP, client setup and workspace limits | **Limited.** User's current browser, native stdio and namespaced local companion profiles. Programmatic launches, HTTP transport and a caller-visible configuration tool remain open. |

## Chrome DevTools MCP

| Documented tool names | AINSEP coverage and remaining gap |
| --- | --- |
| `click`, `click_at`, `drag`, `fill`, `fill_form`, `handle_dialog`, `hover`, `press_key`, `type_text`, `upload_file` | **Limited.** Scoped controls, Chrome coordinates, trusted key chords and typed text, and form preflight. Raw paths and generalized locator support remain restricted. |
| `close_page`, `list_pages`, `navigate_page`, `new_page`, `select_page`, `wait_for` | **Limited.** Owned tabs, cross-site navigation and history, and waits for text or refs. Browser-wide page discovery remains outside the tab grant. |
| `emulate`, `resize_page` | **Open.** Device, identity, CPU, network, settings and viewport emulation require scoped development controls. |
| `performance_analyze_insight`, `performance_start_trace`, `performance_stop_trace`, `lighthouse_audit` | **Open.** AINSEP has aggregate timings, resource counts and short diagnostic windows. Trace analysis and Lighthouse need a separate developer environment. |
| `get_network_request`, `list_network_requests`, `get_console_message`, `list_console_messages` | **Limited.** Chrome and Firefox list console messages and request metadata. Request headers and bodies are blocked. |
| `evaluate_script`, `set_logpoints` | **Limited.** `browser_evaluate` runs JavaScript in the shared page on Chrome and Firefox. Logpoints are not available. |
| `get_css_styles` | **Open.** No CSS-rule or computed-style read tool. |
| `screencast_start`, `screencast_stop`, `take_screenshot`, `take_snapshot` | **Limited.** User-controlled Chrome recording, masked screenshots and DOM observation. Agent screencast control and an AX snapshot remain open. |
| `take_heapsnapshot`, `analyze_heapsnapshot_contexts`, `close_heapsnapshot`, `compare_heapsnapshots`, `get_heapsnapshot_class_nodes`, `get_heapsnapshot_details`, `get_heapsnapshot_dominators`, `get_heapsnapshot_duplicate_strings`, `get_heapsnapshot_edges`, `get_heapsnapshot_object_details`, `get_heapsnapshot_retainers`, `get_heapsnapshot_retaining_paths`, `get_heapsnapshot_summary`, `query_heapsnapshot_objects` | **Blocked.** A signed-in page heap can include data outside shared observations. |
| `mock_network`, `remove_network_mock` | **Open.** No scoped test-network interception. |
| `install_extension`, `list_extensions`, `reload_extension`, `trigger_extension_action`, `uninstall_extension` | **Blocked.** User-managed browser extensions are outside page ownership. |
| `execute_3p_developer_tool`, `list_3p_developer_tools`, `execute_webmcp_tool`, `list_webmcp_tools` | **Open.** No typed third-party discovery or explicit execution grants. |
| `get_os_app_state`, `install_pwa`, `launch_pwa`, `uninstall_pwa`, `configure_webauthn` | **Blocked.** OS app installs and browser identity controls are outside the page grant. |
| Android/debugging, browser-level auto-connect, slim mode, usage statistics and updates | **Limited.** Scoped browser extension and platform-specific schemas. Device debugging and browser-level debugger attach remain outside AINSEP. Store distribution and organization deployment are unchecked. |

## Hangwin MCP Chrome

| Documented tool names or features | AINSEP coverage and remaining gap |
| --- | --- |
| `get_windows_and_tabs`, `chrome_navigate`, `chrome_close_tabs`, `chrome_switch_tab`, `chrome_go_back_or_forward` | **Limited.** Owned tabs and cross-site navigation. The shared tab’s window can be resized. Whole-profile tab and window management remain outside current coverage. |
| `chrome_read_page`, `chrome_get_web_content`, `chrome_get_interactive_elements`, `search_tabs_content` | **Limited.** Bounded outline, literal search and tab-level observation. Whole-profile semantic indexing, raw HTML and arbitrary selector-scoped reads remain open or outside the grant. |
| `chrome_computer`, `chrome_click_element`, `chrome_fill_or_select`, `chrome_keyboard` | **Limited.** Ref actions, Chrome coordinate and screenshot-based actions, and key chords. Arbitrary CSS selectors are unavailable. |
| `chrome_screenshot` | **Limited.** Masked viewport, region, current-ref or bounded full-page capture in Chrome. Custom viewport and arbitrary selectors remain open. |
| `chrome_console`, `chrome_network_capture_start`, `chrome_network_capture_stop`, `chrome_network_debugger_start`, `chrome_network_debugger_stop`, `chrome_network_request` | **Limited.** Chrome and Firefox return console messages and request metadata. Raw payloads and general-purpose request forwarding are blocked. |
| `chrome_inject_script`, `chrome_send_command_to_inject_script` | **Blocked.** Scripts are bundled and narrowly typed. |
| `chrome_history`, `chrome_bookmark_search`, `chrome_bookmark_add`, `chrome_bookmark_delete` | **Blocked.** Whole-profile history and bookmark access are outside the current page grant. |
| Registered native host, stdio and Streamable HTTP, local semantic index with WebAssembly | **Limited.** Native host and local stdio are implemented. HTTP transport and semantic index remain open. [Hangwin tool reference](https://github.com/hangwin/mcp-chrome/blob/f48e71751e00bc09725c7e173423cff4f2ccd12a/docs/TOOLS.md) |

## Stagehand v3

| Documented API or feature | AINSEP coverage and remaining gap |
| --- | --- |
| `observe()`, `act()`, selectors, deep locators and pages | **Limited.** Find and snapshot references support discovery and dispatch. Natural-language action compilation, Playwright/Puppeteer/Selenium adapters and portable locator recipes remain open. [Observe](https://docs.stagehand.dev/v3/basics/observe) |
| `extract()`, schema-defined structured extraction, visual extraction and subtree scope | **Limited.** Fixed-schema title, text, headings, links and tables with current-ref subtree and frame scope. Arbitrary schemas, model-based extraction, ignored selectors and server cache remain open. [Extract](https://docs.stagehand.dev/v3/basics/extract) |
| `agent()`, DOM, computer-use and hybrid modes, custom tools, structured outputs and context continuation | **Limited.** Sidebar agent, MCP client access, Chrome screenshot-bound actions. Extensible hybrid SDK, streaming callbacks, typed agent output and continuation APIs remain open. [Agent](https://docs.stagehand.dev/v3/basics/agent) |
| Deterministic replay and action cache, modular workflows, execution history, eval and logging hooks | **Limited.** Local recording/replay, read-only scheduled checks and scoped QA receipts. Durable deterministic replay, cache invalidation, detailed eval harness and SDK observability remain open. |
| WebMCP, clipboard APIs, SDK integration, model presets, local and Browserbase hosted sessions | **Limited.** Configured sidebar models and local MCP. WebMCP, clipboard, third-party SDK integrations and hosted-session support remain open. Browserbase hosting and server cache are proprietary. |

## Browser Use 1.0

| Documented capability | AINSEP coverage and remaining gap |
| --- | --- |
| Browser harness snapshot, action helpers and visual feedback | **Limited.** AINSEP exposes bounded reads, document-bound refs, reviewed actions and masked Chrome screenshots through typed MCP. Richer observations and deterministic action helpers are tracked above. [Pinned Browser Use README](https://github.com/browser-use/browser-use/blob/070be98109c03f04a95f704533e8f6e9868d0525/README.md) |
| Persistent Python REPL, generated code, page JavaScript and raw CDP | **Limited.** Chrome and Firefox run page JavaScript through `browser_evaluate`. A Python REPL and raw CDP stay outside the typed tool surface. |
| Python API, CLI, task completion, and browser modes | **Limited.** Sidebar agent and local MCP bridge are available. Browser launch/attach adapters, kept-alive headless sessions, follow-up APIs and typed task results remain open. Directly copying a signed-in profile is outside the shared-tab model. |
| Custom tools, action highlighting, workspace files and domain settings | **Limited.** AINSEP has masked screenshots, user-selected tab attachments, cross-site downloads, and tab ownership. Tool customization, action overlays independent of recording, typed export to an approved workspace, and durable policy settings remain open. Agent-held credential automation is outside AINSEP's manual handoff. |
| Hosted browsers, profiles, models, agent API, web search and automated challenge handling | **Proprietary.** The project documents hosted products and services. AINSEP uses the configured model and local browser, and hands verification challenges to the user. [Pinned Browser Use README](https://github.com/browser-use/browser-use/blob/070be98109c03f04a95f704533e8f6e9868d0525/README.md) |

## Product and platform boundaries

- AINSEP grants one session access to a tab across HTTP(S) origins. Whole-profile history, bookmarks, storage and cookies, browser-wide tab discovery, extension installation, unrestricted CDP or script execution, and agent control of OS-level apps or browser identity stay outside that grant. Existing tabs and cross-origin embedded frames have their own sharing controls.
- Agents can run and verify typed actions on shared tabs. Network request bodies and headers, automatic filesystem paths, unmasked images, and direct handling of credentials stay outside the current tool interface. User-selected files, browser downloads, masked images and manual handoff are the supported routes.
- Chromium debugger features have no assumed Firefox equivalent. Platform support requires an adapter, a matching tool catalogue, and real-browser evidence.
- Vendor account and organization systems, Cowork, hosted Browserbase and Browser Use infrastructure, and undocumented vendor backend permission modes remain vendor-specific or unchecked.

## AINSEP 0.6 additions and limits

| Capability | Status and behavior |
| --- | --- |
| Coordinate gestures | **Implemented on Chrome.** A masked viewport screenshot can return a short-lived identifier tied to the tab and document. Each gesture checks that the captured image and target still match. Masked regions, unsafe targets, document or viewport shifts, and changing animations require a ref or manual control. |
| Trusted keyboard | **Implemented on Chrome.** Native key presses target a focused control from the latest main-document snapshot. Tab, Backspace, Delete and limited Shift combinations extend the existing synthetic key set. Sensitive and unverified form submission require manual control. |
| Focused keyboard input | **Implemented on Chrome and Firefox.** `browser_keyboard` validates key tokens before dispatch and sends keys with modifiers or inserts text at the current focus. Sensitive fields, credential forms, and guarded form submissions require manual interaction. |
| Coordinate mouse input | **Implemented on Chrome and Firefox.** `browser_mouse` sends a click, double-click, right-click, hover, drag or wheel scroll using viewport CSS coordinates. |
| Manual handoff | **Implemented.** An owner requests a tab-level pause for login, verification or another manual step. The user resumes in the browser sidebar. Resuming invalidates old refs. Ownership persists through cross-site sign-in. |
| Form preflight | **Implemented.** AINSEP preflights current refs, applies changes in order, and stops with partial receipts on failure or an unconfirmed result. |
| Compound tool deadlines | **Implemented on Chrome and Firefox.** The companion sets an absolute deadline of 110 seconds per batch step or form field. Progress receipts travel separately so a large call can keep reporting as it runs. A timed-out batch or form returns `complete: false`, completed `entries`, `status: 'inspect_before_continuing'`, and an uncertainty `error` in its normal MCP result. It includes the next `failedTool` or `failedField` when known and `tabId` for forms. If the receipts alone exceed the transport budget, `omittedEntries` counts the receipts left out of the reply. Inspect the page before continuing. |
| Structured extraction | **Implemented.** Named title, visible-text, heading, same-origin-link or HTML-table fields can use the main page, an allowed frame or an element subtree. The result uses explicit output and scan bounds and marks extracted text as untrusted. |
| Element screenshots | **Implemented on Chrome and Firefox.** Provide a current main-page snapshot ref to capture a masked crop of its visible part. The crop is applied after masking, and the ref and its geometry are checked around capture. |
| Full-page screenshots | **Limited to stable pages.** `browser_screenshot` accepts `fullPage: true` in place of a ref or region. It uses document-space masks, compares shared document and browser geometry, and sends only the masked image. The result includes CSS document dimensions. See [verification and limits](#full-page-capture-verification). |
| QA and aggregate metrics | **Implemented.** Ref visibility, availability, checked and editable value assertions, bounded literal text checks, navigation timings and aggregated resource categories. The verification output reports match status and limits, with no returned input values. |
| Firefox parity | **Limited.** Firefox can use the shared scoped controller where its APIs support it. Chrome debugger features require Chrome, including trusted key and pointer input. Firefox sends the same gestures and keys as synthetic events instead. The Firefox build’s README and platform capability catalogue describe the actual exposure. |
| Browser smoke | The packaged tests cover agent-opened tabs, direct writes, cross-origin history, exact-document reads, stale references, reconnect and Stop. The Chrome test also checks trusted input, masked capture and replay. |
| Historical Chrome 158 run | The unpacked 0.6.0 build in a regular Chrome 158 profile connected to the native companion. A local MCP client discovered 32 tools, shared a fixture, read its button, verified that Chrome delivered a trusted click after sidebar approval, and released the tab. The first share request appeared after one sidebar reopen. |

### Full-page capture verification

The Chrome smoke opens a static document with an offscreen password field and a blue control beside it. It samples the image returned to the MCP client to verify masking and preserve the control's visible color, checks that scroll stays unchanged, and verifies the response omits a pointer ID. It also checks rejection for fixed, sticky, animated and shifting layouts.

Full-page capture requires a visible unzoomed Chrome document without layout-affecting scrollbars, fixed or sticky elements, deferred content, active animations or loading fonts. The page is limited to 4,096 pixels wide, 12,000 pixels tall and 24 million CSS pixels in area. Output is resized to a maximum edge of 2,200 pixels and the existing tool byte limit. Chromium temporarily changes rendering preferences while capturing beyond the viewport. [Chromium capture implementation](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/content/browser/devtools/protocol/page_handler.cc)
