import { emulationSettings } from './browser-tool-definitions.js';
import { checkActionFields } from './action-fields.js';
import { parseKeyboardKeys } from './keyboard.js';
import { BrowserToolError, toolFailures } from './errors.js';
import { validateProfileAlias } from './targets.js';
import { minNativeDragDistance } from './limits.js';
import { keys } from './tool-schemas.js';

function checkGeneratedOutput({ output, saveAs }) {
  if (saveAs && output !== 'file') throw new Error('Use saveAs only with file output.');
}

const checkSelection = ({ profile }) => validateProfileAlias(profile);

function validateTabWait({ until, query, ref, frameId, url, value }) {
  if (query || ref || frameId !== undefined || value !== undefined || (url && until !== 'url_changed')) {
    throw new Error('Tab waits accept only a starting URL for url_changed.');
  }
}

function validateMatchWait({ query, ref, frameId, url, value }) {
  if (!url || query || ref || frameId !== undefined || value !== undefined) {
    throw new Error('URL match waits require only a destination URL.');
  }
}

function validateCommitWait({ query, ref, frameId, value }) {
  if (query || ref || frameId !== undefined || value !== undefined) {
    throw new Error('Navigation commit waits accept only a destination URL.');
  }
}

function validateDownloadWait({ downloadId, query, ref, frameId, url, value }) {
  if (downloadId === undefined || query || ref || frameId !== undefined || url || value !== undefined) {
    throw new Error('Download waits require only the downloadId from browser_download or a click receipt.');
  }
}

function validateDownloadStart({ watchId, downloadId, query, ref, selector, frameId, url, value }) {
  if (!watchId || [downloadId, query, ref, selector, frameId, url, value].some((part) => part !== undefined)) {
    throw new Error('Use only a watchId from a click receipt for download_started.');
  }
}

function validateSelectorWait({ until, query, ref, url, value }) {
  if (!['visible', 'hidden', 'enabled'].includes(until) || query || ref || url || value !== undefined) {
    throw new Error('Use a CSS selector for visible, hidden or enabled without another target.');
  }
}

function validatePageWait({ until = 'present', query, ref, frameId, url, value }) {
  if (Boolean(query) === Boolean(ref)) throw new Error('Choose one query or reference.');
  if (ref && frameId !== undefined) throw new Error('Use frameId only with a text query.');
  if (query && !['present', 'absent'].includes(until)) throw new Error('Use a reference for element state waits.');
  if (url || (until === 'value') !== (value !== undefined))
    throw new Error('Provide a value only for the value state.');
}

function validateShortcutEdit({ action, name, prompt, recipe }) {
  if (prompt && recipe) throw new Error('Choose either a prompt or a workflow.');
  const hasContent = Boolean(prompt || recipe);
  if (action === 'save' && !hasContent) throw new Error('Provide a name and either a prompt or a workflow.');
  if (action === 'edit' && !(name || hasContent)) throw new Error('Provide a name or content to edit.');
  if (recipe) validateRecipeSteps(recipe.steps);
}

function validateRecipeSteps(steps) {
  for (const { action: step, role, label, option } of steps) {
    if (step !== 'navigate' && !(role && label)) throw new Error('Provide a role and label for each workflow action.');
    if (step === 'select' && !option) throw new Error('Provide the option label for each workflow selection.');
  }
}

function requireElementTarget({ ref, selector }) {
  if (Boolean(ref) === Boolean(selector)) throw new Error('Choose one element ref or CSS selector.');
}

function requireClickToHold({ holdMs }, gesture = 'click') {
  if (holdMs && gesture !== 'click') throw new Error('Use holdMs only with a click.');
}

function validateSearchPattern(pattern) {
  try {
    // Compile with the flags the page search uses so an invalid expression fails before any read.
    new RegExp(pattern, 'iu');
  } catch {
    throw new BrowserToolError('Invalid search pattern.', toolFailures.invalidPattern);
  }
}

function isCalendarDate(date) {
  const time = Date.parse(date);
  // Some engines move a day such as February 30 into the next month.
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(date);
}

function checkRecords({ kind, item, within, columns, start }) {
  if (kind !== 'records') {
    if ([item, within, columns].some((value) => value !== undefined))
      throw new Error('Use item, within and columns only with records.');
    if (kind === 'title' && start !== undefined) throw new Error('A title has no later parts. Leave out start.');
    return;
  }
  if (!item || !columns) throw new Error('Records need an item selector and columns.');
  if (new Set(columns.map(({ name }) => name)).size !== columns.length)
    throw new Error('Record column names must be unique.');
}

function checkCollection({ fields, scroll, timeoutMs }) {
  if (!scroll) {
    if (timeoutMs) throw new Error('Use timeoutMs only with scroll.');
    return;
  }
  const [{ kind, start }] = fields;
  if (fields.length !== 1 || kind !== 'records') throw new Error('Use scroll with one records field.');
  if (start !== undefined) throw new Error('A scrolled read starts at the top. Its file holds every record.');
}

const consoleActions = {
  read: { optional: ['pattern', 'onlyErrors', 'limit', 'offset', 'clear', 'after', 'source'] },
  subscribe: { optional: ['pattern', 'onlyErrors', 'after', 'source'] },
  unsubscribe: { required: ['subscriptionId'] },
  setLogpoint: { required: ['logpoint'] },
  logpoints: {},
  removeLogpoint: { required: ['logpointId'] },
  clearLogpoints: {},
};

function checkTabAction(input, actions, fallback) {
  const fields = { ...input, action: input.action ?? fallback };
  delete fields.tabId;
  checkActionFields(fields, actions);
}

const networkActions = {
  list: { optional: ['urlPattern', 'limit', 'offset', 'clear', 'detail'] },
  get: { required: ['requestId'], optional: ['output', 'saveAs'] },
  har: { optional: ['urlPattern', 'output', 'saveAs'] },
  route: { required: ['route'] },
  routes: {},
  unroute: { required: ['routeId'] },
  clearRoutes: {},
};

const storageLists = { optional: ['frameId', 'cursor', 'limit'] };
const cookieEntry = { optional: ['frameId', 'key', 'cookieId'] };
const webStorageEntry = { optional: ['frameId'], required: ['key'] };
// A stored value can be longer than one reply, so reading one accepts a text page.
const storageRead = ({ optional, ...rule }) => ({ ...rule, optional: [...optional, 'offset', 'maxChars'] });

const storageActions = {
  cookies: {
    list: storageLists,
    get: storageRead(cookieEntry),
    delete: cookieEntry,
    set: { optional: ['frameId'], required: ['cookie'] },
    clear: { optional: ['frameId'] },
  },
  web: {
    list: storageLists,
    get: storageRead(webStorageEntry),
    delete: webStorageEntry,
    set: { optional: ['frameId'], required: ['key', 'value'] },
    clear: { optional: ['frameId'] },
  },
  indexedDB: {
    list: { optional: [...storageLists.optional, 'database', 'store', 'index'] },
    get: storageRead({ optional: ['frameId'], required: ['database', 'store', 'idbKey'] }),
    set: { optional: ['frameId', 'idbKey'], required: ['database', 'store', 'json'] },
    delete: { optional: ['frameId'], required: ['database', 'store', 'idbKey'] },
    clear: { optional: ['frameId'], required: ['database', 'store'] },
  },
};

function checkStorage(input) {
  const { area } = input;
  const fields = { ...input };
  delete fields.area;
  checkTabAction(fields, storageActions[area] ?? storageActions.web, 'list');
  if (area === 'cookies') checkCookieKey(input);
  if (area === 'indexedDB') checkDatabase(input);
}

function checkCookieKey(input) {
  if (input.action !== 'get' && input.action !== 'delete') return;
  if (Object.hasOwn(input, 'key') === Object.hasOwn(input, 'cookieId'))
    throw new BrowserToolError('Provide one cookie name or cookie ID.', toolFailures.invalidCombination);
}

function checkDatabase({ database, store, index, idbKey, json }) {
  if ((store && !database) || (index && !store))
    throw new Error('Choose a database for a store and a store for an index.');
  if (idbKey !== undefined) {
    const key = JSON.parse(idbKey);
    if (!['string', 'number'].includes(typeof key) && !Array.isArray(key))
      throw new Error('IndexedDB keys use JSON strings, numbers or arrays.');
  }
  if (json !== undefined) JSON.parse(json);
}

function checkMousePoint({ action, point, button, modifiers }) {
  if (action !== 'release' && !point) throw new Error('Provide a viewport point.');
  if (action !== 'press' && button !== undefined) throw new Error('Choose a button only for press.');
  if (action === 'scroll' && modifiers !== undefined) throw new Error('Scroll does not accept modifiers.');
}

const settingsActions = {
  get: { optional: ['windowId'] },
  set_profile: { required: ['profile'] },
  set_main_tab: { required: ['mainTab'] },
  set_language: { required: ['language'] },
  set_appearance: { required: ['appearance'] },
  set_alerts: { required: ['enabled'] },
  set_model: { optional: ['keyId', 'model', 'effort'] },
  follow: { required: ['enabled'], optional: ['agentId'] },
  set_group_name: { required: ['name'] },
  stop_agent: { required: ['agentId'] },
  stop_all: {},
};

const shortcutActions = {
  list: { optional: ['kind', 'offset'] },
  create_check: { required: ['tabId', 'name', 'phrase'], optional: ['minutes'] },
  schedule: { required: ['shortcutId', 'minutes'] },
  resume_schedules: {},
  get: { required: ['shortcutId'] },
  record_start: { required: ['tabId'] },
  record_save: { required: ['recordingId', 'name'] },
  record_discard: { required: ['recordingId'] },
  record_status: { optional: ['recordingId'] },
  save: { required: ['name'], optional: ['prompt', 'recipe'] },
  edit: { required: ['shortcutId'], optional: ['name', 'prompt', 'recipe'] },
  delete: { required: ['shortcutId'] },
  run: { required: ['shortcutId'], optional: ['tabId', 'values'] },
};

function checkRoute({ action, response }) {
  if (action === 'block' && !response) return;
  if (action === 'block' || !response) throw new Error('Block takes no response. Other rules require a response.');
  checkResponse(action, response);
}

function checkResponse(action, { body, base64Body, fileId, status, statusText, headers = [] }) {
  const sources = [body, base64Body, fileId].filter((source) => source !== undefined).length;
  if (sources > 1 || (action === 'replaceBody' && sources !== 1)) throw new Error('Provide one response body source.');
  if (action === 'replaceBody' && (status !== undefined || statusText !== undefined))
    throw new Error('Response replacement preserves the HTTP status.');
  if (containsControl(statusText ?? '') || headers.some(invalidHeader))
    throw new Error('Invalid HTTP status text or header.');
}

function containsControl(value) {
  // Header values permit horizontal tabs, while other ASCII control bytes split or invalidate fields.
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return (code < 32 && code !== 9) || code === 127;
  });
}

function invalidHeader({ name, value }) {
  // HTTP field names allow the ASCII token alphabet and cannot contain whitespace or separators.
  return !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || containsControl(value);
}

export const toolChecks = {
  browser_request_tab(input) {
    if (input.tabId && input.sessionKey) throw new Error('Provide either tabId or sessionKey.');
  },
  select_browser: checkSelection,
  switch_browser: checkSelection,
  browser_open(input) {
    if (Boolean(input.url) === Boolean(input.urls)) throw new Error('Provide either url or urls.');
    if (input.maxChars && !input.read) throw new Error('Provide maxChars only with read.');
  },
  browser_click(input) {
    requireElementTarget(input);
    requireClickToHold(input, input.gesture);
  },
  browser_type: requireElementTarget,
  browser_evaluate: checkGeneratedOutput,
  browser_webmcp(input) {
    checkActionFields(input, {
      list: { required: ['tabId'], optional: ['frameId', 'offset'] },
      call: { required: ['tabId', 'toolId'], optional: ['arguments'] },
    });
  },
  browser_element({ pseudo, styles, color, highlight }) {
    if (pseudo && !styles) throw new Error('Choose styles when requesting a pseudo-element.');
    if (color && highlight !== 'show') throw new Error('Use color only when showing a highlight.');
  },
  browser_hover: requireElementTarget,
  browser_snapshot(input) {
    if (input.cursor && Object.hasOwn(input, 'includeText'))
      throw new Error('Continue a snapshot with only its cursor.');
  },
  browser_find(input) {
    const modes = [input.query, input.pattern, input.selector].filter((value) => value !== undefined);
    if (modes.length !== 1) throw new Error('Choose one query, pattern or CSS selector.');
    if (input.ref && input.selector) throw new Error('Use ref only to scope a query or pattern.');
    if (input.selector && input.offset) throw new Error('Use offset only with a query or pattern.');
    if (input.ref && Object.hasOwn(input, 'frameId')) throw new Error('Choose an element or a frame to search.');
    if (input.pattern) validateSearchPattern(input.pattern);
  },
  browser_read_page(input) {
    if (input.ref && Object.hasOwn(input, 'frameId')) throw new Error('Choose an element or a frame to read.');
    if (input.cursor && Object.keys(input).some((key) => key !== 'tabId' && key !== 'cursor')) {
      throw new Error('Continue a page read with only its cursor.');
    }
    if (input.since && Object.keys(input).some((key) => key !== 'tabId' && key !== 'since')) {
      throw new Error('Refresh a page read with only its read ID.');
    }
  },
  browser_wait(input) {
    if (input.until === 'download_started') return validateDownloadStart(input);
    if (Object.hasOwn(input, 'watchId')) throw new Error('Provide watchId only for download_started.');
    if (Object.hasOwn(input, 'downloadId') && input.until !== 'download_complete') {
      throw new Error('Provide downloadId only for download_complete.');
    }
    if (input.selector) return validateSelectorWait(input);
    if (input.until === 'navigation_committed') return validateCommitWait(input);
    if (input.until === 'download_complete') return validateDownloadWait(input);
    if (input.until === 'url_matches') return validateMatchWait(input);
    if (input.until === 'url_changed' || input.until === 'network_idle') return validateTabWait(input);
    return validatePageWait(input);
  },
  browser_tab(input) {
    if ((input.action === 'open') !== Boolean(input.url)) throw new Error('Provide a URL only for the open action.');
    if ((input.action === 'adopt_popup') !== Object.hasOwn(input, 'popupTabId')) {
      throw new Error('Provide popupTabId only for the adopt_popup action.');
    }
  },
  browser_dialog(input) {
    if (Object.hasOwn(input, 'text') && input.action !== 'accept')
      throw new Error('Prompt text requires the accept action.');
  },
  browser_screenshot(input) {
    checkGeneratedOutput(input);
    if (input.format === 'png' && input.quality !== undefined) throw new Error('PNG does not use a quality setting.');
    const targets = [input.ref, input.selector, input.region].filter(Boolean);
    if (input.fullPage && targets.length) throw new Error('Full-page capture cannot use a ref or region.');
    if (targets.length > 1)
      throw new Error('Choose an element or a viewport region. Provide only one ref, selector or region.');
  },
  browser_extract(input) {
    if (input.ref && Object.hasOwn(input, 'frameId')) throw new Error('Choose an element or a frame for extraction.');
    if (new Set(input.fields.map(({ name }) => name)).size !== input.fields.length)
      throw new Error('Extraction field names must be unique.');
    if (input.fields.some(({ kind, match }) => match && (!match.trim() || kind === 'title'))) {
      throw new Error('Use a nonempty text match with text, headings, links, a table or records.');
    }
    input.fields.forEach(checkRecords);
    checkCollection(input);
  },
  browser_scroll({ ref, direction, pixels }) {
    if (!direction && (!ref || pixels)) throw new Error('Provide a direction, or only a ref to bring into view.');
  },
  browser_press(input) {
    if (!input.native && (!keys.includes(input.key) || Object.hasOwn(input, 'shift')))
      throw new Error('This key or modifier requires native input.');
  },
  browser_upload(input) {
    if (input.chooser && input.drop) throw new Error('Choose chooser or drop.');
    if ([input.fileIds, input.paths, input.screenshot].filter(Boolean).length !== 1) {
      throw new Error('Choose exactly one of fileIds, paths or screenshot.');
    }
  },
  browser_artifact(input) {
    if (input.action === 'compare') {
      checkActionFields(input, {
        compare: { required: ['baselineId', 'actualId'], optional: ['threshold', 'ignore', 'diffImage', 'saveAs'] },
      });
      return;
    }
    if (input.action === 'list') {
      if (Object.keys(input).length !== 1) throw new Error('List artifacts without an ID, format, offset or maxChars.');
      return;
    }
    if (!input.fileId) throw new Error('Read an artifact by its file ID.');
    checkActionFields(input, { read: { required: ['fileId'], optional: ['format', 'offset', 'maxChars'] } });
  },
  browser_clipboard(input) {
    if (input.action === 'read') {
      if (Object.hasOwn(input, 'text')) throw new Error('Read the clipboard without text.');
    } else if (!Object.hasOwn(input, 'text') || Object.keys(input).length !== 2) {
      throw new Error('Write the clipboard with only text.');
    }
  },
  browser_pointer(input) {
    if ((input.gesture === 'drag') !== Boolean(input.end)) throw new Error('Provide a destination only for a drag.');
  },
  browser_keyboard(input) {
    if (Object.hasOwn(input, 'keys') === Object.hasOwn(input, 'text') || input.keys?.trim() === '') {
      throw new Error('Provide either keys or text.');
    }
    if (Object.hasOwn(input, 'repeat') && !input.keys) throw new Error('Use repeat only with keys.');
    if (Object.hasOwn(input, 'pacing') && !Object.hasOwn(input, 'text')) throw new Error('Use pacing only with text.');
    if (input.keys) parseKeyboardKeys(input.keys);
  },
  browser_mouse(input) {
    checkMousePoint(input);
    requireClickToHold(input, input.action);
    if ((input.action === 'drag') !== Boolean(input.end)) throw new Error('Provide an end point only for a drag.');
    const scroll = input.action === 'scroll';
    if (scroll !== Boolean(input.direction) || (!scroll && Object.hasOwn(input, 'pixels'))) {
      throw new Error('Provide a direction and optional pixels only for a scroll.');
    }
    if (input.end && Math.hypot(input.end.x - input.point.x, input.end.y - input.point.y) < minNativeDragDistance) {
      throw new Error('Choose a drag source and destination at different positions.');
    }
  },
  browser_diagnostics(input) {
    checkTabAction(
      input,
      {
        sample: { optional: ['detail', 'durationMs'] },
        startTrace: {},
        traceStatus: { required: ['traceId'] },
        stopTrace: { required: ['traceId'], optional: ['output', 'saveAs'] },
        discardTrace: { required: ['traceId'] },
      },
      'sample',
    );
  },
  browser_webauthn(input) {
    checkTabAction(
      input,
      {
        create: { optional: ['options'] },
        list: {},
        configure: { required: ['authenticatorId', 'options'] },
        remove: { required: ['authenticatorId'] },
        clear: {},
      },
      'list',
    );
    if (input.action === 'configure') {
      const mutable = Object.keys(input.options);
      if (!mutable.length || mutable.some((key) => !['automaticPresence', 'verified'].includes(key)))
        throw new BrowserToolError(
          'Configure automatic presence or verification. Set device capabilities when creating it.',
          toolFailures.invalidCombination,
        );
    }
  },
  browser_storage: checkStorage,
  browser_emulate(input) {
    const fields = Object.keys(emulationSettings);
    checkTabAction(input, { status: {}, set: { optional: fields }, reset: { optional: ['reset'] } }, 'status');
    if (input.action === 'set' && !fields.some((section) => Object.hasOwn(input, section)))
      throw new BrowserToolError('Supply at least one emulation setting.', toolFailures.invalidCombination);
  },
  browser_record(input) {
    if (input.action === 'start') {
      if (!input.tabId || input.recordingId) throw new Error('Start a recording with a tab ID.');
    } else if (!input.recordingId || Object.keys(input).length !== 2) {
      throw new Error('Stop or export with only the recording ID.');
    }
  },
  browser_network(input) {
    const { action = 'list' } = input;
    checkTabAction(input, networkActions, 'list');
    if (action === 'har' && input.output === 'inline') {
      throw new BrowserToolError('HAR requires artifact or file output.', toolFailures.invalidCombination);
    }
    if (action === 'route') checkRoute(input.route);
  },
  browser_shortcuts(input) {
    checkActionFields(input, shortcutActions);
    if (['save', 'edit'].includes(input.action)) validateShortcutEdit(input);
  },
  browser_settings(input) {
    checkActionFields(input, settingsActions);
    if (input.action === 'set_profile') validateProfileAlias(input.profile);
    if (input.action === 'set_model' && input.model === undefined && input.effort === undefined) {
      throw new BrowserToolError('Pass model, effort or both.', toolFailures.invalidCombination);
    }
  },
  browser_history(input) {
    const { action, startTime, endTime } = input;
    if (action?.startsWith('search_')) {
      checkActionFields(input, {
        search_history: { required: ['query'], optional: ['startTime', 'endTime', 'offset', 'count'] },
        search_bookmarks: { required: ['query'], optional: ['offset', 'count'] },
      });
      if (startTime > endTime)
        throw new BrowserToolError('Start time cannot be after end time.', toolFailures.invalidCombination);
      return;
    }
    const allowed = action ? ['action'] : ['tabId', 'direction'];
    if (Object.keys(input).length !== allowed.length || allowed.some((key) => !Object.hasOwn(input, key))) {
      throw new Error('Provide tabId and direction, or use list_tasks by itself.');
    }
  },
  browser_handoff(input) {
    const task = input.action === 'pause_task' || input.action === 'resume_task';
    if (task && input.tabId !== undefined) throw new Error('Task actions apply to the whole session. Omit tabId.');
    const done = input.action === 'done';
    if (done !== (input.message !== undefined))
      throw new Error('Provide a message when the task is done, and only then.');
    if (!task && !done && input.tabId === undefined) throw new Error('Invalid tool arguments.');
    if (input.action === 'request' ? !input.reason : input.reason || input.instructions) {
      throw new Error('Provide a reason and optional instructions only when requesting handoff.');
    }
  },
  browser_verify(input) {
    const text = input.condition.startsWith('text_');
    if (text ? !input.query || input.ref : !input.ref || input.query || Object.hasOwn(input, 'frameId')) {
      throw new Error('Use query and optional frameId for text, or an element reference for a control.');
    }
    if ((input.condition === 'value') !== Object.hasOwn(input, 'value'))
      throw new Error('Provide a value only for a value check.');
  },
  browser_select(input) {
    if (['label', 'labels', 'date'].filter((name) => Object.hasOwn(input, name)).length !== 1) {
      throw new Error('Provide one of label, labels or date.');
    }
    if (input.date && !isCalendarDate(input.date)) throw new Error('Provide a date that exists, as YYYY-MM-DD.');
  },
  browser_form_fill(input) {
    if (input.fields.some(({ ref, label }) => Boolean(ref) === Boolean(label))) {
      throw new Error('Provide either a ref or a label for each field.');
    }
  },
  browser_fill_form(input) {
    const valueKeys = { text: ['text'], select: ['label', 'labels'], check: ['checked'] };
    if (
      new Set(input.fields.map((field) => field.ref)).size !== input.fields.length ||
      input.fields.some(({ kind, ...field }) => {
        return Object.keys(field).length !== 2 || !valueKeys[kind].some((key) => Object.hasOwn(field, key));
      })
    )
      throw new Error('Use a different ref for every field and provide the value matching its kind.');
  },
  browser_console(input) {
    checkTabAction(input, consoleActions, 'read');
    if (!Object.hasOwn(input, 'pattern')) return;
    try {
      // Compile the pattern with the flag the console filter uses, so invalid patterns fail before any read.
      new RegExp(input.pattern, 'i');
    } catch {
      throw new Error('Invalid pattern.');
    }
  },
};
