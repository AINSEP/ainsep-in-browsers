# AINSEP in Browsers

AINSEP connects external MCP agents to your signed-in Chrome or Firefox browser. The sidebar shows what connected agents are doing. AINSEP acts on shared tabs without site or action approval prompts.

## Load the extension

1. Open `chrome://extensions` and turn on Developer mode.
2. Choose **Load unpacked** and select `dist/chrome` after building the checkout, or `apps/chrome-extension` inside the extracted portable ZIP. Use **Reload** to refresh a build already loaded from that location.
3. Open an HTTP or HTTPS page and choose **Open AINSEP** in the toolbar.
4. To use an existing tab, tell the agent which one. It can find and use any open web tab. To inspect a page yourself, use **Settings → Current tab → Share with sidebar**, then **Inspect**.

For Firefox 153 or later, load the Firefox XPI temporarily from `about:debugging#/runtime/this-firefox` and use the toolbar action to open the sidebar. The Firefox build exposes its supported tools to both the sidebar and the local companion.

From the repository root, run `npm ci` and `npm run build:dev` to build unpacked packages. Load `dist/chrome` in Chromium or Chrome for Testing using a disposable profile. Its fixed dev extension ID is `aedngmhodklokonohfklenfffbmdgibl`. Use that ID if you register the companion for the dev build. In Firefox, temporarily load `dist/firefox/manifest.json` from `about:debugging`.

The always-dark sidebar opens to **Agents** by default and remembers your last tab selection. The **Chat** icon remains, but the composer reads “Chat coming soon” and does not send messages. Give instructions to your agent in its MCP client.

## Connect a local agent

After [companion setup](companion.md), the native host connects automatically. The handshake in the header is green when connected, amber while connecting and red when not connected. Select it to open **Settings → Companion** for the install command and connection controls. The header’s **Task history** icon opens Activity with recent tab shares, releases and agent actions. The agent can call `browser_open` to open a site in a new background tab and share its committed page. The extension declares host access at installation, and shared tabs stay available when they navigate to a different site. To use a tab you already have, the agent finds it with `browser_list_tabs` and starts using it with `browser_request_tab` and its `tabId`. You do not need to share it first. The agent can take a tab from the sidebar, but not from another agent. It can also ask you to choose: activate the page you want it to use and select **Share with MCP session**. When another session owns the tab, the sidebar offers an explicit transfer. **Release** removes the current tab from the session. **Stop all** appears while a sidebar task, agent tab action, workflow or recording is running. It releases shared tabs, stops running work, pauses scheduled checks and shows a summary.

The **Agents** robot icon opens a live feed with each client’s name, shared tabs and steps. A dot shows when a client is acting. Use **Stop** on a client’s card to end that session and release just its tabs. When no agents appear, use **How to connect an agent** for companion setup. The MCP inbox and reply tools remain available, but the sidebar does not send or display chat messages.

A yellow glow and the “AINSEP is working here” pill appear on a tab while an external agent is using it. They stay visible for about three seconds after a call to avoid flicker between calls. Supported browsers also show a yellow tab group named **AINSEP** for active tabs when they can be grouped in place. Pinned tabs and existing user groups are left alone. Idle tabs stay shared and the indicators return on the next call. Disconnecting a client or ending the companion session releases its shares and clears the indicators without closing the tabs.

Sharing a tab covers the frames embedded in it, including payment, sign-in and support frames from other sites. Blank and `srcdoc` frames count as part of the page that wrote them. An agent can read them and use their controls by reference or by CSS selector. A selector for an action looks in the page's own documents first and searches embedded sites and blank frames only when nothing there matches. A snapshot lists up to six documents and leaves out embedded sites with nothing to use or no answer within a second. A reference ends when its frame loads another document.

### Continue a session after a client restarts

A client that restarts or loses its connection starts a new session, and its tabs are released. They stay open. Replies from `browser_open`, `browser_request_tab` and `browser_list_tabs` include a random `sessionKey` while the session has a tab. A new connection that passes this key to `browser_request_tab` takes back those tabs and the session's name. Each tab is reported separately, so one that was closed or is in use by another agent does not hold up the others. The key keeps working after the next restart.

Only the session that had the tabs is told the key. A client with the same name does not get them. A session that is still connected cannot be continued by another client. **Stop** on a session or **Stop all** ends it for good. Keys last until the browser or extension restarts, and AINSEP remembers the 24 most recent sessions. Element references, attachments and a pending handoff do not carry over.

| Tool | Behavior |
| --- | --- |
| `browser_request_tab` | Use a tab the user already has open. Pass its `tabId` to start at once, or leave it out to ask the user to choose a tab. Pass a `sessionKey` to take back the tabs of an earlier session. A page that the browser unloaded to save memory is loaded again |
| `browser_open` | Open an HTTP(S) URL in a new background tab and share it with the caller. Pass `urls` to open several pages, each reported separately, and `read` to include the main text of each page |
| `browser_list_tabs` | List tabs shared with the caller. Set `all` to list every open web tab, or pass a `query` to search their titles and addresses |
| `browser_chat_inbox` | Poll for new sidebar messages with optional `waitMs` (defaults to 15 seconds, or use 0 to check immediately). Each message has an `id`, `text`, `tabId` and `url` |
| `browser_chat_reply` | Store `text` in the window’s chat transcript (not shown while sidebar Chat is disabled). Use `messageId` to address the originating window, or omit it to use the latest inbox message or active window |
| `browser_snapshot` | Read a bounded outline and optional rendered text. Fields that the page requires have `required: true` |
| `browser_extract` | Extract named fields as text, headings, links, a table, or repeated records from the shared page or an element, including lists that load rows as they scroll. See [repeated records](#repeated-records) |
| `browser_page_text` | Read the main readable text of the shared page in pages, like a reader view. `format: "markdown"` keeps headings, links, lists, tables, code and image descriptions, and adds the text of embedded frames. It also reads a PDF that the tab shows |
| `browser_read_page` | Read the accessibility tree across permitted frames and open shadow roots. `state` holds states such as `checked`, `disabled` and `required`. Scope it by frame or subtree, filter by depth or interactivity, and set `includeBoxes` for viewport CSS element boxes. `coordinateSpace` is `viewport-css`, or `frame-css` when a hidden or transformed frame keeps its boxes relative to itself |
| `browser_find` | Find one element by CSS selector, rank controls by name, label, role, placeholder and nearby text, or search observation text with a regular expression |
| `browser_element` | Read fixed metadata such as role, checked state or the path of a same-origin link |
| `browser_wait` | Wait with a timeout for text, a ref or selector state, a URL change or match, a top-level commit, a tracked download or network idle |
| `browser_click` | Click by snapshot reference or CSS selector. Optional native gestures are `click`, `double`, and `right`. Set `holdMs` to press and hold for that many milliseconds, up to 90,000. Chrome holds the real mouse button and Firefox sends synthetic events. A click reports `navigated: true` with the committed destination URL, or `childTabId` for a tab the page opened, if observed shortly after dispatch. A download that the page starts promptly is reported under `download` with its completed path and size, or as uncertain with one or more download IDs for `browser_wait` |
| `browser_type` | Replace the contents of a text field or rich-text editor by reference or CSS selector, or add to its end with `append`. With `format: "html"`, a rich-text editor receives formatted text as if it were pasted, without scripts, event handlers or `javascript:` addresses. Both browsers send the editor the typing and paste events that it listens for, and report whether its text matches afterward. The receipt lists the page changes, such as suggestions or a validation error |
| `browser_press` | Send a supported key to a referenced element. Chrome can use trusted input for more keys. Enter and Space report a navigation, child tab or download as `browser_click` does |
| `browser_hover` | Move the pointer to an element by reference or CSS selector |
| `browser_drag` | Drag one visible element onto another |
| `browser_check` | Set a checkbox or switch state |
| `browser_scroll` | Scroll a viewport or the region around a referenced element, or leave out `direction` to bring that element into view. `remaining` gives the pixels left in the direction |
| `browser_history` | Reload or traverse browser history, including across origins. Use `{ "action": "list_tasks" }` to list saved sidebar tasks |
| `browser_select` | Select a dropdown option by `label`, a day by `date` (YYYY-MM-DD), or the complete set for a native multiple-choice list with `labels`, which takes option labels or values. In a scripted dropdown or search field, the tool opens the control, searches or scrolls its list and chooses the option. In a scripted calendar it goes to the month and chooses the day. The receipt says whether the control shows the choice, and lists `options` when no single option matches. For native lists it lists the options that are `selected` after the page's input and change events. An empty set clears the list |
| `browser_fill_form` | Preflight and update referenced fields in order. A select field takes `label` or `labels` as `browser_select` does |
| `browser_form_fill` | Set fields by ref or exact label, with per-field receipts for text, textarea, select, radio, checkbox, contenteditable, date, and range. An array sets the complete selection of a multiple-choice list |
| `browser_list_attachments` | List file IDs chosen by the user for the current tab |
| `browser_upload` | Set files on a file input from sidebar attachments or artifact IDs, local paths on the companion computer, or a masked screenshot of the tab. In Chrome, `chooser: true` clicks a visible control and uses the file chooser it opens for a hidden or dynamic input. `drop: true` drops the files on a drag-and-drop area |
| `browser_screenshot` | Capture a masked viewport, region, visible element by reference or CSS selector, or stable full page. Regions and elements retain up to native resolution |
| `browser_pointer` | Use a pointer gesture tied to the latest masked screenshot. Firefox sends synthetic events |
| `browser_record` | Start, stop and export a masked GIF or WebM in Chrome with a viewport region and overlays |
| `browser_shortcuts` | List, save, edit, delete and run saved prompts and workflows |
| `list_connected_browsers` | List connected local browser/profile aliases and the current MCP selection |
| `select_browser` | Route subsequent MCP calls to the selected browser and alias |
| `switch_browser` | Switch the MCP session to another connected browser/profile |
| `browser_handoff` | Request a manual tab handoff, use `pause_task` and `resume_task` to control all tabs in the session, or use `done` with a `message` to say that a task is finished. If the user enabled alerts, a request and `done` each show a desktop alert in Chrome and Firefox |
| `browser_navigate` | Open an HTTP(S) URL in the shared tab, including on another site. Chrome reports a page's prompt about unsaved changes for `browser_dialog` to answer. In Firefox, answer it in the browser |
| `browser_tab` | Open, focus or close a shared tab. Discover page-opened tabs and popup windows with `list_popups`, then share a selected target with `adopt_popup` |
| `browser_resize` | Resize the browser window that holds the shared tab |
| `browser_dialog` | Chrome watches JavaScript alerts, confirms, prompts and beforeunload dialogs and can accept or dismiss them. Firefox requires browser interaction |
| `browser_diagnostics` | Sample browser activity or record and export a Chrome engine trace or Firefox Web Performance timeline                                                   |
| `browser_verify` | Check visible text in the main document and every readable frame, or a referenced control's current state |
| `browser_page_metrics` | Read aggregate page timings and resource categories |
| `browser_pdf` | Print the shared page to PDF. Chrome saves to downloads and Firefox opens its save dialog |
| `browser_download` | Save a file from an exact HTTP(S) URL. Use `startOnly` to receive a download ID for a subsequent `download_complete` wait |
| `browser_artifact` | List or read generated results, completed downloads, extraction results and selected attachments. Read text or images, format table-like JSON as CSV or Markdown, or reuse the file ID in `browser_upload` |
| `browser_batch` | Execute typed steps with per-step receipts. Oversized results return a summary with a file receipt in `result.file`. Set `continueOnError` to keep going after a failure |
| `browser_release_tab` | Release a tab and its element references |
| `browser_evaluate` | Run JavaScript in the shared page and return its value or exception |
| `browser_console` | Read the shared tab’s console, subscribe to live MCP logging, or continue from a sequence number |
| `browser_network` | List or look up requests, export redacted HAR, and manage request routes                                                                       |
| `browser_keyboard` | Send key presses with modifiers or insert text at the current focus. Set pacing with text for per-character key events. Firefox sends synthetic events |
| `browser_mouse` | Click, double-click, right-click, hover, drag or scroll at viewport coordinates, also in background tabs and minimized windows. `holdMs` keeps the button down for a click. Firefox sends synthetic events |
| `browser_clipboard` | Read or replace the computer's clipboard text, which the user and other apps share. It needs no shared tab. Long text continues from `nextOffset`. A write reads the clipboard back and reports `verified`. Images and other formats are not returned |
| `browser_emulate`          | Chrome only. Set, inspect or reset tab viewport, location, locale, media, CPU and network emulation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `browser_storage`          | List, read or change application cookies, local storage, session storage and IndexedDB in a selected shared document                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Oversized batch steps return `result.omitted: true` and a file receipt with `fileId`, `filename`, `mimeType`, `bytes`, `downloadId` and `complete`. The session file contains the complete masked step result. A session-only file has `downloadId: null`. A completed generated browser download, such as Chrome PDF, also returns its saved `path`.

Read the file with `browser_artifact` using `{ "action": "read", "fileId": "…" }`. Continue text reads by passing `nextOffset` as `offset`. Small generated images arrive as MCP image content with their MIME type. For images with `encoding: "base64"`, concatenate the `text` from each MCP text result in offset order before decoding.

Tree and find references stay valid for live elements through DOM updates and expire on navigation. The extension checks the target's identity and whether it is covered before dispatch. History receipts report when the browser accepts the request. Take a fresh snapshot to confirm the destination. If the browser shows its own error page instead, page tools and the `navigation_committed` and `url_matches` waits say that the page could not be loaded and give the browser's reason, such as `net::ERR_NAME_NOT_RESOLVED` in Chrome or `dnsNotFound` in Firefox. `browser_navigate` and `browser_history` still work from there. Receipts report the dispatch and observed page change separately. The in-page guards require user handoff for password fields and detected payment or credential actions.

Browsers unload tabs that have not been used for a while. When a tool needs the page of such a tab, the extension loads the page again, waits up to ten seconds for it and then runs the tool. The reply's `pageReloaded` field says so. References from before the reload no longer work, and input that was not saved may be gone.

Before filling a form whose field handlers may open a JavaScript dialog, start `browser_dialog` with `action: "watch"` so the fill can report the interruption instead of waiting on a blocked page. Firefox has no dialog observer, so handle its dialogs directly in the browser. Some pages ask whether to leave when they hold unsaved changes. In Chrome, `browser_navigate`, `browser_history` and closing a tab report that prompt with `requiresDialog: true`. Accept it with `browser_dialog` to leave, or dismiss it to stay. If the debugger could not attach first, answer the prompt in Chrome. Before a click that may leave such a page, start a dialog watch. In Firefox, answer the prompt in the browser. A Chrome dialog watch can run alongside one native pointer, native keyboard, or capture operation on the same tab. If a watched dialog interrupts native input, a queued receipt requires that the keydown, the first button press of a click or drag, or the move for a standalone hover has been issued. Diagnostics, PDF export and `browser_evaluate` also use the tab's one operation slot, so they can run alongside a dialog watch and console and network tracking. A visual recording holds that operation slot, so finish recording before starting native gestures, screenshots, diagnostics, a PDF export, or JavaScript. Console and network tracking keeps Chrome's debugger attached, with Chrome's debugging banner, until the tab is released or the banner is cancelled. It continues across navigations, and each read returns only entries from the current site.

Chrome blocks the debugger while another extension has a frame in the page, such as a password manager's inline menu. Tools that need the debugger then return an error that says how to clear it. Snapshots and clicks by ref keep working, and the other tools recover once the frame is gone.

Console entries show logged objects and arrays as JSON text. A map or set shows its type and size there, and `browser_evaluate` lists the items of a map, set or typed array as well. Chrome reads a logged object just after the call, so a page that changes the object at once can show the newer values. It keeps its own short description for objects nested more than five levels deep.

On Firefox, `browser_evaluate` uses page JavaScript in the main world. A page whose content security policy blocks eval refuses it, and Firefox cannot interrupt a script that is already running. Console tracking starts when the hook is installed on each top-level page. Firefox reports network requests when the extension can access both the page and request sites.

For MCP batches and forms, the companion sets an absolute deadline of 110 seconds per form field or batch step. If it expires, inspect the page before continuing from the [partial result](companion.md#tool-deadlines). Clients can impose their own shorter timeout.

A click with `holdMs` presses the left button, waits, and releases it at the same point, for controls such as "hold to confirm". The two browsers differ. Chrome sends real mouse input, so the page cannot tell it from a person's. Firefox sends synthetic events with `isTrusted: false`, which some pages ignore, and it does not show the `:active` style. If the call is cancelled or times out, or a dialog opens, the button is released early, and the page can treat that as an ordinary click. If the page navigates during the hold, the call ends there and reports the navigation.

Receipts for input tools carry a `changes` field about 120 ms after the input. It can hold the new page title and address, up to 12 new or changed controls with refs you can use at once, up to 12 lines of new text (`shown`), and up to 8 lines that went away (`gone`). A field that the page rejected includes the browser's validation message. `changes` is the word `None` when nothing changed. In a background tab it says that the action may have worked, because pages there can update late, so check before you repeat the action. Sensitive fields stay masked. The field is left out when a page or frame that took part cannot be read, for example after a navigation. Later changes need `browser_wait` or a fresh snapshot.

In a batch, a receipt whose change report is too long keeps the rest of the receipt. Batch results omit other individual payloads over 1,100 bytes. By default, a tool error ends the batch and reports `failedTool` and `error` alongside the earlier receipts. With `continueOnError` enabled, errors appear among the per-step receipts. Run a standalone snapshot when you need new element references. Every snapshot replaces the prior references for that tab. A fresh accessibility tree read replaces earlier tree refs for the same document. Continue with `nextCursor` to keep refs from earlier pages of that read.

### Repeated records

Use the `records` kind of `browser_extract` to read a list of rows or cards as typed values. `item` is the CSS selector of one record, and each column has a `name`, a `selector` inside the record and a `type`. A column without a `selector` reads the whole record.

```json
{
  "name": "orders",
  "kind": "records",
  "within": "#open-orders",
  "item": ".order",
  "columns": [
    { "name": "title", "selector": "h3" },
    { "name": "total", "selector": ".total", "type": "number" },
    { "name": "due", "selector": "time", "type": "date" },
    { "name": "note", "selector": ".note", "optional": true }
  ]
}
```

- `within` limits the read to one section when a page has several similar lists. It must match exactly one visible element.
- Types are `text` (the default), `number`, `boolean`, `date` and `link`. Dates must be in ISO format or in a `datetime` attribute. A value that has no clear reading, such as `1.234` or `03/05/2026`, is `null` and its text is reported.
- `match` keeps the records whose text contains a phrase. `start` skips records. To continue a long list, pass the `next` value from the `limit` entry as `start`.
- `omissions` lists what each field left out. An entry for a column gives the reason and the positions of its records in this reply. Reasons are `missing`, `hidden`, `sensitive`, `type`, `truncated` and `first-of-several`. A missing value in an `optional` column is not reported.
- Other entries cover hidden records, embedded frames and closed shadow roots in the section, and the reply and scan limits. To read an embedded frame, call the tool with its `frameId`.
- Password, card and other sensitive values stay masked.
- For a list that loads more rows as it scrolls, or keeps only the visible ones on the page, set `scroll` to `true` next to `fields` and give one `records` field. AINSEP scrolls from the top of the list to its end, collects each row once, and restores the scroll position. `timeoutMs` sets how long it may take (20 seconds by default).
- `scroll.stopped` in the result is `end` when the list brought nothing new for about three seconds at its end, `time` when the time ran out first, and `background` when the tab was in the background, where many sites do not load more rows. Focus the tab and read again to confirm such an end. The read does not click **Load more** buttons.
- Rows with equal values count as separate records only if the page shows them together. Add a column that tells them apart, such as a link. Rows without any value, such as a header, are left out and reported as `empty`.
- The reply holds up to about 48 KB of a scrolled list. The file in `fileId` holds all of it. Read the rest with `browser_artifact`.
- Export a result that has one list as a CSV or Markdown table with `browser_artifact`. Each record becomes a row.

### Screenshots, visual recording, and attachments

- **Screenshot** captures the viewport and shows the masked image under **Settings → Current tab**. AINSEP masks visible form regions, embeds and detected sensitive text. Use **Download screenshot** to save the image.
- Use `selector` as an alternative to `ref` for click, type, hover and screenshot, or as an alternative to the text query in find. A selector must match exactly one element. Errors identify the matching element labels and frames. `browser_find` can search a single permitted frame with `frameId`, and its `pattern` option searches normalized observation text with a regular expression and returns ancestor context. `browser_read_page` reports element boxes in viewport CSS coordinates for the shared page, including elements inside permitted frames. Existing sensitive-field and screenshot masking rules apply, including masks over embedded documents.
- Pass `vitals: true` to `browser_page_metrics` for Core Web Vitals and reasons for unavailable values. `browser_diagnostics` uses `startTrace`, `traceStatus`, `stopTrace`, and `discardTrace`. A trace follows the tab share across navigation. Chrome saves a frame-attributed engine trace and Firefox saves a Web Performance timeline.
- `browser_storage` uses the selected document’s storage context. Cookie IDs distinguish paths and partitions. Sign-in and HttpOnly cookie values and recognized sensitive fields are hidden. IndexedDB writes use JSON values and report success after the transaction commits.
- In Chrome, `browser_emulate` applies tab-scoped device, location, media, CPU and network settings. Locale changes target JavaScript internationalization. The browser’s site permission still governs geolocation access. Settings survive navigation and reset when the tab share ends.
- Use `browser_console` with `action: "subscribe"` for live MCP logging notifications. A subscription follows the tab share, including navigation. Use its generation and sequence with the `after` cursor on reads to recover retained messages after a delivery gap. Use `unsubscribe` with its ID to stop live delivery. Both retained and live console messages are untrusted page content. On Chrome, `setLogpoint` observes a generated script location using a one-based line and column. Its results appear in the console feed. List or remove points with `logpoints`, `removeLogpoint`, and `clearLogpoints`.
- Call `browser_network` before reproducing a request. List calls return a public ID for each redirect hop. Use `action: "get"` and `requestId` for available timing phases, headers and structured bodies, or `action: "har"` to export the retained log as a HAR 1.2 artifact. Use `output: "file"` to save a local copy. List calls with `detail: true` show available headers and bodies across origins. Credential headers and password, card and token fields are redacted. Bodies are returned as values parsed from JSON or URL-encoded form data. Firefox may omit browser-managed headers, multipart file bytes, or bodies for blocked, cached or failed requests. Opaque or oversized bodies report why they are unavailable.
- Use `browser_network` with `action: "route"` to install a block or response replacement for the shared tab. Chrome also supports fixture fulfillment before contacting the server. Firefox replaces the upstream body when its response filter is available and preserves the status. Use `routes` to see hit counts, `unroute` to remove one rule, and `clearRoutes` to remove all rules. Routes survive navigation and are removed when the share ends.
- Call `browser_handoff` with `action: "done"` and a short `message` when a task is finished. The message appears in **Activity**. With alerts on, it also appears as a desktop alert, and clicking the alert opens the tab if the call named a `tabId`. If the result says `alerted: false`, tell the user in the conversation. The alert for a handoff request goes away when the wait ends.
- Call `browser_handoff` with `pause_task` or `resume_task` and omit `tabId` to pause at the next checkpoint or release queued work. An operation already dispatched can finish. Sidebar **Activity** and `browser_history` with `action: "list_tasks"` show saved prompts, tabs, step names and outcomes.
- Set `fullPage: true` in `browser_screenshot` to capture a stable shared page from top to bottom. The browser keeps the current scroll position and masks off-screen regions before returning the image. The result includes the document's CSS dimensions. Pointer actions require a viewport-based screenshot. Full-page capture requires a visible document without pinch zoom, layout-affecting scrollbars, fixed or sticky content, running animations, or deferred layout. Documents can measure up to 4,096 CSS pixels wide and 12,000 tall, with a maximum area of 24 million CSS pixels. Images scale to at most 2,200 pixels on the longest edge and may shrink further to fit the image byte limit.
- **Record clip** records masked tab frames at about two frames per second for up to two minutes. The tab shows a red **REC** badge. Choose **Show pointer and click times** or enter a caption before recording to draw them on the exported clip. Use **Stop recording** to preview and download WebM or GIF. Enable **Continue across pages on this site** to follow the tab through same-origin navigation. Tab release, a site change, or **Stop all** ends recording. The sidebar keeps the clip in memory until you discard it, replace it, or close the panel.
- **Agent recording** uses `browser_record` with `action: "start"`, a `tabId`, an optional CSS-pixel `region`, `format: "gif"` or `"webm"`, and optional `pointer`, `clicks`, and `caption` overlays. `stop` and `export` use the returned `recordingId`. Export returns the absolute path of the completed local browser download, along with its byte count and MIME type. The glow and pill stay out of every frame.
- **Attach files** lets the user stage files totaling up to 6 MiB. Each attachment is scoped to the current tab and session. The site may start an upload when its file input changes.
- Pass absolute `paths` on the computer running the companion to upload local files. The companion infers MIME types from extensions and streams files in chunks below the message size limit. Pass `screenshot: true` to attach the masked image of the shared tab’s viewport. In Chrome, pass `chooser: true` with the ref of a visible control to attach through the file chooser it opens, even when the input is hidden or created on demand.
- Pass `drop: true` with the ref of a drag-and-drop area to drop the files there, in Chrome and Firefox. `browser_find` with a CSS `selector` returns a ref for an area that is not a control. The page receives real `File` objects through dragenter, dragover and drop, but the events are synthetic, so a page that checks `isTrusted` may ignore them. The receipt has `accepted: true` when the page cancelled the drop event, which is how a page takes a drop. It has `accepted: false` when nothing accepted the drag, and then no drop event is sent, or when the page allowed the drag but did not handle the drop. Inspect the page to confirm what it did with the files.
- **Reading a PDF:** when the tab shows a PDF from a web address, `browser_page_text` fetches the file and returns its text under a `[Page N]` heading for each page. It reads files up to 50 MB and stops after 1,000 pages, 100 MB of uncompressed page content or 20 seconds. The last line then says which page it reached. Where the file does not say which character a sign stands for, the text shows `�` and the page heading gives the reason. A page without text says that it may be an image. The result has `incomplete: true` when something could not be read. The reader does not support encrypted files, scanned pages, LZW compression, or PDFs from `blob:` and `file:` addresses.
- **PDF and file downloads** save up to 8 MiB in browser downloads. PDF export in Firefox opens the save dialog. A tool returns a save receipt.

### Shortcuts and workflows

Saved workflows use the available browser extension storage. A quota failure reports the browser error and keeps an unsaved recording available to retry.

- **Save a prompt** saves instructions for reuse. An MCP agent can call `browser_shortcuts` with `action: "list"`, then `"run"` with a `shortcutId` to retrieve and follow a saved prompt, or replay a workflow with a shared `tabId` and any fresh input `values`. The catalog also supports `save`, `edit` and `delete`.

- **Record workflow** captures manual clicks and field changes in the top-level page and actions Ainsep successfully dispatches. Save the recording to replay it from the same starting page. Replay verifies the current page and target for each action. Typed values and attachment contents are supplied again when running the workflow.
- **New page check** watches a saved address for a phrase and keeps the most recent result. Use **Check now** or schedule it hourly, daily, or weekly. Scheduled page checks run in background tabs while Chrome is available. A scheduled replay appears as ready for the user to start. **Enable alerts** adds desktop alerts for page checks, for requests that need you and for finished tasks. The browser asks you once.

## Build scope

The build covers HTTP(S) tabs, the documents embedded in them, and open shadow roots. Both browsers provide accessibility tree reads, masked screenshots, PDF export, JavaScript evaluation, and console and network logs. Chrome also supports trusted input, debugger diagnostics and recording. Firefox sends synthetic pointer and keyboard events. Covered or transformed frames may require repositioning. Signed-in production sites require separate verification.

Run `npm test` from the project root. The real-browser smoke command `npm run smoke` uses Playwright's bundled Chromium. Set `AINSEP_CHROME` to use a separate Chrome for Testing executable. The smoke test uses a disposable profile and loopback fixtures with the packaged manifest.
