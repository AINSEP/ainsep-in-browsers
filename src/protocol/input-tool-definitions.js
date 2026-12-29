import {
  tabId,
  frameId,
  ref,
  selector,
  body,
  annotations,
  holdMs,
  choice,
  viewportPoint,
  id,
  optionNames,
  formField,
  fillField,
  keys,
} from './tool-schemas.js';

const modifiers = { type: 'array', uniqueItems: true, items: choice('shift', 'ctrl', 'meta', 'alt') };
const clickGesture = choice('click', 'double', 'right', 'middle');

export const inputTools = {
  browser_click: {
    name: 'browser_click',
    description:
      'Click one element by current ref or CSS selector. Set gesture to click, double, right or middle, or supply modifiers for a pointer click. Set holdMs to press the control and keep the button down for that many milliseconds, for a control that asks for a long press. Use the downloadWatchId with browser_wait download_started for files that begin later. A download that starts promptly after the click is reported with its completed path and size, or with one or more download IDs for browser_wait when the outcome is uncertain. The receipt lists what changed on the page, with refs for new or changed controls, and says None when nothing did. Pay and buy actions, and card form submissions, require sidebar approval. Delete and grant-access actions also require it unless your MCP client provides its own approvals.',
    inputSchema: body({ tabId, ref, selector, gesture: clickGesture, modifiers, holdMs }, ['tabId']),
    annotations: annotations(false),
  },
  browser_dismiss: {
    name: 'browser_dismiss',
    description:
      'Find and dismiss a visible cookie banner or page overlay. Defaults to declining optional cookies or closing an overlay. Pass kind or choice to select the action, and frameId or ref to target a specific banner or control. Reports the clicks and whether the requested dismissal was verified.',
    inputSchema: body(
      {
        tabId,
        kind: choice('auto', 'cookies', 'overlay'),
        choice: choice('decline', 'accept', 'close'),
        frameId,
        ref,
      },
      ['tabId'],
    ),
    annotations: annotations(false),
  },
  browser_type: {
    name: 'browser_type',
    description:
      'Replace the contents of one text field or rich-text editor by current ref or CSS selector. Set append to add to the end instead. In a rich-text editor, set format to html to insert formatted text. Sensitive fields require manual entry. Set enter to true to press Enter once on the same field after verifying the text. The receipt reports the two outcomes separately. The receipt lists what changed on the page, such as suggestions or a validation error, with refs for new or changed controls.',
    inputSchema: body(
      {
        tabId,
        ref,
        selector,
        text: { type: 'string' },
        append: { type: 'boolean' },
        enter: { type: 'boolean' },
        format: { ...choice('text', 'html'), description: 'How to read text. html works in rich-text editors only.' },
      },
      ['tabId', 'text'],
    ),
    annotations: annotations(false),
  },
  browser_press: {
    name: 'browser_press',
    description:
      'Press a key on a referenced control. On Chrome, set native to true for trusted input on a control in the page or a frame. Tab, Backspace, Delete and Shift are available with native input. Take a fresh snapshot afterward. Pay and buy actions, and card form submissions, require sidebar approval. Delete and grant-access actions also require it unless your MCP client provides its own approvals.',

    inputSchema: body(
      {
        tabId,
        ref,
        key: choice(...keys, 'Tab', 'Backspace', 'Delete'),
        native: { type: 'boolean' },
        shift: { type: 'boolean' },
      },
      ['tabId', 'ref', 'key'],
    ),
    annotations: annotations(false),
  },
  browser_scroll: {
    name: 'browser_scroll',
    description:
      'Scroll the viewport or the scrollable area surrounding an element from the latest snapshot. Leave out direction to bring the referenced element into view. The remaining field gives the pixels left in that direction.',
    inputSchema: body(
      {
        tabId,
        ref,
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        pixels: { type: 'integer', minimum: 1 },
      },
      ['tabId'],
    ),
    annotations: annotations(false),
  },
  browser_select: {
    name: 'browser_select',
    description:
      'Select a dropdown option by its displayed label. This also works for scripted dropdowns and search fields with suggestions: the tool opens the control, searches or scrolls its list, and chooses the option. If nothing matches, the receipt lists options that were found. Pass date to choose a day in a date field or scripted calendar. For a native multiple-choice list, pass labels with the complete set of option labels or values. Other options are deselected, and an empty list clears the selection. Snapshot the page first.',
    inputSchema: body(
      {
        tabId,
        ref,
        label: { type: 'string', minLength: 1 },
        labels: optionNames,
        date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'The day to choose, as YYYY-MM-DD.' },
      },
      ['tabId', 'ref'],
    ),
    annotations: annotations(false),
  },
  browser_fill_form: {
    name: 'browser_fill_form',
    description:
      'Preflight and update different form controls using the latest snapshot. A select field takes label, or labels for a multiple-choice list. Stops on failure and returns which fields ran. Pay and buy actions, and card form submissions, require sidebar approval. Delete and grant-access actions also require it unless your MCP client provides its own approvals.',
    inputSchema: body({ tabId, fields: { type: 'array', items: formField, minItems: 1 } }, ['tabId', 'fields']),
    annotations: annotations(false),
  },
  browser_form_fill: {
    name: 'browser_form_fill',
    description:
      'Fill fields in order by ref or exact label. Supports text, textarea, select, radio, checkbox, contenteditable, date and range. Use booleans for checkboxes and radio refs, or the option label or value for a named radio group. For a multiple-choice list, use an array with the complete set of option labels or values. Returns an outcome for every field.',
    inputSchema: body({ tabId, fields: { type: 'array', items: fillField, minItems: 1 } }, ['tabId', 'fields']),
    annotations: annotations(false),
  },
  browser_upload: {
    name: 'browser_upload',
    description:
      "Set files on a file input from the latest snapshot. Set chooser to true to click a visible control and use the file chooser it opens for a hidden or dynamic input. Set drop to true to drop the files on a drag-and-drop area with synthetic drag events, which pages checking isTrusted may ignore; the receipt's accepted field says whether the page took the drop. Give exactly one source: fileIds from browser_list_attachments or browser_artifact, absolute paths of files on the computer running the companion, or screenshot to attach an image of the tab's current viewport. The website controls when the upload starts.",
    inputSchema: body(
      {
        tabId,
        ref,
        chooser: {
          type: 'boolean',
          description: 'Click the referenced visible control and set the files on the input its file chooser opens.',
        },
        drop: {
          type: 'boolean',
          description:
            'Drop the files on the referenced element, or on the overlay it shows during a drag, instead of setting a file input.',
        },
        fileIds: { type: 'array', items: id, minItems: 1, uniqueItems: true },
        paths: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          minItems: 1,
          description: 'Absolute paths of local files that the companion reads and sends to the browser.',
        },
        screenshot: {
          type: 'boolean',
          description: 'Attach an image of the current viewport of this tab. Needs a browser with tab capture.',
        },
      },
      ['tabId', 'ref'],
    ),
    annotations: annotations(false),
  },
  browser_pointer: {
    name: 'browser_pointer',
    description:
      'Click, double-click, right-click, middle-click, hover or drag using the latest masked screenshot. Modifiers are shift, ctrl, meta and alt. Use viewport CSS coordinates inside its returned region. A screenshot serves further gestures until the document, viewport or scroll position changes. Pay and buy actions, and card form submissions, require sidebar approval. Delete and grant-access actions also require it unless your MCP client provides its own approvals.',
    inputSchema: body(
      {
        tabId,
        screenshotId: id,
        gesture: choice(...clickGesture.enum, 'hover', 'drag'),
        modifiers,
        point: viewportPoint,
        end: viewportPoint,
      },
      ['tabId', 'screenshotId', 'gesture', 'point'],
    ),
    annotations: annotations(false),
  },
  browser_hover: {
    name: 'browser_hover',
    description: 'Move the Chrome pointer over one element by current ref or CSS selector.',
    inputSchema: body({ tabId, ref, selector }, ['tabId']),
    annotations: annotations(false),
  },
  browser_drag: {
    name: 'browser_drag',
    description: 'Drag a referenced element onto another referenced element in the same shared tab.',
    inputSchema: body({ tabId, ref, targetRef: ref }, ['tabId', 'ref', 'targetRef']),
    annotations: annotations(false),
  },
  browser_check: {
    name: 'browser_check',
    description: 'Set the checked state of a checkbox identified by its latest snapshot reference.',
    inputSchema: body({ tabId, ref, checked: { type: 'boolean' } }, ['tabId', 'ref', 'checked']),
    annotations: annotations(false),
  },
  browser_keyboard: {
    name: 'browser_keyboard',
    description:
      'Send Chrome keyboard input to the focused element in the shared tab. Use keys for space-separated presses with optional ctrl, alt, shift or meta modifiers joined by +, such as "ctrl+a Backspace" or "Tab Tab Enter", optionally repeated. Use text to type characters without pressing Enter; pacing sends it as individual key events with that many milliseconds between characters. Pay and buy actions, and card form submissions, require sidebar approval. Delete and grant-access actions also require it unless your MCP client provides its own approvals.',
    inputSchema: body(
      {
        tabId,
        keys: { type: 'string', minLength: 1 },
        text: { type: 'string', minLength: 1 },
        repeat: { type: 'integer', minimum: 1 },
        pacing: { type: 'integer', minimum: 0 },
      },
      ['tabId'],
    ),
    annotations: annotations(false),
  },
  browser_mouse: {
    name: 'browser_mouse',
    description:
      'Send trusted input at viewport CSS coordinates. Use click, double, right, middle, hover, drag or scroll. Use press, move and release to keep a button held across calls. Release defaults to the last point. Modifiers are shift, ctrl, meta and alt. A drag needs end. A scroll needs direction and optional pixels. Set holdMs with a click to keep the button down for that many milliseconds. Pay and buy actions, and card form submissions, require sidebar approval. Delete and grant-access actions also require it unless your MCP client provides its own approvals.',
    inputSchema: body(
      {
        tabId,
        action: choice(...clickGesture.enum, 'hover', 'drag', 'scroll', 'press', 'move', 'release'),
        point: viewportPoint,
        button: choice('left', 'middle', 'right'),
        modifiers,
        // One scroll can move several viewports, like a long wheel gesture.
        end: viewportPoint,
        direction: choice('up', 'down', 'left', 'right'),
        pixels: { type: 'integer', minimum: 1 },
        holdMs,
      },
      ['tabId', 'action'],
    ),
    annotations: annotations(false),
  },
};
