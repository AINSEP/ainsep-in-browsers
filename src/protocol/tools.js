import { sessionTools } from './session-tool-definitions.js';
import { pageTools } from './page-tool-definitions.js';
import { inputTools } from './input-tool-definitions.js';
import { browserTools } from './browser-tool-definitions.js';
import { validateToolArguments } from './tool-arguments.js';
import { toolChecks } from './tool-checks.js';

export { maxImageBytes } from './tool-schemas.js';

export const nativeHostName = 'com.ainsep.browser';
// Bump this when the native or socket message shape changes, so an outdated companion is told to update.
export const bridgeVersion = 26;
export const ainsepVersion = '0.7.0';
// Native, socket and MCP peers share this frame size. It is the largest message a browser accepts from a native host.
export const maxMessageBytes = 1024 * 1024;

// Keep this order in sync with the tool and UI parity list.
export const tools = [
  sessionTools.browser_request_tab,
  sessionTools.browser_open,
  sessionTools.browser_list_tabs,
  sessionTools.browser_chat_inbox,
  sessionTools.browser_chat_reply,
  pageTools.browser_snapshot,
  pageTools.browser_extract,
  inputTools.browser_click,
  inputTools.browser_dismiss,
  inputTools.browser_type,
  inputTools.browser_press,
  inputTools.browser_scroll,
  browserTools.browser_history,
  inputTools.browser_select,
  inputTools.browser_fill_form,
  inputTools.browser_form_fill,
  sessionTools.browser_list_attachments,
  inputTools.browser_upload,
  sessionTools.browser_artifact,
  browserTools.browser_screenshot,
  inputTools.browser_pointer,
  browserTools.browser_record,
  sessionTools.browser_shortcuts,
  sessionTools.browser_settings,
  sessionTools.list_connected_browsers,
  sessionTools.select_browser,
  sessionTools.switch_browser,
  sessionTools.browser_handoff,
  browserTools.browser_navigate,
  inputTools.browser_hover,
  inputTools.browser_drag,
  inputTools.browser_check,
  pageTools.browser_find,
  pageTools.browser_element,
  pageTools.browser_wait,
  pageTools.browser_verify,
  pageTools.browser_page_metrics,
  browserTools.browser_tab,
  browserTools.browser_dialog,
  browserTools.browser_diagnostics,
  browserTools.browser_pdf,
  browserTools.browser_download,
  browserTools.browser_fetch,
  sessionTools.browser_batch,
  sessionTools.browser_release_tab,
  pageTools.browser_evaluate,
  pageTools.browser_webmcp,
  pageTools.browser_console,
  pageTools.browser_network,
  pageTools.browser_page_text,
  browserTools.browser_resize,
  inputTools.browser_keyboard,
  inputTools.browser_mouse,
  pageTools.browser_read_page,
  sessionTools.browser_clipboard,
  browserTools.browser_emulate,
  browserTools.browser_storage,
  browserTools.browser_webauthn,
];

const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));

export function validateDefinition(tool, input = {}, validateStep = validateCall) {
  if (!tool) throw new Error('Unknown Ainsep tool.');
  validateToolArguments(input, tool.inputSchema);
  if (Object.hasOwn(toolChecks, tool.name)) toolChecks[tool.name](input);
  if (tool.name === 'browser_batch') {
    for (const step of input.steps) validateStep(step.name, step.arguments);
  }
  return input;
}

export function validateCall(name, input = {}) {
  return validateDefinition(toolsByName.get(name), input);
}
