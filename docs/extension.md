# AINSEP in Browsers

AINSEP is a sidebar assistant and MCP browser tool provider for Chrome and Firefox. Both paths use the extension's tab registry, document snapshots, and review controls. The browser builds share these controls and provide their own API adapters.

## Load the extension

1. Open `chrome://extensions` and turn on Developer mode.
2. Choose **Load unpacked** and select `dist/chrome` after building the checkout, or `apps/chrome-extension` inside the extracted portable ZIP. Use **Reload** to refresh a build already loaded from that location.
3. Open an HTTP or HTTPS page and click the Ainsep toolbar icon.
4. Choose **Share with sidebar** and approve Chrome's site access prompt. Choose **Inspect** to see the controls Ainsep can read.

For Firefox 153 or later, load the Firefox XPI temporarily from `about:debugging#/runtime/this-firefox` and use the toolbar action to open the sidebar. The Firefox build exposes its supported tools to both the sidebar and the local companion.

From the repository root, run `npm ci` and `npm run build:dev` to build unpacked packages. Load `dist/chrome` in Chromium or Chrome for Testing using a disposable profile. Its fixed dev extension ID is `aedngmhodklokonohfklenfffbmdgibl`. Use that ID if you register the companion for the dev build. In Firefox, temporarily load `dist/firefox/manifest.json` from `about:debugging`.

To chat from the sidebar, choose the key icon (**API key**) and enter an API model ID and key for Anthropic, Google Gemini, or an OpenAI-compatible Chat Completions endpoint. The OpenAI-compatible option also accepts local endpoints with tool support. Model settings and the API key are held in the browser's extension session storage, which clears when the browser restarts. Chat messages and shared page observations go to the endpoint you configure. The sidebar works without the companion.

## Connect DoItForMe or another agent

Follow the [companion setup](companion.md) and connect it with **Connect companion** at the top of the sidebar. **Activity** lists recent tab shares, releases and agent actions, newest first. The agent calls `browser_request_tab` to ask for a page. Activate the page you want it to use and choose **Share with MCP session**. When another session owns the tab, the sidebar offers an explicit transfer. **Release** removes the current tab from the session. **Stop all** releases all tabs, ends visual recording, cancels pending actions, and pauses scheduled checks.

Expand **Embedded frames** to share a specific cross-origin frame in the current tab. The current tab owner can then inspect and interact with that frame. Grant additional cross-origin parents when interacting with a nested frame. Replacing the embedded document or the main page ends that frame grant.

| Tool | Behavior |
| --- | --- |
| `browser_request_tab` | Ask the user to share a page |
| `browser_list_tabs` | List tabs shared with the caller |
| `browser_snapshot` | Read a bounded outline and optional rendered text |
| `browser_extract` | Extract named fields as text, headings, links, or a table from the shared page or an element |
| `browser_page_text` | Read the main readable text of the shared page in pages, like a reader view |
| `browser_find` | Find visible text and named controls in the main page or an authorized snapshot frame |
| `browser_element` | Read fixed metadata such as role, checked state or the path of a same-origin link |
| `browser_wait` | Wait briefly for visible text or a referenced element to appear or disappear |
| `browser_click` | Request approval for a click using a snapshot reference. Optional native gestures are `click`, `double`, and `right` |
| `browser_type` | Request approval to replace a text field |
| `browser_press` | Request approval to send a supported key to a referenced element. Chrome can use trusted input for more keys |
| `browser_hover` | Request approval to move Chrome's pointer to an element |
| `browser_drag` | Request approval to drag one visible element onto another |
| `browser_check` | Request approval to set a checkbox or switch state |
| `browser_scroll` | Request approval to scroll a viewport or the region around a referenced element |
| `browser_history` | Request approval to reload or traverse same-origin Chrome history |
| `browser_select` | Request approval to select a dropdown option |
| `browser_fill_form` | Verify up to six referenced fields and request approval for each change |
| `browser_list_attachments` | List file IDs chosen by the user for the current tab |
| `browser_upload` | Request approval to provide the selected files to a file input |
| `browser_screenshot` | Capture a masked, user-reviewed viewport, region, visible element, or stable full page in Chrome. A region or element keeps up to its native resolution |
| `browser_pointer` | Review a Chrome pointer gesture tied to the last approved screenshot |
| `browser_handoff` | Pause the agent for user input and resume from the sidebar |
| `browser_navigate` | Request approval to open a URL on the shared origin |
| `browser_tab` | Request approval to open and group a same-origin tab, or focus or close a shared tab |
| `browser_resize` | Request approval to resize the browser window that holds the shared tab |
| `browser_dialog` | Start watching before triggering a JavaScript dialog, then request approval to accept or dismiss it |
| `browser_diagnostics` | Take a short sample of same-origin console and network counts. Request approval to add top-level event timing, status and source positions |
| `browser_verify` | Check visible text or a referenced control's current state |
| `browser_page_metrics` | Read aggregate page timings and resource categories |
| `browser_pdf` | Request approval to print the shared page into Chrome downloads |
| `browser_download` | Request approval to fetch an exact same-origin URL and save the file locally |
| `browser_batch` | Execute up to six typed steps in order with approval for each write |
| `browser_release_tab` | Release a tab and its element references |
| `browser_evaluate` | Request approval to run JavaScript in the shared page and return its value or exception |
| `browser_console` | After one approval, read console messages and uncaught exceptions from the shared site |
| `browser_network` | After one approval, list the shared site's request URLs, methods, status and timing without headers or bodies |
| `browser_keyboard` | Request approval to send Chrome key presses with modifiers, or typed text, to whatever has focus |
| `browser_mouse` | Request approval for a Chrome click, double-click, right-click, hover, drag or wheel scroll at viewport coordinates |

References expire when the document or snapshot changes. The extension checks the target's identity and whether it is covered before dispatch. History requests return a queued receipt. Take a fresh snapshot to confirm the destination. Receipts report the dispatch and observed page change separately. Password fields and detected payment or credential actions require user handoff.

A Chrome dialog watch can run alongside one native pointer, native keyboard, or capture operation on the same tab. If a watched dialog interrupts native input, a queued receipt requires that the approved keydown, the first button press of a click or drag, or the move for a standalone hover has been issued. Accepting or dismissing the dialog requires separate approval. Diagnostics, PDF export and `browser_evaluate` also use the tab's one operation slot, so they can run alongside a dialog watch and console and network tracking. A visual recording holds that operation slot, so finish recording before starting native gestures, screenshots, diagnostics, a PDF export, or JavaScript. Console and network tracking keeps Chrome's debugger attached, with Chrome's debugging banner, until the tab is released or the banner is cancelled. It continues across same-site navigations, and each read returns only entries from the current site.

Firefox has no debugger API. Its `browser_evaluate` runs the script as page JavaScript in the main world, so a page whose content security policy blocks eval refuses it, and Firefox cannot stop a script that is already running. Its console tracking hooks the console of each top-level page of the tracked tab from the time tracking starts, so messages logged earlier, or before the hook is installed on a new page, are missing. Its network tracking uses `webRequest`, which reports a request only when the add-on has access to both the request's site and the page's site.

For MCP batches and forms, the companion sets an absolute deadline of 110 seconds per approval opportunity, with a 110-second minimum and a six-opportunity cap. If it expires, inspect the page before continuing from the [partial result](companion.md#tool-deadlines). Clients can impose their own shorter timeout.

Batch results omit individual payloads over 1,100 bytes. Run a standalone snapshot when you need new element references. Every snapshot replaces the prior references for that tab.

### Screenshots, visual recording, and attachments

- **Screenshot** prepares a viewport preview. Ainsep uses Chrome's debugger permission for capture on the specified tab, masks visible form regions, embeds and detected sensitive text, and shows the image before the user authorizes sharing. The approved sidebar image can also be downloaded.
- Set `fullPage: true` in `browser_screenshot` to review a stable shared page from top to bottom. Chrome keeps the current scroll position and masks off-screen regions before showing the preview. The result includes the document's CSS dimensions. Pointer actions require a viewport-based screenshot. Full-page capture requires a visible, unzoomed document without layout-affecting scrollbars, fixed or sticky content, running animations, or deferred layout. Documents can measure up to 4,096 CSS pixels wide and 12,000 tall, with a maximum area of 24 million CSS pixels. Previews scale to at most 2,200 pixels on the longest edge and may shrink further to fit the image byte limit.
- **Record clip** records masked tab frames at about two frames per second for up to two minutes. The tab shows a red **REC** badge. Choose **Show pointer and click times** or enter a caption before recording to draw them on the exported clip. Use **Stop recording** to preview and download WebM or GIF. Enable **Continue across pages on this site** to follow the tab through same-origin navigation. Tab release, a site change, or **Stop all** ends recording. The sidebar keeps the clip in memory until you discard it, replace it, or close the panel.
- **Attach files** lets the user stage up to four files totaling 6 MiB. Each attachment is scoped to the current tab and session. The site may start an upload when its file input changes.
- **PDF and file downloads** produce local Chrome downloads up to 8 MiB. A tool returns a save receipt. PDF uses Chrome's print layout. Review the resulting file in Chrome before sharing it.

### Workflows

- **Record workflow** captures manual clicks and field changes in the top-level page and actions Ainsep successfully dispatches. Save the recording to replay it from the same starting page. Replay verifies the current page and target and asks for approval at each action. Typed values and attachment contents are supplied again when running the workflow.
- **New page check** watches a saved address for a phrase and keeps the most recent result. Use **Check now** or schedule it hourly, daily, or weekly. Scheduled page checks run in background tabs while Chrome is available. A scheduled replay appears as ready for the user to start and approve. **Enable alerts** adds Chrome notifications.

## Build scope

The build covers HTTP(S) tabs, active shared embedded documents, and open shadow roots. Chrome provides native pointer gestures, debugger diagnostics, masked screenshots, recording, and PDF export. Firefox provides references, DOM input, tab controls, workflows, same-origin downloads, JavaScript, console and network tools, and the local companion. Covered or transformed frames may require repositioning. Signed-in production sites require separate verification.

Run `npm test` from the project root. The real-browser smoke command `npm run smoke` uses Playwright's bundled Chromium. Set `AINSEP_CHROME` to use a separate Chrome for Testing executable. The smoke test uses a disposable profile and a loopback fixture with its permission pre-granted.
