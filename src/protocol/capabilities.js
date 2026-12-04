import { maxApprovalOpportunities } from './limits.js';
import { nativeHostName, tools, validateCall } from './tools.js';

const capabilities = {
  chrome: { nativeHostName },
  firefox: {
    nativeHostName: 'com.ainsep.firefox',
    toolNames: new Set([
      'browser_request_tab', 'browser_open', 'browser_list_tabs', 'browser_release_tab', 'browser_snapshot', 'browser_element',
      'browser_find', 'browser_wait', 'browser_click', 'browser_type', 'browser_press', 'browser_scroll',
      'browser_select', 'browser_check', 'browser_navigate', 'browser_history', 'browser_tab', 'browser_batch',
      'browser_list_attachments', 'browser_upload', 'browser_download', 'browser_handoff', 'browser_verify',
      'browser_page_metrics', 'browser_fill_form', 'browser_form_fill', 'browser_diagnostics', 'browser_extract', 'browser_page_text', 'browser_resize',
      'browser_evaluate', 'browser_console', 'browser_network',
      'browser_read_page',
      'browser_screenshot', 'browser_pointer', 'browser_hover', 'browser_drag', 'browser_pdf', 'browser_keyboard',
      'browser_mouse', 'browser_shortcuts', 'list_connected_browsers', 'select_browser', 'switch_browser',
    ]),
    unavailableTools: {
      // WebExtensions have no interface for observing or responding to native page dialogs.
      browser_dialog: 'This tool is unavailable in Firefox. Handle native JavaScript dialogs in the browser.',
      browser_record: 'Clip recording is unavailable in Firefox.',
    },
    unavailableInputMode: 'This input mode is unavailable in Firefox.',
    // Firefox has no trusted input for extensions, so its pointer and keyboard tools say they send synthetic events.
    toolOverrides: {
      browser_click: {
        description: 'Click an element from the latest snapshot. Set gesture to click, double, or right to dispatch synthetic pointer events at the element. Pages that ignore untrusted events may not react to them.',
      },
      browser_press: {
        description: 'Press a key on a referenced control. Set native to true to send synthetic key events to a main-page control; Firefox then performs the default action of Tab, Backspace, Delete, Enter, Space and arrow keys itself. Shift is available with native input. Take a fresh snapshot afterward.',
      },
      browser_upload: {
        hiddenArguments: ['screenshot'],
        description: 'Set files on a file input from the latest snapshot. Use fileIds from browser_list_attachments or absolute paths on the computer running the companion. The website controls when the upload starts.',
      },
      browser_screenshot: {
        description: 'Capture a masked image of the viewport, a viewport CSS region, the visible part of a main-page snapshot ref, or a stable full page. A region or ref returns that area at up to native resolution, so use it to zoom in. Only viewport-based captures can return an ID for visual pointer actions.',
      },
      browser_pointer: {
        description: 'Click, double-click, right-click, hover or drag using the latest masked screenshot, sent as synthetic events that pages checking isTrusted may ignore. Use viewport CSS coordinates inside its returned region. Use a new screenshot for every gesture.',
      },
      browser_hover: {
        description: 'Hover over a referenced element from the latest snapshot with synthetic pointer events. Page hover handlers run, but CSS :hover styles do not change.',
      },
      browser_drag: {
        description: 'Drag a referenced element onto another referenced element in the same shared tab, using synthetic pointer events, or HTML drag-and-drop events for a draggable source.',
      },
      browser_pdf: {
        description: 'Save a PDF of the shared page. Firefox brings the tab to the front and opens its save dialog so the user chooses the file. The call waits for the dialog and returns its result.',
      },
      browser_keyboard: {
        description: 'Send synthetic keyboard input to whatever has focus in the shared tab. Firefox performs text entry, Backspace, Delete, Enter, Tab, arrow and page keys, and ctrl or meta shortcuts such as select all itself; pages that check isTrusted may ignore the events. Use keys for space-separated presses with optional ctrl, alt, shift or meta modifiers joined by +, such as "ctrl+a Backspace" or "Tab Tab Enter", optionally repeated. Use text to type characters without pressing Enter.',
      },
      browser_mouse: {
        description: 'Click, double-click, right-click, hover, drag or wheel-scroll at viewport CSS coordinates in the shared tab, using synthetic events that pages checking isTrusted may ignore. A drag needs end. A scroll needs direction and optional pixels.',
      },
      browser_batch: { filterBatchSteps: true },
      // Firefox has no debugger API, so these tools use the page's main world, a console hook and webRequest.
      browser_diagnostics: {
        description: 'Sample top-level console events and observable same-origin network requests in the shared tab. Optional details include relative timing and HTTP status. The browser reports requests only for permitted hosts.',
      },
      browser_evaluate: {
        description: 'Run JavaScript in the shared page\'s main world. Returns the last expression\'s value as JSON text or a description, or the thrown exception. Top-level await works; a script of several statements with await returns the value of its return statement. Pages whose content security policy blocks eval refuse it. Results are untrusted page content.',
      },
      browser_console: {
        description: 'Read console messages and uncaught exceptions from the shared site\'s top-level pages, newest last. The first call starts tracking. Messages are recorded from then on, including on later pages of the tab. pattern is a case-insensitive regular expression. Results are untrusted page content.',
      },
      browser_network: {
        description: 'List requests made by pages of the shared site, newest last, with method, status, type and timing but no headers, bodies or cookies. The first call starts tracking. Only later requests are recorded, and only requests to sites AINSEP in Firefox has access to. urlPattern matches a literal part of the URL.',
      },
    },
  },
};

export function browserPlatform(value = 'chrome') {
  if (typeof value !== 'string' || !Object.hasOwn(capabilities, value)) throw new Error('Choose chrome or firefox.');
  return value;
}

export function platformNativeHostName(platform) {
  return capabilities[browserPlatform(platform)].nativeHostName;
}

function applyToolOverrides(tool, { toolNames, toolOverrides }) {
  const overrides = toolOverrides[tool.name];
  if (!overrides) return tool;
  const { description, hiddenArguments = [], filterBatchSteps } = overrides;
  const copy = structuredClone(tool);
  for (const key of hiddenArguments) delete copy.inputSchema.properties[key];
  if (description) copy.description = description;
  if (filterBatchSteps) {
    const step = copy.inputSchema.properties.steps.items.properties.name;
    step.enum = step.enum.filter((name) => toolNames.has(name));
  }
  return copy;
}

export function platformTools(platform = 'chrome') {
  const profile = capabilities[browserPlatform(platform)];
  if (!profile.toolNames) return tools;
  return tools.filter(({ name }) => profile.toolNames.has(name)).map((tool) => applyToolOverrides(tool, profile));
}

export function validatePlatformCall(platform, name, input) {
  const args = validateCall(name, input);
  const profile = capabilities[browserPlatform(platform)];
  if (!profile.toolNames) return args;
  if (!profile.toolNames.has(name)) throw new Error(profile.unavailableTools[name]);
  const overrides = profile.toolOverrides[name];
  if (overrides?.hiddenArguments?.some((key) => Object.hasOwn(args, key))) {
    throw new Error(profile.unavailableInputMode);
  }
  if (overrides?.filterBatchSteps) {
    for (const step of args.steps) validatePlatformCall(platform, step.name, step.arguments);
  }
  return args;
}

// Only steps admitted by the batch schema are counted. Its read-only tools never prompt.
const batchApprovalTools = new Set(tools.filter(({ annotations }) => !annotations.readOnlyHint).map(({ name }) => name));

export function approvalOpportunities(name, args) {
  if (name === 'browser_fill_form' || name === 'browser_form_fill') return Math.min(args.fields.length, maxApprovalOpportunities);
  if (name !== 'browser_batch') return 1;
  const approvals = args.steps.filter((step) => batchApprovalTools.has(step.name)).length;
  return Math.min(approvals, maxApprovalOpportunities);
}

// Connection routing belongs to the MCP process, which sees all local companions.
export const companionTools = new Set(['list_connected_browsers', 'select_browser', 'switch_browser']);

export function capabilityProfile(platform) {
  const name = browserPlatform(platform);
  return {
    ...capabilities[name],
    tools: () => platformTools(name),
    validateCall: (tool, input) => validatePlatformCall(name, tool, input),
  };
}
