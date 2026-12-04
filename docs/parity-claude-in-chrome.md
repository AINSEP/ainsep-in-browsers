# Parity with Claude in Chrome

This matrix maps each Claude in Chrome capability to the AINSEP tool that covers it. The [full inventory](parity.md#claude-in-chrome) records the reviewed version and the wider comparison. **Have** means an existing AINSEP tool covers the capability. **Closed** names the pull request that added the missing behavior. **Chrome-only** means the Firefox build reports the tool as unavailable. **Owner decision** marks a deliberate limit that stays until the owner chooses otherwise.

Approval-free use comes from autonomous mode, which is a separate change. Every tool below calls the shared approval step, so autonomous mode covers it without per-tool settings.

| Capability | AINSEP tool | Status |
| --- | --- | --- |
| Read the page structure with element references | `browser_snapshot`, `browser_element` | Have |
| Find elements and text | `browser_find` | Have. Matching is literal. The calling model supplies the natural-language interpretation. |
| Main readable text of the page | `browser_page_text` | Closed by PR #TBD-VIEW. `browser_extract` stays the structured, bounded reader. |
| Fill form controls | `browser_type`, `browser_select`, `browser_check`, `browser_fill_form` | Have |
| Click, hover and drag an element | `browser_click`, `browser_hover`, `browser_drag` | Have |
| Click, double-click, right-click, hover, drag and scroll at viewport coordinates | `browser_mouse` | Closed by PR #TBD-INPUT. Chrome-only. `browser_pointer` keeps its screenshot-checked mode. |
| Screenshot | `browser_screenshot` | Have |
| Zoom into a region at higher detail | `browser_screenshot` with `region` | Closed by PR #TBD-VIEW. A region is now cropped from the full-resolution capture before scaling. |
| Press keys and key combinations without an element | `browser_keyboard` with `keys` and `repeat` | Closed by PR #TBD-INPUT. Chrome-only. |
| Type into the focused element | `browser_keyboard` with `text` | Closed by PR #TBD-INPUT. Chrome-only. |
| Scroll the page or an element | `browser_scroll` | Have |
| Wait for text or an element | `browser_wait` | Have |
| Navigate, go back, go forward, reload | `browser_navigate`, `browser_history` | Have. Crossing origins without a new grant comes with autonomous mode. |
| List, open, focus and close tabs | `browser_list_tabs`, `browser_tab` | Have. Opening an unshared site in a new tab comes with autonomous mode. |
| Resize the browser window | `browser_resize` | Closed by PR #TBD-VIEW. |
| Run JavaScript in the page and return the result | `browser_evaluate` | Closed by PR #TBD-DEV. Chrome-only. |
| Read console messages, filtered by pattern or errors | `browser_console` | Closed by PR #TBD-DEV. Chrome-only. |
| Read network requests, filtered by URL | `browser_network` | Closed by PR #TBD-DEV. Chrome-only. |
| JavaScript dialogs | `browser_dialog` | Have, Chrome-only. |
| Run several actions in one call | `browser_batch` | Have |
| Upload a file to a page | `browser_upload` | Owner decision. Only files the user selects in the sidebar can be uploaded. The agent cannot pick a path on disk. |
| Record a GIF of the session | Sidebar recording | Owner decision. The user starts and stops recordings. No MCP tool starts one. |
| Saved shortcuts and scheduled prompts | Sidebar workflows | Owner decision. Recorded workflows and scheduled read-only checks exist. Agents cannot list or run them. |
| Choose among connected browsers | Companion profile aliases | Have. Each profile alias is a separate local MCP endpoint. |

## Firefox

Firefox has no debugger API for extensions. `browser_evaluate`, `browser_console`, `browser_network`, `browser_keyboard` and `browser_mouse` are listed as unavailable in the Firefox catalogue. `browser_page_text` and `browser_resize` work in both browsers.
