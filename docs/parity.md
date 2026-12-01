# Browser capability and gap inventory

This comparison covers AINSEP on Browsers and the tool surfaces exposed by the reviewed references. It tracks product behavior independently of API names. **Implemented** means there is an AINSEP implementation. **Limited** means AINSEP covers part of the behavior or restricts its scope. **Open** means a capability has no implementation here. **Blocked** means the browser platform or AINSEP permission boundary prevents an equivalent. **Proprietary** means the reference depends on vendor infrastructure. **Unchecked** means the reviewed source does not establish the behavior or the integration has yet to be exercised. See the project README for release verification.

## Remaining work by area

| Area | Open or unverified work |
| --- | --- |
| Connection and installation | Reproduce why the first MCP tab request appeared only after reopening the sidebar in one regular Chrome run. Verify reconnect after a browser restart, complete live sessions in individual agent clients, and test multi-profile routing. Store distribution, signed Firefox installation, enterprise deployment and Windows companion support remain open. |
| Reading and QA | A fuller accessibility tree, semantic find, incremental or subtree snapshots, richer assertions, site-portable locators and broader extraction schemas. |
| Input and tab management | Caret-preserving typing, richer control and key semantics, viewport/window resizing, popup and cross-origin handoff, and background-tab coverage. Firefox still has fewer native input and capture features than Chrome. |
| Capture and files | Masked full-page capture with off-screen pixel checks, selected-area and agent-controlled clips, screenshot-to-chat, attachment reading and agent-workspace exports. |
| Workflows and sidebar | Saved prompts, agent-discoverable workflows, resumable replay, persistent conversation history and exports, localization, and more polished first-run setup. |
| Developer and integration tools | Scoped emulation, style inspection, fixture request mocking, performance traces and WebMCP integration. There is no remote MCP transport for reaching a companion on another machine. |

The tables below document capabilities blocked by the shared-tab boundary and proprietary vendor features. Keep those distinct from features that can be implemented and verified within AINSEP.

## Sources and scope

- Claude in Chrome `1.0.109`, build `c62a56f09a565f119e4eac2faf443ac0666b5d0d`. The artifact's manifest, side-panel tool names, options, shortcut service and visible interfaces were reviewed. A tool name in the bundle establishes presence, with server-side behavior unchecked unless explained by Anthropic. [Claude Code browser integration](https://code.claude.com/docs/en/chrome) · [Claude permissions guide](https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide)
- Browser MCP `a51ddc4`, server `2.5.0` and extension `2.2.3`. The tool registry and repository README were reviewed. [Pinned browser command reference](https://github.com/BrowserMCP/mcp/blob/a51ddc4/packages/mcp/src/commands/commands.ts)
- Nanobrowser `f24c0cb`, package `0.3.0`. The README, standalone agent catalogue and controller exports were reviewed. [Pinned Nanobrowser README](https://github.com/nanobrowser/nanobrowser/blob/f24c0cb/README.md)
- Playwright MCP `2337aff`, package `0.0.86`, with the companion extension source at Playwright `a804c19`. [Pinned Playwright MCP README](https://github.com/microsoft/playwright-mcp/blob/2337aff/README.md) · [Pinned companion extension design](https://github.com/microsoft/playwright/blob/a804c19/packages/extension/design.md)
- Chrome DevTools MCP `597b029`, package `1.14.0`. [Pinned DevTools tool reference](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/597b029/docs/tool-reference.md)
- Hangwin MCP Chrome and Browserbase Stagehand v3 were reviewed through their published documentation. These references are unpinned. [Hangwin README](https://github.com/hangwin/mcp-chrome/blob/master/README.md) · [Stagehand v3 reference](https://docs.stagehand.dev/v3/)

## Claude in Chrome

| Reference capability | AINSEP coverage and remaining gap |
| --- | --- |
| `read_page`, `read_page_content`, `get_page_text`, `find` | **Limited.** DOM-based outline, text excerpt, literal text/control search and element properties. Same-origin frames and separately granted embeds. Fixed-schema extraction supports scoped text, headings, paths and tables. Full accessibility tree and site-independent semantic find remain open. |
| `click`, `type`, `form_input`, `wait`, `browser_batch` | **Limited.** Snapshot references, single-field replace, selects, check state, bounded waits and typed batches. Multi-field preflight and typed assertions are implemented. Atomic writes, caret-preserving typing and richer assertion sets remain open. |
| `computer`, `screenshot` | **Limited.** Chrome native ref gestures and masked viewport, region and element shots. Chrome also supports approved screenshot-bound coordinate click, hover and drag. Arbitrary computed or masked-surface gestures are blocked. |
| `navigate`, `domain_transition`, tab context, create and close, including `_mcp` variants | **Limited.** Site-bound navigation/history, tab list/focus/open/close and tab ownership. The user separately shares a destination site, redirect or popup. New tab automation requires a shared parent on the same origin. |
| `upload_image`, `file_upload` | **Limited.** User-selected files can reach page file inputs. Dedicated screenshot-to-page, agent-selected paths and sidebar multimodal upload are open or blocked by the explicit file boundary. |
| `gif_creator` | **Limited.** User-controlled WebM/GIF capture and optional pointer/click/caption overlays in Chrome. Agent-controlled recording, selected-area recording, screenshot to caller workspace and multi-origin clips remain open. |
| `read_console_messages`, `read_network_requests` | **Limited.** Chrome bounded counts and approved timing/status detail. Raw messages, payloads and headers are blocked by the diagnostics boundary. |
| `resize_window` | **Open.** Reviewed browser window sizing is distinct from device emulation. |
| `shortcuts_list`, `shortcuts_execute` and saved/scheduled prompts | **Limited.** Sidebar workflow recording/replay and scheduled read-only text checks. Saved prompt templates, agent discovery/replay of saved workflows, and scheduled model execution remain open. |
| `plan_approval`, per-site permission choices and manual/auto/skip modes | **Limited.** Visible tab grants and individual action review. Declarative plan grants, durable Allow/Ask/Block rules and modes remain open. |
| Login/CAPTCHA handoff, `submit_credentials`, `request_access`, `request_full_control`, `request_teach_access` | **Limited.** Structured tab-level handoff pauses tools until the user resumes in the sidebar. Site access and sensitive actions require direct user interaction. Backend semantics of the named modes are unchecked. |
| `execute_js`, `execute_javascript`, `javascript_tool` | **Blocked.** Scoped structured probes only. |
| `list_connected_browsers`, `select_browser`, `switch_browser`, `remote_mcp` | **Limited.** Independent local endpoints by browser/profile alias. Cross-profile routing and remote MCP transport remain open. Vendor cloud remote management is proprietary. |
| Sidebar and Claude Code integration, Claude Desktop/Cowork, account authentication, organization policies, product telemetry | **Limited.** Local sidebar and standard local MCP are implemented. Vendor account and Cowork infrastructure are proprietary. Enterprise deployment policy and live third-party integrations remain unchecked here. |

## Browser MCP

| Reference commands or features | AINSEP coverage and remaining gap |
| --- | --- |
| `goto`, `tab`, `browser` | **Limited.** Tabs are explicitly shared with an owner. Fresh read and write grants are required across origins. The bridge exposes only shared tabs and named local endpoints, with no client-side profile switch. |
| `snapshot`, `find`, `get` | **Limited.** Bounded DOM outline, literal search and standard ref properties. The other tool supports scoped/deep Playwright accessibility snapshots, selectors, text targets and richer properties. |
| `click`, `hover`, `drag`, `scroll` | **Limited.** Native Chrome ref gestures, scrolling and protected embedded-frame targeting. Arbitrary selectors, free input and hidden/background parity require separate testing or implementation. |
| `fill`, `type`, `press`, `select`, `check`, `uncheck` | **Limited.** Ref-based editing and individual review, with conservative keyboard support. Native general typing, unrestricted key chords and richer select/input semantics remain restricted. |
| `upload`, `screenshot`, `pdf`, `download` | **Limited.** Explicit attachments, approved masked viewport shots and Chrome download receipts. Automatic paths, unmasked output and client-workspace file writes are blocked by the file or screenshot boundary. Full-page masked capture remains open. |
| `wait`, `dialog` | **Limited.** Condition-based waits and Chrome dialog watch/status/approved response. Arbitrary sleeps and blanket dialog handling remain open. |
| `console`, `requests`, `request` | **Limited.** Approved bounded event facts. Raw console messages and request/response bodies or headers are blocked. |
| `eval`, `cdp` | **Blocked.** Chrome uses selected internal protocol methods under tab ownership and document checks. |
| `help`, sequence/batch syntax | **Limited.** MCP exposes schemas and bounded typed sequential batches. Command-language interactive help remains open. |
| Background visibility, cursor overlay, connection recovery, signed pairing, shared daemon, extension-frame workaround | **Limited.** Native messaging with user sharing, tab ownership, Chrome overlays on user recordings, named endpoints and optional reconnect through the panel. Signed WebSocket pairing, hidden-tab rehabilitation, shared profile discovery and invasive extension-frame workarounds remain open or outside the grant model. |

## Nanobrowser

| Reference tools or features | AINSEP coverage and remaining gap |
| --- | --- |
| `snapshot`, `find`, `read`, `wait` | **Limited.** Bounded DOM outline, literal search, element properties, waits, assertions. Full per-frame accessibility tree, subtree observation, interactive-only filters, incremental diffs and adaptive output remain open. |
| `click`, `hover`, `scroll`, `press`, `set`, `type`, `fill_form` | **Limited.** Approved action tools with typed receipts and multi-field preflight. Richer control semantics, backend actionability and confidence-based write classification remain open. |
| `navigate`, `tabs`, `handle_dialog`, `ask_user` | **Limited.** Approved navigation and tab management, Chrome dialog tracking and tab-level manual handoff. Session assignment is exclusive per shared tab. Concurrent independent sidebar task groups and richer agent questions remain open. |
| `screenshot`, `upload`, attachment reader, save result file | **Limited.** Chrome masked shots, explicit file selection and attachments to site inputs. Agent reading of attached documents, exporting CSV/Markdown content, screenshot attachment to chat and voice input remain open. |
| `done`, conversation continuation, chat history, edit/replay/export, memory and saved prompts | **Limited.** Sidebar session and recorded workflows, with explicit stop and message output. Persistent sidebar conversation history, editable history, Markdown exports, memory and long-run summarization remain open. |
| Ask/Auto and site rules, stop and manual high-impact steps | **Limited.** Individual review and fresh origin grants. Durable site rules, broad policy modes and automatic risk assessment remain open. |
| Cloud/local model choice, per-task reasoning effort and settings | **Limited.** Anthropic, Gemini and OpenAI-compatible adapters. Dedicated Bedrock, provider presets, voice models, effort controls and local server interoperability tests remain open or unchecked. |
| Localization, theme, Firefox/Edge | **Limited.** Browser-specific Chrome and Firefox builds. Full localization and a verified Edge packaging path remain open. |

## Playwright MCP

| Documented tool names | AINSEP coverage and remaining gap |
| --- | --- |
| `browser_click`, `browser_drag`, `browser_hover`, `browser_press_key`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_file_upload` | **Limited.** Approved ref operations, Chrome native pointer and selected native keys, form preflight and explicit file uploads. Arbitrary selectors, unrestricted modifiers and locator actionability remain outside equivalent coverage. |
| `browser_drop` | **Open.** Dragging within a page is supported on Chrome. External file/data drops require a dedicated explicit attachment path. |
| `browser_navigate`, `browser_navigate_back`, `browser_tabs`, `browser_close`, `browser_handle_dialog` | **Limited.** Scoped tab management, history and Chrome dialog responses. Browser-wide close, unowned tabs and cross-origin automation are blocked or dependent on user sharing. |
| `browser_find`, `browser_snapshot`, `browser_wait_for`, `browser_generate_locator`, `browser_verify_element_visible`, `browser_verify_list_visible`, `browser_verify_text_visible`, `browser_verify_value` | **Limited.** Document-bound refs, literal text search, waits and assertions. Locator code generation, list assertions, selectable snapshot scopes and AX-tree parity remain open. |
| `browser_take_screenshot`, `browser_pdf_save` | **Limited.** Chrome masked viewport, region and element shots and approved PDFs in browser downloads. Full-page capture and caller-workspace saves remain open or outside the file boundary. |
| `browser_mouse_click_xy`, `browser_mouse_drag_xy`, `browser_mouse_move_xy`, `browser_mouse_down`, `browser_mouse_up`, `browser_mouse_wheel` | **Limited.** Chrome screenshot-bound click/double/right, hover and drag, plus scoped scrolling. Arbitrary coordinates, independent button hold/release and pixel-wheel dispatch remain outside the reviewed gesture design. |
| `browser_console_messages`, `browser_network_requests`, `browser_network_request` | **Limited.** Bounded Chrome diagnostic events and aggregate page timings. Raw log and request contents are blocked. |
| `browser_resize`, `browser_emulate_media`, `browser_network_state_set` | **Open.** Browser resize and constrained emulation require separate user-visible controls. |
| `browser_route`, `browser_route_list`, `browser_unroute` | **Open.** Scoped fixture traffic mocking would require an isolated test context. |
| `browser_cookie_clear`, `browser_cookie_delete`, `browser_cookie_get`, `browser_cookie_list`, `browser_cookie_set`, `browser_localstorage_clear`, `browser_localstorage_delete`, `browser_localstorage_get`, `browser_localstorage_list`, `browser_localstorage_set`, `browser_sessionstorage_clear`, `browser_sessionstorage_delete`, `browser_sessionstorage_get`, `browser_sessionstorage_list`, `browser_sessionstorage_set`, `browser_set_storage_state`, `browser_storage_state` | **Blocked.** Direct access to browser-held credentials and session storage is outside the shared-page boundary. |
| `browser_evaluate`, `browser_run_code_unsafe` | **Blocked.** Uses fixed probes and typed actions. |
| `browser_annotate`, `browser_hide_highlight`, `browser_highlight`, `browser_resume` | **Limited.** Screenshot-review indicators and manual tab resume. Persistent page annotations and independent element highlights remain open. |
| `browser_start_recording`, `browser_stop_recording`, `browser_start_video`, `browser_stop_video`, `browser_video_chapter`, `browser_video_hide_actions`, `browser_video_show_actions`, `browser_start_tracing`, `browser_stop_tracing` | **Limited.** User-controlled Chrome video and workflow recording with optional pointer/caption overlays. Agent controls, chapters, toggles during capture and browser traces remain open. |
| `browser_get_config`, persistent/isolated profiles, CDP or companion connection, MCP HTTP, client setup and workspace limits | **Limited.** User's current browser, native stdio and namespaced local companion profiles. Programmatic launches, HTTP transport and a caller-visible configuration tool remain open. |

## Chrome DevTools MCP

| Documented tool names | AINSEP coverage and remaining gap |
| --- | --- |
| `click`, `click_at`, `drag`, `fill`, `fill_form`, `handle_dialog`, `hover`, `press_key`, `type_text`, `upload_file` | **Limited.** Scoped approved controls, Chrome screenshot-bound coordinates, selected trusted keys and form preflight. General free-coordinate and native text APIs, raw paths and generalized locator support remain restricted. |
| `close_page`, `list_pages`, `navigate_page`, `new_page`, `select_page`, `wait_for` | **Limited.** Owned tabs, same-origin navigation/history and text/ref waits. Browser-wide page discovery remains outside the tab grant. |
| `emulate`, `resize_page` | **Open.** Device, identity, CPU, network, settings and viewport emulation require scoped development controls. |
| `performance_analyze_insight`, `performance_start_trace`, `performance_stop_trace`, `lighthouse_audit` | **Open.** AINSEP has aggregate timings, resource counts and short diagnostic windows. Trace analysis and Lighthouse need a separate developer environment. |
| `get_network_request`, `list_network_requests`, `get_console_message`, `list_console_messages` | **Limited.** Chrome metadata-only diagnostics. Individual raw content is blocked. |
| `evaluate_script`, `set_logpoints` | **Blocked.** Arbitrary script or program mutation is outside the tool boundary. |
| `get_css_styles` | **Open.** No CSS-rule or computed-style read tool. |
| `screencast_start`, `screencast_stop`, `take_screenshot`, `take_snapshot` | **Limited.** User-controlled Chrome recording, masked screenshots and DOM observation. Agent screencast control, full-page capture and an AX snapshot remain open. |
| `take_heapsnapshot`, `analyze_heapsnapshot_contexts`, `close_heapsnapshot`, `compare_heapsnapshots`, `get_heapsnapshot_class_nodes`, `get_heapsnapshot_details`, `get_heapsnapshot_dominators`, `get_heapsnapshot_duplicate_strings`, `get_heapsnapshot_edges`, `get_heapsnapshot_object_details`, `get_heapsnapshot_retainers`, `get_heapsnapshot_retaining_paths`, `get_heapsnapshot_summary`, `query_heapsnapshot_objects` | **Blocked.** A signed-in page heap can include data outside shared observations. |
| `mock_network`, `remove_network_mock` | **Open.** No scoped test-network interception. |
| `install_extension`, `list_extensions`, `reload_extension`, `trigger_extension_action`, `uninstall_extension` | **Blocked.** User-managed browser extensions are outside page ownership. |
| `execute_3p_developer_tool`, `list_3p_developer_tools`, `execute_webmcp_tool`, `list_webmcp_tools` | **Open.** No typed third-party discovery or explicit execution grants. |
| `get_os_app_state`, `install_pwa`, `launch_pwa`, `uninstall_pwa`, `configure_webauthn` | **Blocked.** OS app installs and browser identity controls are outside the page grant. |
| Android/debugging, browser-level auto-connect, slim mode, usage statistics and updates | **Limited.** Scoped browser extension and platform-specific schemas. Device debugging and browser-level debugger attach remain outside AINSEP. Store distribution and organization deployment are unchecked. |

## Hangwin MCP Chrome

| Documented tool names or features | AINSEP coverage and remaining gap |
| --- | --- |
| `get_windows_and_tabs`, `chrome_navigate`, `chrome_close_tabs`, `chrome_switch_tab`, `chrome_go_back_or_forward` | **Limited.** Owned tabs and same-origin grants. Whole-profile lists, window management and resize are outside current coverage. |
| `chrome_read_page`, `chrome_get_web_content`, `chrome_get_interactive_elements`, `search_tabs_content` | **Limited.** Bounded outline, literal search and tab-level observation. Whole-profile semantic indexing, raw HTML and arbitrary selector-scoped reads remain open or outside the grant. |
| `chrome_computer`, `chrome_click_element`, `chrome_fill_or_select`, `chrome_keyboard` | **Limited.** Ref actions and Chrome screenshot-based actions and keys. Arbitrary CSS selectors and browser shortcuts are unavailable. |
| `chrome_screenshot` | **Limited.** Masked viewport, region or current-ref capture in Chrome. Full-page, custom viewport and arbitrary selectors remain open. |
| `chrome_console`, `chrome_network_capture_start`, `chrome_network_capture_stop`, `chrome_network_debugger_start`, `chrome_network_debugger_stop`, `chrome_network_request` | **Limited.** Bounded Chrome metadata and aggregate page metrics. Raw payloads and general-purpose request forwarding are blocked. |
| `chrome_inject_script`, `chrome_send_command_to_inject_script` | **Blocked.** Scripts are bundled and narrowly typed. |
| `chrome_history`, `chrome_bookmark_search`, `chrome_bookmark_add`, `chrome_bookmark_delete` | **Blocked.** Whole-profile history and bookmark access are outside the current page grant. |
| Registered native host, stdio and Streamable HTTP, local semantic index with WebAssembly | **Limited.** Native host and local stdio are implemented. HTTP transport and semantic index remain open. [Hangwin tool reference](https://github.com/hangwin/mcp-chrome/blob/master/docs/TOOLS.md) |

## Stagehand v3

| Documented API or feature | AINSEP coverage and remaining gap |
| --- | --- |
| `observe()`, `act()`, selectors, deep locators and pages | **Limited.** Find and snapshot references split discovery from approved execution. Natural-language action compilation, Playwright/Puppeteer/Selenium adapters and portable locator recipes remain open. [Observe](https://docs.stagehand.dev/v3/basics/observe) |
| `extract()`, schema-defined structured extraction, visual extraction and subtree scope | **Limited.** Fixed-schema title, text, headings, links and tables with current-ref subtree and frame scope. Arbitrary schemas, model-based extraction, ignored selectors and server cache remain open. [Extract](https://docs.stagehand.dev/v3/basics/extract) |
| `agent()`, DOM, computer-use and hybrid modes, custom tools, structured outputs and context continuation | **Limited.** Sidebar agent, MCP client access, Chrome screenshot-bound actions and user approval. Extensible hybrid SDK, streaming callbacks, typed agent output and continuation APIs remain open. [Agent](https://docs.stagehand.dev/v3/basics/agent) |
| Deterministic replay and action cache, modular workflows, execution history, eval and logging hooks | **Limited.** Local recording/replay, read-only scheduled checks and scoped QA receipts. Durable deterministic replay, cache invalidation, detailed eval harness and SDK observability remain open. |
| WebMCP, clipboard APIs, SDK integration, model presets, local and Browserbase hosted sessions | **Limited.** Configured sidebar models and local MCP. WebMCP, clipboard, third-party SDK integrations and hosted-session support remain open. Browserbase hosting and server cache are proprietary. |

## AINSEP 0.6 additions and limits

| Capability | Status and behavior |
| --- | --- |
| Reviewed coordinate gestures | **Implemented on Chrome.** An approved masked screenshot can return a short-lived identifier tied to the tab and document. The review marks its points, checks that the captured image and target still match, and allows one authorized click, hover or drag. Masked regions, unsafe targets, document or viewport shifts and animated views that vary during review require a ref or manual control. |
| Trusted keyboard | **Implemented on Chrome.** Approved native key presses target a focused control from the latest main-document snapshot. Tab, Backspace, Delete and limited Shift combinations extend the existing synthetic key set. Sensitive and unverified form submission require manual control. |
| Manual handoff | **Implemented.** An owner requests a tab-level pause for login, verification or another manual step. The user resumes in the browser sidebar. Resuming invalidates old refs, and crossing origins releases the original tab grant. |
| Form preflight | **Implemented.** Up to six current refs can be preflighted before the user sees an approval. The session then requests individual approvals and stops with partial receipts on a decline, change or unconfirmed result. |
| Structured extraction | **Implemented.** Named title, visible-text, heading, same-origin-link or HTML-table fields can use the main page, an allowed frame or an element subtree. The result uses explicit output and scan bounds and marks extracted text as untrusted. |
| Element screenshots | **Implemented on Chrome.** Provide a current main-page snapshot ref for an approved crop of its visible part. The crop is applied after masking, and the ref and its geometry are checked around capture. Full-page capture remains open. Chromium temporarily changes rendering preferences for captures beyond the viewport. An implementation needs real pixel verification for off-screen masks and rejection of unstable layout. [Chromium capture implementation](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/content/browser/devtools/protocol/page_handler.cc) |
| QA and aggregate metrics | **Implemented.** Ref visibility, availability, checked and editable value assertions, bounded literal text checks, navigation timings and aggregated resource categories. The verification output reports match status and limits, with no returned input values. |
| Firefox parity | **Limited.** Firefox can use the shared scoped controller where its APIs support it. Chrome debugger features require Chrome, including trusted key input and screenshot-backed native gestures. The Firefox build’s README and platform capability catalogue describe the actual exposure. |
| Live validation | **Verified for Chrome and Firefox core.** The unpacked 0.6.0 build in a regular Chrome 158 profile connected to the native companion and offered 32 MCP tools. A local client shared a fixture, read its button, requested a native click, and verified that Chrome delivered a trusted click only after approval. The client released the tab. The first share request became visible after one sidebar reopen. The packaged add-on passed native MCP connection, tab sharing, exact-document read, approved page change, extraction, handoff and resume, stale-reference rejection, and Stop in Firefox 161. Live vendor-client sessions remain unchecked. |

### Full-page capture verification

A candidate implementation exercised document-space masks below the viewport, mismatched DOM and Chrome CSS geometry, layout shifts between probes and user approval with no pointer ID. Those mocked tests passed. The isolated Chrome for Testing process timed out before exposing its DevTools port, so the release keeps viewport, regional and element capture.

A real-browser regression needs a static document taller than the initial viewport, a masked field below the fold and an adjacent visible color control. Check the exact mask and control pixels in the approval preview, accept it, then verify that scroll is unchanged and the result has no pointer ID. Repeat on a page with fixed, sticky or layout-changing content and check that the request fails before a preview appears.
