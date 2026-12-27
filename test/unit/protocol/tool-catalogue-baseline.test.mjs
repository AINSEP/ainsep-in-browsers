import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { callWorkUnits, platformTools, validatePlatformCall } from '../../../src/protocol/capabilities.js';

const fixture = new URL('../../fixtures/phase-1-baseline/tool-catalogues.json', import.meta.url);

test('the Chrome and Firefox tool catalogues match the Phase 1 baseline', async () => {
  const baseline = JSON.parse(await readFile(fixture, 'utf8'));
  // Round-trip through JSON so the comparison sees exactly what MCP clients receive.
  const current = JSON.parse(JSON.stringify({ chrome: platformTools('chrome'), firefox: platformTools('firefox') }));
  assert.deepEqual(current, baseline);
});

test('only tools whose own actions delete stored data are destructive', () => {
  const destructive = (platform) =>
    platformTools(platform)
      .filter((tool) => tool.annotations.destructiveHint)
      .map((tool) => tool.name);
  const firefox = ['browser_shortcuts', 'browser_fetch', 'browser_storage'];
  assert.deepEqual(destructive('firefox'), firefox);
  assert.deepEqual(destructive('chrome'), [...firefox, 'browser_webauthn']);
});

for (const platform of ['chrome', 'firefox']) {
  test(`${platform} scales compound deadlines with all validated steps and fields`, () => {
    const tabId = 7;
    const snapshotId = '00000000-0000-4000-8000-000000000000';
    const ref = `${snapshotId}:1`;
    const reads = [
      { name: 'browser_list_tabs', arguments: {} },
      { name: 'browser_snapshot', arguments: { tabId } },
      { name: 'browser_find', arguments: { tabId, query: 'fixture' } },
      { name: 'browser_element', arguments: { tabId, ref } },
      { name: 'browser_wait', arguments: { tabId, ref } },
      { name: 'browser_verify', arguments: { tabId, ref, condition: 'visible' } },
      { name: 'browser_page_metrics', arguments: { tabId } },
    ];
    const actions = [
      { name: 'browser_click', arguments: { tabId, ref } },
      { name: 'browser_press', arguments: { tabId, ref, key: 'Enter' } },
      { name: 'browser_type', arguments: { tabId, ref, text: 'fixture' } },
      { name: 'browser_select', arguments: { tabId, ref, label: 'Fixture' } },
      { name: 'browser_check', arguments: { tabId, ref, checked: true } },
      { name: 'browser_scroll', arguments: { tabId, direction: 'down' } },
      { name: 'browser_navigate', arguments: { tabId, url: 'https://fixture.test' } },
      { name: 'browser_history', arguments: { tabId, direction: 'back' } },
    ];
    const count = (name, args) => callWorkUnits(name, validatePlatformCall(platform, name, args));
    for (const step of [...reads, ...actions]) {
      assert.equal(count('browser_batch', { steps: [step] }), 1, step.name);
    }
    assert.equal(count('browser_batch', { steps: [reads[0], actions[0], actions[1]] }), 3);
    assert.equal(count('browser_batch', { steps: [...reads, ...actions] }), reads.length + actions.length);
    assert.equal(count('browser_snapshot', { tabId }), 1);
    const url = 'https://fixture.test';
    assert.equal(count('browser_open', { url }), 1);
    assert.equal(count('browser_open', { urls: [url, url, url], read: 'text' }), 3);
    const fields = Array.from({ length: 8 }, (_, index) => ({
      ref: `${snapshotId}:${index + 1}`,
      kind: 'text',
      text: '',
    }));
    assert.equal(count('browser_fill_form', { tabId, fields: fields.slice(0, 2) }), 2);
    assert.equal(count('browser_fill_form', { tabId, fields }), 8);
    const typedFields = fields.map(({ ref }) => ({ ref, value: 'Updated' }));
    assert.equal(count('browser_form_fill', { tabId, fields: typedFields }), 8);
    assert.equal(
      count('browser_batch', {
        steps: [
          reads[0],
          { name: 'browser_fill_form', arguments: { tabId, fields: fields.slice(0, 2) } },
          { name: 'browser_form_fill', arguments: { tabId, fields: typedFields } },
        ],
      }),
      11,
    );
  });
}

test('Chrome native pointer steps each contribute to a batch deadline', () => {
  const ref = '00000000-0000-4000-8000-000000000000:1';
  const steps = [
    { name: 'browser_hover', arguments: { tabId: 7, ref } },
    { name: 'browser_drag', arguments: { tabId: 7, ref, targetRef: ref } },
  ];
  assert.equal(callWorkUnits('browser_batch', validatePlatformCall('chrome', 'browser_batch', { steps })), 2);
});

for (const platform of ['chrome', 'firefox']) {
  test(`${platform} counts an Enter after typing as a second unit of work`, () => {
    const args = { tabId: 7, selector: 'input', text: 'note', enter: true };
    const name = 'browser_type';
    const count = (tool, input) => callWorkUnits(tool, validatePlatformCall(platform, tool, input));
    assert.equal(count(name, { ...args, enter: false }), 1);
    assert.equal(count(name, args), 2);
    assert.equal(count('browser_batch', { steps: [{ name, arguments: args }] }), 2);
  });
}
