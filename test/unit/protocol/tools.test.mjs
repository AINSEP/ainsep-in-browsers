import assert from 'node:assert/strict';
import test from 'node:test';
import { browserTargetNames } from '../../../src/protocol/targets.js';
import { tools, validateCall } from '../../../src/protocol/tools.js';
import { batchNames } from '../../../src/protocol/tool-schemas.js';
import { companionTools } from '../../../src/protocol/capabilities.js';

const tabId = 7;
const snapshotId = '00000000-0000-4000-8000-000000000000';
const ref = `${snapshotId}:1`;

test('the tool schema enforces identifier, integer, string and boolean bounds', () => {
  const type = { tabId, ref, text: 'x'.repeat(8192) };
  const snapshot = { tabId: Number.MAX_SAFE_INTEGER, includeText: false };
  const expectedType = structuredClone(type);
  assert.equal(validateCall('browser_type', type), type, 'successful validation returns the same object');
  assert.deepEqual(type, expectedType, 'validation preserves the original long text and reference');
  assert.equal(validateCall('browser_snapshot', snapshot), snapshot, 'a safe integer and false are valid');
  assert.deepEqual(validateCall('browser_list_tabs'), {}, 'a tool with no arguments accepts omitted input');

  for (const invalid of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => validateCall('browser_snapshot', { tabId: invalid }),
      { message: 'Invalid tabId.' },
      `tab ID ${invalid} is outside the positive safe integer range`,
    );
  }
  assert.throws(
    () => validateCall('browser_snapshot', { tabId, includeText: 'false' }),
    { message: 'Invalid includeText.' },
    'boolean-looking strings are invalid',
  );
  assert.throws(
    () => validateCall('browser_type', { ...type, ref: `${snapshotId}:0` }),
    { message: 'Invalid ref.' },
    'a correctly sized reference with a zero element index fails the pattern',
  );
  assert.throws(
    () => validateCall('browser_wait', { tabId, query: '' }),
    { message: 'Invalid query.' },
    'an empty query fails the string schema before target validation',
  );
});

test('batch steps validate nested object shapes before checking the individual tool', () => {
  const batch = (args) => ({ steps: [{ name: 'browser_snapshot', arguments: args }] });
  const valid = batch({ tabId, includeText: false });
  assert.equal(validateCall('browser_batch', valid), valid);
  assert.deepEqual(
    valid,
    {
      steps: [{ name: 'browser_snapshot', arguments: { tabId, includeText: false } }],
    },
    'validation preserves nested false values and tool names',
  );

  for (const input of [
    batch(7),
    batch(null),
    batch([]),
    { steps: [] },
    { steps: 'browser_snapshot' },
    { steps: [{}] },
  ]) {
    assert.throws(
      () => validateCall('browser_batch', input),
      { message: 'Invalid steps.' },
      `the batch schema rejects malformed steps ${JSON.stringify(input)}`,
    );
  }
  assert.throws(
    () => validateCall('browser_batch', batch({ tabId, includeText: 1 })),
    { message: 'Invalid includeText.' },
    'the nested tool schema checks values after the batch schema accepts the step shape',
  );
});

test('form fields require exactly one value matching their kind', () => {
  const selected = { ref, kind: 'select', label: 'Ready' };
  const fill = (field) => ({ tabId, fields: [field] });
  const valid = fill(selected);
  assert.equal(validateCall('browser_fill_form', valid), valid, 'a select field uses its label as the sole value');
  const several = fill({ ref, kind: 'select', labels: ['Ready', 'Done'] });
  assert.equal(validateCall('browser_fill_form', several), several, 'a select field can use a set of names instead');

  for (const field of [
    { ref, kind: 'select' },
    { ...selected, checked: false },
    { ...selected, labels: ['Ready'] },
    { ref, kind: 'text', labels: ['Ready'] },
    { ref, kind: 'select', text: 'Ready' },
  ]) {
    assert.throws(
      () => validateCall('browser_fill_form', fill(field)),
      /provide the value matching its kind/,
      `rejects wrong or ambiguous field values ${JSON.stringify(field)}`,
    );
  }
});

test('keyboard modifiers and pointer destinations require their corresponding modes', () => {
  assert.throws(
    () => validateCall('browser_press', { tabId, ref, key: 'ArrowLeft', shift: false }),
    { message: 'This key or modifier requires native input.' },
    'even a false shift argument requires native input',
  );
  const click = { tabId, screenshotId: snapshotId, point: { x: 0, y: 0 }, gesture: 'click' };
  assert.equal(validateCall('browser_pointer', click), click, 'a click requires only its start point');
  assert.throws(
    () => validateCall('browser_pointer', { ...click, end: { x: 1, y: 1 } }),
    { message: 'Provide a destination only for a drag.' },
    'a click cannot carry a drag destination',
  );
});

test('console patterns must be valid regular expressions and are returned unchanged', () => {
  const plain = { tabId, onlyErrors: true };
  const pattern = { tabId, pattern: 'failed|timeout', limit: 1000 };
  assert.equal(validateCall('browser_console', plain), plain, 'a read without a pattern needs no compilation');
  assert.equal(validateCall('browser_console', pattern), pattern, 'a valid pattern is preserved');
  assert.throws(() => validateCall('browser_console', { tabId, pattern: '(' }), { message: 'Invalid pattern.' });
  assert.throws(() => validateCall('browser_network', { tabId, urlPattern: '' }), { message: 'Invalid urlPattern.' });
  assert.throws(() => validateCall('browser_evaluate', { tabId, expression: '' }), { message: 'Invalid expression.' });
});

test('find takes one search mode and reports an invalid pattern as a coded tool error', () => {
  const pattern = { tabId, pattern: 'Log\\s+in', frameId: 0 };
  assert.equal(validateCall('browser_find', pattern), pattern, 'a valid pattern is preserved');
  const invalid = () => validateCall('browser_find', { tabId, pattern: '(' });
  assert.throws(invalid, (error) => {
    assert.equal(error.message, 'Invalid search pattern.');
    assert.deepEqual(error.failure, { code: 'INVALID_PATTERN', retryable: false });
    return true;
  });
  for (const mixed of [
    { query: 'Log in', pattern: 'Log' },
    { pattern: 'Log', selector: '#login' },
  ]) {
    assert.throws(() => validateCall('browser_find', { tabId, ...mixed }), /Choose one query, pattern or CSS selector/);
  }
});

test('uploads accept many sidebar file IDs and local paths', () => {
  const paths = Array.from({ length: 12 }, (_, index) => `/tmp/file-${index}`);
  const input = { tabId, ref, paths };
  assert.equal(validateCall('browser_upload', input), input);
  const ids = {
    tabId,
    ref,
    fileIds: paths.map((_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`),
  };
  assert.equal(validateCall('browser_upload', ids), ids);
  const drop = { ...input, drop: true };
  assert.equal(validateCall('browser_upload', drop), drop);
  assert.throws(() => validateCall('browser_upload', { ...drop, chooser: true }), {
    message: 'Choose chooser or drop.',
  });
});

test('keyboard input takes either keys or text, and repeat only with keys', () => {
  for (const input of [
    { tabId, keys: 'ctrl+a Backspace', repeat: 100 },
    { tabId, text: 'x'.repeat(5001) },
  ]) {
    assert.equal(validateCall('browser_keyboard', input), input);
  }
  for (const input of [{ tabId }, { tabId, keys: 'Enter', text: 'x' }, { tabId, keys: '   ' }]) {
    assert.throws(() => validateCall('browser_keyboard', input), { message: 'Provide either keys or text.' });
  }
  assert.throws(() => validateCall('browser_keyboard', { tabId, text: 'x', repeat: 2 }), {
    message: 'Use repeat only with keys.',
  });
  assert.throws(() => validateCall('browser_keyboard', { tabId, keys: 'a'.repeat(201) }), {
    message: `Unsupported key: ${'a'.repeat(201)}.`,
  });
});

test('paced typing applies only to text', () => {
  for (const pacing of [0, 25, 5000]) {
    const input = { tabId, text: 'hello', pacing };
    assert.equal(validateCall('browser_keyboard', input), input);
  }
  assert.throws(() => validateCall('browser_keyboard', { tabId, keys: 'Tab', pacing: 20 }), {
    message: 'Use pacing only with text.',
  });
  for (const pacing of [-1, 1.5, '20']) {
    assert.throws(() => validateCall('browser_keyboard', { tabId, text: 'x', pacing }), {
      message: 'Invalid pacing.',
    });
  }
});

test('keyboard input validates every token and accepts more than 500 presses', () => {
  const valid = { tabId, keys: 'CTRL++\t Space\nshift+A eSC f12 Tab '.repeat(10), repeat: 101 };
  assert.equal(validateCall('browser_keyboard', valid), valid);
  for (const token of ['ctrl+Foo', 'hyper+a', 'ctrl+', 'ctrl+++', 'F13', 'é']) {
    assert.throws(() => validateCall('browser_keyboard', { tabId, keys: `Tab ${token}` }), {
      message: `Unsupported key: ${token}.`,
    });
  }
});

test('coordinate mouse input takes an end only for a drag and a direction only for a scroll', () => {
  const point = { x: 1, y: 2 };
  for (const input of [
    { tabId, action: 'click', point },
    { tabId, action: 'drag', point, end: { x: 30, y: 40 } },
    { tabId, action: 'scroll', point, direction: 'down', pixels: 9000 },
  ]) {
    assert.equal(validateCall('browser_mouse', input), input);
  }
  for (const input of [
    { tabId, action: 'drag', point },
    { tabId, action: 'hover', point, end: point },
  ]) {
    assert.throws(() => validateCall('browser_mouse', input), { message: 'Provide an end point only for a drag.' });
  }
  for (const input of [
    { tabId, action: 'scroll', point },
    { tabId, action: 'click', point, direction: 'up' },
    { tabId, action: 'right', point, pixels: 10 },
  ]) {
    assert.throws(() => validateCall('browser_mouse', input), {
      message: 'Provide a direction and optional pixels only for a scroll.',
    });
  }
});

test('only a plain click can hold the button, and its release fits the call deadline', () => {
  const point = { x: 1, y: 2 };
  const click = { tabId, selector: '#hold' };
  for (const [name, input] of [
    ['browser_click', { ...click, holdMs: 1 }],
    ['browser_click', { ...click, holdMs: 90_000, gesture: 'click' }],
    ['browser_mouse', { tabId, action: 'click', point, holdMs: 500 }],
  ]) {
    assert.equal(validateCall(name, input), input);
  }
  for (const [name, input] of [
    ['browser_click', { ...click, holdMs: 500, gesture: 'double' }],
    ['browser_click', { ...click, holdMs: 500, gesture: 'right' }],
    ['browser_mouse', { tabId, action: 'hover', point, holdMs: 500 }],
  ]) {
    assert.throws(() => validateCall(name, input), { message: 'Use holdMs only with a click.' });
  }
  for (const holdMs of [0, 90_001]) {
    assert.throws(() => validateCall('browser_click', { ...click, holdMs }), /holdMs/);
  }
});

test('coordinate mouse input accepts large coordinates and enforces the minimum drag distance', () => {
  const click = { tabId, action: 'click', point: { x: 40_000, y: 40_000 } };
  const drag = { ...click, action: 'drag', end: { x: 39_994, y: 39_992 } };
  assert.equal(validateCall('browser_mouse', click), click);
  assert.equal(validateCall('browser_mouse', drag), drag, 'a diagonal drag of exactly 10 pixels is allowed');
  assert.throws(() => validateCall('browser_mouse', { ...drag, end: { x: 39_994, y: 39_993 } }), {
    message: 'Choose a drag source and destination at different positions.',
  });
});

test('page tree reads choose one start and continue with only a cursor', () => {
  const cursor = `${snapshotId}:12`;
  const plain = { tabId, filter: 'interactive', source: 'engine', depth: 101, frameId: 0 };
  assert.equal(validateCall('browser_read_page', plain), plain, 'a frame read accepts a filter and depth');
  assert.deepEqual(validateCall('browser_read_page', { tabId, ref }), { tabId, ref }, 'an element read is valid');
  assert.deepEqual(validateCall('browser_read_page', { tabId, cursor }), { tabId, cursor }, 'a cursor alone is valid');
  assert.throws(() => validateCall('browser_read_page', { tabId, ref, frameId: 0 }), {
    message: 'Choose an element or a frame to read.',
  });
  for (const extra of [{ depth: 2 }, { ref }, { filter: 'all' }, { includeBoxes: true }, { source: 'dom' }]) {
    assert.throws(() => validateCall('browser_read_page', { tabId, cursor, ...extra }), {
      message: 'Continue a page read with only its cursor.',
    });
  }
  for (const [key, value] of [
    ['cursor', `${snapshotId}:0`],
    ['depth', 0],
    ['filter', 'text'],
    ['source', 'native'],
  ]) {
    assert.throws(() => validateCall('browser_read_page', { tabId, [key]: value }), { message: `Invalid ${key}.` });
  }
});

test('selection takes one label, a set of names or a date', () => {
  const select = (input) => validateCall('browser_select', { tabId: 7, ref, ...input });
  for (const input of [{ label: 'Ready' }, { labels: ['Ready', 'done'] }, { labels: [] }, { date: '2028-02-29' }]) {
    assert.deepEqual(select(input), { tabId: 7, ref, ...input });
  }
  for (const input of [{}, { label: 'Ready', labels: ['Done'] }, { label: 'Ready', date: '2026-08-12' }]) {
    assert.throws(() => select(input), { message: 'Provide one of label, labels or date.' });
  }
  for (const date of ['2026-02-30', '2026-13-01']) {
    assert.throws(() => select({ date }), { message: 'Provide a date that exists, as YYYY-MM-DD.' });
  }
  assert.throws(() => select({ date: '12 August' }), { message: 'Invalid date.' });
  for (const labels of ['Ready', [''], [1]]) {
    assert.throws(() => select({ labels }), { message: 'Invalid labels.' });
  }
});

test('form fill, ranked find and condition waits validate their typed argument combinations', () => {
  const tabId = 7;
  const ref = '00000000-0000-4000-8000-000000000001:1';
  const fill = (field) => validateCall('browser_form_fill', { tabId, fields: [field] });
  for (const field of [
    { ref, value: true },
    { label: 'Range', value: 42 },
    { label: 'Notes', value: '' },
    { label: 'Regions', value: ['North', 'South'] },
    { label: 'Regions', value: [] },
  ]) {
    assert.deepEqual(fill(field).fields, [field]);
  }
  for (const field of [{ value: 'x' }, { ref, label: 'Both', value: 'x' }]) {
    assert.throws(() => fill(field), /either a ref or a label/);
  }
  for (const value of [[1], [''], null, Infinity, { name: 'North' }]) {
    assert.throws(() => fill({ ref, value }), /Invalid fields/);
  }
  const wait = (fields) => validateCall('browser_wait', { tabId, ...fields });
  for (const fields of [
    { until: 'url_changed', url: 'https://fixture.test/' },
    { until: 'url_matches', url: 'https://fixture.test/destination' },
    { until: 'network_idle' },
    { ref, until: 'checked' },
    { ref, until: 'value', value: '' },
    { query: 'Text', frameId: 0, until: 'absent' },
  ])
    assert.deepEqual(wait(fields), { tabId, ...fields });
  for (const fields of [
    { until: 'url_changed', query: 'Text' },
    { until: 'url_changed', ref },
    { until: 'url_changed', frameId: 0 },
    { until: 'url_changed', value: 'text' },
    { until: 'network_idle', url: 'https://fixture.test/' },
  ])
    assert.throws(() => wait(fields), /Tab waits/);
  for (const fields of [
    { until: 'url_matches' },
    { until: 'url_matches', url: 'https://fixture.test/', query: 'Text' },
    { until: 'url_matches', url: 'https://fixture.test/', ref },
    { until: 'url_matches', url: 'https://fixture.test/', frameId: 0 },
    { until: 'url_matches', url: 'https://fixture.test/', value: '' },
  ])
    assert.throws(() => wait(fields), /URL match waits/);
  assert.throws(() => wait({ query: 'Text', until: 'enabled' }), /reference for element state/);
  assert.throws(() => wait({ ref, until: 'value' }), /Provide a value/);
  assert.throws(() => wait({ ref, value: 'unused' }), /Provide a value/);
  assert.throws(() => wait({ ref, url: 'https://fixture.test/' }), /Provide a value/);
  assert.throws(() => validateCall('browser_find', { tabId, query: 'Search', ref, frameId: 0 }), /element or a frame/);
});

test('CSS targets are alternatives to refs, queries and screenshot regions', () => {
  const tabId = 7;
  const ref = '00000000-0000-4000-8000-000000000000:1';
  const selector = '#fixture';
  for (const [name, fields] of [
    ['browser_click', {}],
    ['browser_type', { text: 'Fixture' }],
    ['browser_hover', {}],
  ]) {
    assert.deepEqual(validateCall(name, { tabId, selector, ...fields }), { tabId, selector, ...fields });
    assert.throws(() => validateCall(name, { tabId, ...fields }), /Choose one element ref or CSS selector/);
    assert.throws(
      () => validateCall(name, { tabId, selector, ref, ...fields }),
      /Choose one element ref or CSS selector/,
    );
  }
  assert.throws(
    () => validateCall('browser_find', { tabId, query: 'name', selector }),
    /Choose one query, pattern or CSS selector/,
  );
  assert.throws(() => validateCall('browser_find', { tabId, selector, ref }), /Use ref only to scope a query/);
  assert.throws(() => validateCall('browser_screenshot', { tabId, ref, selector }), /Choose an element/);
});

test('browser_request_tab takes a tab, a session key or neither', () => {
  const sessionKey = '00000000-0000-4000-8000-000000000001';
  for (const input of [{}, { tabId: 7 }, { sessionKey }]) {
    assert.deepEqual(validateCall('browser_request_tab', input), input);
  }
  assert.throws(() => validateCall('browser_request_tab', { tabId: 7, sessionKey }), {
    message: 'Provide either tabId or sessionKey.',
  });
  assert.throws(() => validateCall('browser_request_tab', { sessionKey: 'First agent' }), {
    message: 'Invalid sessionKey.',
  });
});

test('browser_open takes one address or a list, and a text length only when it reads', () => {
  const url = 'https://fixture.test';
  for (const input of [{ url }, { url, read: 'text' }, { urls: [url], read: 'markdown', maxChars: 1000 }]) {
    assert.deepEqual(validateCall('browser_open', input), input);
  }
  for (const input of [{}, { url, urls: [url] }]) {
    assert.throws(() => validateCall('browser_open', input), { message: 'Provide either url or urls.' });
  }
  assert.throws(() => validateCall('browser_open', { urls: [] }), { message: 'Invalid urls.' });
  assert.throws(() => validateCall('browser_open', { url, maxChars: 1000 }), {
    message: 'Provide maxChars only with read.',
  });
});

test('session pause and resume omit the tab and reject manual-handoff fields', () => {
  assert.deepEqual(validateCall('browser_handoff', { action: 'pause_task' }), { action: 'pause_task' });
  assert.deepEqual(validateCall('browser_handoff', { action: 'resume_task' }), { action: 'resume_task' });
  assert.throws(() => validateCall('browser_handoff', { action: 'pause_task', tabId: 7 }), /Omit tabId/);
  assert.throws(() => validateCall('browser_handoff', { action: 'status' }), /Invalid tool arguments/);
  assert.throws(
    () => validateCall('browser_handoff', { action: 'resume_task', reason: 'login' }),
    /only when requesting/,
  );
});

test('a finished task takes a message and an optional tab', () => {
  const done = { action: 'done', message: 'The report is saved.' };
  assert.deepEqual(validateCall('browser_handoff', done), done);
  assert.deepEqual(validateCall('browser_handoff', { ...done, tabId: 7 }), { ...done, tabId: 7 });
  const onlyWhenDone = /Provide a message when the task is done, and only then/;
  assert.throws(() => validateCall('browser_handoff', { action: 'done' }), onlyWhenDone);
  assert.throws(() => validateCall('browser_handoff', { ...done, action: 'status', tabId: 7 }), onlyWhenDone);
  assert.throws(() => validateCall('browser_handoff', { ...done, reason: 'login' }), /only when requesting/);
});

test('tab navigation and saved sidebar history are separate browser_history operations', () => {
  assert.deepEqual(validateCall('browser_history', { action: 'list_tasks' }), { action: 'list_tasks' });
  assert.deepEqual(validateCall('browser_history', { tabId: 7, direction: 'back' }), { tabId: 7, direction: 'back' });
  const invalid = /Provide tabId and direction/;
  assert.throws(() => validateCall('browser_history', { tabId: 7 }), invalid);
  assert.throws(() => validateCall('browser_history', { direction: 'back' }), invalid);
  assert.throws(() => validateCall('browser_history', { action: 'list_tasks', tabId: 7 }), invalid);
  assert.throws(() => validateCall('browser_history', { action: 'list_tasks', direction: 'back' }), invalid);
});

test('both routing tools validate registered builds and aliases before discovery', () => {
  for (const name of ['select_browser', 'switch_browser']) {
    for (const browser of browserTargetNames) {
      assert.deepEqual(validateCall(name, { browser }), { browser });
      assert.deepEqual(validateCall(name, { browser, profile: 'work_1' }), { browser, profile: 'work_1' });
      assert.throws(() => validateCall(name, { browser, profile: 'default' }), /reserved/);
      assert.throws(() => validateCall(name, { browser, profile: 'Work' }), /profile alias/);
    }
    assert.throws(() => validateCall(name, { browser: 'unknown' }), /Invalid browser/);
  }
});

test('artifact reads list without arguments or read one file with an optional format', () => {
  assert.deepEqual(validateCall('browser_artifact', { action: 'list' }), { action: 'list' });
  const read = {
    action: 'read',
    fileId: '00000000-0000-4000-8000-000000000000',
    format: 'markdown',
    offset: 0,
    maxChars: 1000,
  };
  assert.equal(validateCall('browser_artifact', read), read);
  assert.throws(() => validateCall('browser_artifact', { action: 'list', fileId: read.fileId }), {
    message: 'List artifacts without an ID, format, offset or maxChars.',
  });
  assert.throws(() => validateCall('browser_artifact', { action: 'read' }), {
    message: 'Read an artifact by its file ID.',
  });
  assert.throws(() => validateCall('browser_artifact', { action: 'read', fileId: 'not-an-id' }), {
    message: 'Invalid fileId.',
  });
});

test('a scrolled read takes one records field, and a scroll needs a direction or an element', () => {
  const rows = { name: 'rows', kind: 'records', item: 'li', columns: [{ name: 'title' }] };
  const valid = { tabId, fields: [rows], scroll: true, timeoutMs: 60_000 };
  assert.equal(validateCall('browser_extract', valid), valid);
  const title = { name: 'title', kind: 'title' };
  for (const [change, message] of [
    [{ scroll: false }, 'Use timeoutMs only with scroll.'],
    [{ fields: [title] }, 'Use scroll with one records field.'],
    [{ fields: [rows, title] }, 'Use scroll with one records field.'],
    [{ fields: [{ ...rows, start: 5 }] }, 'A scrolled read starts at the top. Its file holds every record.'],
  ]) {
    assert.throws(() => validateCall('browser_extract', { ...valid, ...change }), { message });
  }
  const ref = '00000000-0000-4000-8000-000000000001:1';
  const show = { tabId, ref };
  assert.equal(validateCall('browser_scroll', show), show);
  for (const input of [{ tabId }, { ...show, pixels: 100 }]) {
    assert.throws(() => validateCall('browser_scroll', input), {
      message: 'Provide a direction, or only a ref to bring into view.',
    });
  }
});

test('clipboard calls read pages of text or write only text', () => {
  const read = { action: 'read', offset: 0, maxChars: 1000 };
  assert.equal(validateCall('browser_clipboard', read), read);
  const write = { action: 'write', text: 'New text' };
  assert.equal(validateCall('browser_clipboard', write), write);
  const empty = { action: 'write', text: '' };
  assert.equal(validateCall('browser_clipboard', empty), empty);
  assert.throws(() => validateCall('browser_clipboard', { action: 'read', text: 'New text' }), {
    message: 'Read the clipboard without text.',
  });
  for (const args of [{ action: 'write' }, { ...write, offset: 0 }]) {
    assert.throws(() => validateCall('browser_clipboard', args), { message: 'Write the clipboard with only text.' });
  }
});

test('a batch step can be any tool the browser runs', () => {
  const excluded = new Set(['browser_batch', ...companionTools]);
  const runnable = tools.map(({ name }) => name).filter((name) => !excluded.has(name));
  assert.deepEqual(batchNames, runnable);
});
