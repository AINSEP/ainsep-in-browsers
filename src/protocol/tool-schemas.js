import { browserTargetNames } from './targets.js';
import { maxHoldMs } from './limits.js';

export const tabId = { type: 'integer', minimum: 1 };
export const frameId = { type: 'integer', minimum: 0 };
// References join the read ID and its numbered element slot.
export const ref = { type: 'string', pattern: '^[a-f0-9-]{36}:[1-9][0-9]{0,2}$', maxLength: 40 };
export const selector = { type: 'string', minLength: 1 };
export const body = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
export const annotations = (readOnlyHint) => ({
  readOnlyHint,
  destructiveHint: !readOnlyHint,
  idempotentHint: readOnlyHint,
  openWorldHint: true,
});

export const url = { type: 'string', minLength: 1 };
export const query = { type: 'string', minLength: 1 };
// Keep a positive interval long enough for the browser to perform its first wait probe.
export const waitTime = { type: 'integer', minimum: 50 };
export const holdMs = { type: 'integer', minimum: 1, maximum: maxHoldMs };
export const choice = (...values) => ({ type: 'string', enum: values });
export const browserSelection = body({ browser: choice(...browserTargetNames), profile: { type: 'string' } }, [
  'browser',
]);
const regionOrigin = { type: 'integer', minimum: 0 };
export const regionSize = { type: 'integer', minimum: 1 };
const recordColumn = body(
  {
    // Column names become record keys, so they follow the same pattern as field names.
    name: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]*$' },
    selector: query,
    type: choice('text', 'number', 'boolean', 'date', 'link'),
    optional: { type: 'boolean' },
  },
  ['name'],
);
export const extractionField = body(
  {
    // Field names become result keys. Require a letter followed by letters, digits or underscores.
    name: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]*$' },
    kind: choice('title', 'text', 'headings', 'links', 'table', 'records'),
    match: { type: 'string', minLength: 1 },
    item: query,
    within: query,
    columns: { type: 'array', minItems: 1, items: recordColumn },
    start: { type: 'integer', minimum: 0 },
  },
  ['name', 'kind'],
);
export const viewportPoint = body({ x: regionOrigin, y: regionOrigin }, ['x', 'y']);
// IDs use the same fixed length and character set as the generated UUIDs.
export const id = { type: 'string', pattern: '^[a-f0-9-]{36}$', maxLength: 36 };
// Each name is a displayed label or a value. An empty list clears a multiple-choice list.
export const optionNames = { type: 'array', items: { type: 'string', minLength: 1 } };
export const formField = body(
  {
    ref,
    kind: choice('text', 'select', 'check'),
    text: { type: 'string' },
    label: { type: 'string', minLength: 1 },
    labels: optionNames,
    checked: { type: 'boolean' },
  },
  ['ref', 'kind'],
);
export const fillField = body(
  {
    ref,
    label: query,
    value: { type: ['string', 'number', 'boolean', 'array'], items: { type: 'string', minLength: 1 } },
  },
  ['value'],
);
export const keys = [
  'Enter',
  'Space',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
];
// Make each text page useful because every read gathers and normalizes the full visible text again.
export const pageTextChars = { type: 'integer', minimum: 1000 };
export const pageTextOffset = { type: 'integer', minimum: 0 };
export const screenshotRegion = body({ x: regionOrigin, y: regionOrigin, width: regionSize, height: regionSize }, [
  'x',
  'y',
  'width',
  'height',
]);
export const script = { type: 'string', minLength: 1 };
export const logFilter = { type: 'string', minLength: 1 };
export const logLimit = { type: 'integer', minimum: 1 };
// How many of the newest matching log entries a read skips, to continue a truncated one.
export const logOffset = { type: 'integer', minimum: 0 };
// A regular expression for page observation text. The page applies it case-insensitively.
// The length allows a long list of alternatives. It only stops an argument from filling a whole message.
export const searchPattern = { type: 'string', minLength: 1, maxLength: 20_000 };
// A page read cursor joins the read id and the position of the next node.
export const treeCursor = { type: 'string', pattern: '^[a-f0-9-]{36}:[1-9][0-9]{0,8}$', maxLength: 46 };
const recipeStep = body(
  {
    action: choice('navigate', 'click', 'type', 'select', 'upload'),
    path: { type: 'string' },
    role: { type: 'string' },
    label: { type: 'string' },
    option: { type: 'string' },
  },
  ['action', 'path'],
);
// The shared scheduler supports unscheduled, hourly, daily and weekly checks.
export const workflowPeriods = [0, 60, 1440, 10080];
export const shortcutRecipe = body({ url, steps: { type: 'array', minItems: 1, items: recipeStep } }, ['url', 'steps']);
// Every tool the browser runs. Browser selection belongs to the MCP process, and a batch inside a batch adds nothing.
export const batchNames = [
  'browser_request_tab',
  'browser_open',
  'browser_list_tabs',
  'browser_chat_inbox',
  'browser_chat_reply',
  'browser_snapshot',
  'browser_extract',
  'browser_click',
  'browser_dismiss',
  'browser_type',
  'browser_press',
  'browser_scroll',
  'browser_history',
  'browser_select',
  'browser_fill_form',
  'browser_form_fill',
  'browser_list_attachments',
  'browser_upload',
  'browser_artifact',
  'browser_screenshot',
  'browser_pointer',
  'browser_record',
  'browser_shortcuts',
  'browser_settings',
  'browser_handoff',
  'browser_navigate',
  'browser_hover',
  'browser_drag',
  'browser_check',
  'browser_find',
  'browser_element',
  'browser_wait',
  'browser_verify',
  'browser_page_metrics',
  'browser_tab',
  'browser_dialog',
  'browser_diagnostics',
  'browser_pdf',
  'browser_download',
  'browser_fetch',
  'browser_release_tab',
  'browser_evaluate',
  'browser_webmcp',
  'browser_console',
  'browser_network',
  'browser_page_text',
  'browser_resize',
  'browser_keyboard',
  'browser_mouse',
  'browser_read_page',
  'browser_clipboard',
  'browser_emulate',
  'browser_storage',
  'browser_webauthn',
];

// Leave room for screenshot metadata and the MCP envelope in the shared message budget.
export const maxImageBytes = 720_000;
