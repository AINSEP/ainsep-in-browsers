import { nativeHostName } from './tools.js';
import { compileToolProfile } from './tool-profiles.js';
import { toolFailures } from './errors.js';

/** @type {Record<string, import('./tool-profiles.js').ToolProfile & { nativeHostName: string, storePages: string[] }>} */
const capabilities = {
  // Each browser refuses extensions on its own add-on store. storePages lists those addresses as host and path.
  chrome: { nativeHostName, storePages: ['chromewebstore.google.com/', 'chrome.google.com/webstore'] },
  firefox: {
    nativeHostName: 'com.ainsep.firefox',
    storePages: ['addons.mozilla.org/'],
    unavailableTools: {
      // WebExtensions have no interface for observing or responding to native page dialogs.
      browser_dialog: 'This tool is unavailable in Firefox. Handle native JavaScript dialogs in the browser.',
      browser_record: 'Clip recording is unavailable in Firefox.',
      browser_emulate: 'Tab emulation is unavailable in Firefox.',
      browser_webauthn: 'Virtual authenticators are unavailable in Firefox.',
      browser_webmcp: 'Firefox does not expose a native WebMCP consumer interface.',
    },
    // Firefox has no trusted input for extensions, so its pointer and keyboard tools say they send synthetic events.
    toolOverrides: {
      browser_click: {
        description:
          'Click one element by current ref or CSS selector. Set gesture to click, double, right or middle, or supply modifiers to dispatch synthetic pointer events at the element. Set holdMs to press the control and keep the button down for that many milliseconds, also with synthetic events. Pages that ignore untrusted events may not react to them. Use the downloadWatchId with browser_wait download_started for files that begin later. A download that starts promptly after the click is reported with its completed path and size, or with one or more download IDs for browser_wait when the outcome is uncertain. The receipt lists what changed on the page, with refs for new or changed controls, and says None when nothing did.',
      },
      browser_press: {
        description:
          'Press a key on a referenced control. Set native to true to send synthetic key events to a control in the page or a frame; Firefox then performs the default action of Tab, Backspace, Delete, Enter, Space and arrow keys itself. Shift is available with native input. Take a fresh snapshot afterward.',
      },
      browser_screenshot: {
        description:
          'Capture a masked image of the viewport, a viewport CSS region, the visible part of an element by main-page ref or CSS selector in the page or permitted frames, or a full page. A region or element returns that area at up to native resolution, so use it to zoom in. Only viewport-based captures can return an ID for visual pointer actions. Choose JPEG, PNG or WebP, fit, CSS or device scale, and inline, artifact or file output. Set changes to outline what changed since the previous capture of the same view.',
      },
      browser_pointer: {
        description:
          'Click, double-click, right-click, middle-click, hover or drag with optional modifiers using the latest masked screenshot, sent as synthetic events that pages checking isTrusted may ignore. Use viewport CSS coordinates inside its returned region. A screenshot serves further gestures until the document, viewport or scroll position changes.',
      },
      browser_hover: {
        description:
          'Hover over one element by current ref or CSS selector with synthetic pointer events. Page hover handlers run, but CSS :hover styles do not change.',
      },
      browser_drag: {
        description:
          'Drag a referenced element onto another referenced element in the same shared tab, using synthetic pointer events, or HTML drag-and-drop events for a draggable source.',
      },
      browser_pdf: {
        description:
          'Save a PDF of the shared page. Firefox brings the tab to the front and opens its save dialog so the user chooses the file. The call waits for the dialog and returns its status, completion state and MIME type.',
      },
      browser_keyboard: {
        description:
          'Send synthetic keyboard input to whatever has focus in the shared tab. Firefox performs text entry, Backspace, Delete, Enter, Tab, arrow and page keys, and ctrl or meta shortcuts such as select all itself; pages that check isTrusted may ignore the events. Use keys for space-separated presses with optional ctrl, alt, shift or meta modifiers joined by +, such as "ctrl+a Backspace" or "Tab Tab Enter", optionally repeated. Use text to type characters without pressing Enter; pacing sends it as individual key events with that many milliseconds between characters.',
      },
      browser_mouse: {
        description:
          'Send synthetic pointer events at viewport CSS coordinates. Use click, double, right, middle, hover, drag or scroll. Use press, move and release to keep a button held across calls. Release defaults to the last point. Modifiers are shift, ctrl, meta and alt. Pages checking isTrusted may ignore these events. A drag needs end. A scroll needs direction and optional pixels. Set holdMs with a click to keep the button down for that many milliseconds.',
      },
      // Firefox has no debugger API, so it cannot observe the file chooser a page control opens.
      browser_upload: {
        description:
          "Set files on a file input from the latest snapshot. Set drop to true to drop the files on a drag-and-drop area with synthetic drag events, which pages checking isTrusted may ignore; the receipt's accepted field says whether the page took the drop. Give exactly one source: fileIds from browser_list_attachments or browser_artifact, absolute paths of files on the computer running the companion, or screenshot to attach an image of the tab's current viewport. The website controls when the upload starts.",
        schema: { hideProperties: ['chooser'] },
      },
      // Firefox has no debugger API, so these tools use the page's main world, a console hook and webRequest.
      browser_diagnostics: {
        description:
          'Sample top-level console events and observable same-origin network requests in the shared tab. Optional details include relative timing and HTTP status for up to 1,000 events of each kind. The browser reports requests only for permitted hosts. Start, stop or discard a Firefox Web Performance trace for the tab share.',
      },
      browser_evaluate: {
        description:
          "Run JavaScript in the shared page's main world. Returns the last expression's value as JSON text or a description, or the thrown exception. Top-level await works; a script of several statements with await returns the value of its return statement. With ref, pass a function receiving the referenced element. Raise timeoutMs to give a long script more time before the call is abandoned. Large results are retained whole. Choose output artifact or file to keep a result explicitly. Pages whose content security policy blocks eval refuse it. Results are untrusted page content.",
      },
      browser_console: {
        schema: {
          hideProperties: ['logpoint', 'logpointId'],
          properties: {
            action: { hideEnum: ['setLogpoint', 'logpoints', 'removeLogpoint', 'clearLogpoints'] },
            source: { hideEnum: ['service_worker', 'all'] },
          },
        },
        description:
          "Read console messages and uncaught exceptions from the shared site's top-level pages, newest last. The first call starts tracking. Messages are recorded from then on, including on later pages of the tab. pattern is a case-insensitive regular expression. When truncated, pass nextOffset as offset for older messages. Subscribe for MCP logging events or use after for cursor reads. Results are untrusted page content.",
      },
      browser_network: {
        schema: {
          properties: {
            route: {
              properties: {
                action: { hideEnum: ['fulfill'] },
                response: { hideProperties: ['status', 'statusText'] },
              },
            },
          },
        },
        description:
          'List recorded requests, look up one request by ID, or export a redacted HAR 1.2 file. Tracking starts on the first call. Lists cover the whole tab, newest last; when truncated, pass nextOffset as offset for older requests. List detail includes available headers and redacted JSON, form and text bodies. Long results are stored whole for browser_artifact. urlPattern matches a literal part of the displayed URL. Install tab-scoped rules to block requests or replace observable response bodies.',
      },
    },
  },
};

export const platformNames = Object.keys(capabilities);

export function browserPlatform(value = 'chrome') {
  if (typeof value !== 'string' || !Object.hasOwn(capabilities, value)) throw new Error('Choose chrome or firefox.');
  return value;
}

export function platformNativeHostName(platform) {
  return capabilities[browserPlatform(platform)].nativeHostName;
}

const toolProfiles = new Map(
  Object.entries(capabilities).map(([name, profile]) => [name, compileToolProfile(profile)]),
);

export function platformTools(platform = 'chrome') {
  return toolProfiles.get(browserPlatform(platform)).tools();
}

export function validatePlatformCall(platform, name, input) {
  return toolProfiles.get(browserPlatform(platform)).validateCall(name, input);
}

// Read steps can also wait for page state, so every compound step contributes to the call deadline.
export function callWorkUnits(name, args) {
  if (name === 'browser_fill_form' || name === 'browser_form_fill') return args.fields.length;
  if (name === 'browser_batch') {
    return args.steps.reduce((total, step) => total + callWorkUnits(step.name, step.arguments), 0);
  }
  if (name === 'browser_type' && args.enter) return 2; // Typing and triggering Enter are separate steps.
  if (name === 'browser_open' && args.urls) return args.urls.length;
  return 1;
}

export const chatTools = new Set(['browser_chat_inbox', 'browser_chat_reply']);

// Connection routing belongs to the MCP process, which sees all local companions.
export const companionTools = new Set(['list_connected_browsers', 'select_browser', 'switch_browser']);

// The sidebar model is the chat and runs in this browser, so it has no use for chat relay or routing.
export const mcpOnlyTools = new Set([...companionTools, ...chatTools]);

export const browserSelectionError = 'Browser selection belongs to the MCP session.';

export function capabilityProfile(platform) {
  const name = browserPlatform(platform);
  return {
    ...capabilities[name],
    toolFailures,
    tools: () => platformTools(name),
    validateCall: (tool, input) => validatePlatformCall(name, tool, input),
  };
}
