import assert from 'node:assert/strict';
import test from 'node:test';
import {
  browserPlatform,
  capabilityProfile,
  mcpOnlyTools,
  platformNames,
  platformTools,
} from '../../../src/protocol/capabilities.js';
import { browserTargets } from '../../../src/protocol/targets.js';
import { tools } from '../../../src/protocol/tools.js';

test('browser platform names must be strings naming an own profile', () => {
  assert.equal(browserPlatform(), 'chrome', 'omitting the browser selects Chrome');
  assert.equal(browserPlatform('firefox'), 'firefox', 'the Firefox name resolves to its profile');
  for (const value of [null, ['chrome'], 'toString']) {
    assert.throws(
      () => browserPlatform(value),
      { message: 'Choose chrome or firefox.' },
      `rejects invalid browser profile ${JSON.stringify(value)}`,
    );
  }
});

test('capability profiles bind discovery and validation to the same browser', () => {
  const chrome = capabilityProfile();
  const firefox = capabilityProfile('firefox');
  const input = { tabId: 1 };
  assert.deepEqual(chrome.tools(), platformTools(), 'the default profile advertises the Chrome catalogue');
  assert.deepEqual(firefox.tools(), platformTools('firefox'), 'the Firefox profile advertises its own catalogue');
  assert.equal(chrome.validateCall('browser_diagnostics', input), input, 'Chrome accepts its diagnostics arguments');
  assert.equal(firefox.validateCall('browser_screenshot', input), input, 'Firefox accepts its screenshot arguments');
  assert.equal(firefox.validateCall('browser_diagnostics', input), input);
  for (const [profile, advertised] of [
    [chrome, true],
    [firefox, false],
  ]) {
    assert.equal(
      profile.tools().some(({ name }) => name === 'browser_dialog'),
      advertised,
    );
  }
  const dialog = { ...input, action: 'watch' };
  assert.deepEqual(chrome.validateCall('browser_dialog', dialog), { tabId: 1, action: 'watch' });
  assert.throws(
    () => firefox.validateCall('browser_dialog', dialog),
    /Handle native JavaScript dialogs in the browser/,
  );
});

test('recording start takes a tab and stop or export takes a recording ID', () => {
  const chrome = capabilityProfile();
  const firefox = capabilityProfile('firefox');
  const id = '00000000-0000-4000-8000-000000000012';
  const record = (input) => chrome.validateCall('browser_record', input);
  const start = { action: 'start', tabId: 7, format: 'gif', region: { x: 0, y: 0, width: 20, height: 20 } };
  assert.equal(record(start), start);
  for (const input of [{ action: 'start' }, { ...start, recordingId: id }])
    assert.throws(() => record(input), /tab ID/);
  assert.throws(() => record({ action: 'export' }), /recording ID/);
  assert.throws(() => record({ action: 'stop', recordingId: id, tabId: 7 }), /recording ID/);
  assert.deepEqual(record({ action: 'stop', recordingId: id }), { action: 'stop', recordingId: id });
  assert.deepEqual(record({ action: 'export', recordingId: id }), { action: 'export', recordingId: id });
  assert.throws(() => firefox.validateCall('browser_record', start), /Clip recording is unavailable in Firefox/);
});

test('shortcut save, edit and run require their own arguments and valid recipe steps', () => {
  const firefox = capabilityProfile('firefox');
  const id = '00000000-0000-4000-8000-000000000012';
  const shortcut = (input) => firefox.validateCall('browser_shortcuts', input);
  const recipe = (step) => ({ url: 'https://fixture.test/', steps: [{ path: '/', ...step }] });
  const save = { action: 'save', name: 'Test' };
  for (const input of [
    { action: 'list', shortcutId: id },
    { ...save, shortcutId: id },
  ]) {
    assert.throws(() => shortcut(input), /"shortcutId" does not apply/);
  }
  assert.throws(() => shortcut({ action: 'edit' }), /requires "shortcutId"/);
  for (const input of [{ ...save }, { ...save, name: undefined, prompt: 'text' }])
    assert.throws(() => shortcut(input), /Provide a name|Invalid name/);
  assert.throws(() => shortcut({ ...save, prompt: 'text', recipe: recipe({ action: 'navigate' }) }), /either a prompt/);
  assert.throws(() => shortcut({ action: 'edit', shortcutId: id }), /name or content/);
  assert.throws(() => shortcut({ action: 'list', name: 'name' }), /"name" does not apply/);
  assert.throws(() => shortcut({ action: 'list', tabId: 7 }), /"tabId" does not apply/);
  assert.throws(() => shortcut({ ...save, recipe: recipe({ action: 'click', role: 'button' }) }), /role and label/);
  assert.throws(() => shortcut({ ...save, recipe: recipe({ action: 'click' }) }), /role and label/);
  assert.throws(
    () => shortcut({ ...save, recipe: recipe({ action: 'select', role: 'combobox', label: 'Mode' }) }),
    /option label/,
  );
  for (const step of [{ action: 'navigate' }, { action: 'select', role: 'combobox', label: 'Mode', option: 'Auto' }]) {
    const input = { ...save, recipe: recipe(step) };
    assert.equal(shortcut(input), input);
  }
  assert.deepEqual(shortcut({ ...save, prompt: 'Test' }), { ...save, prompt: 'Test' });
  assert.deepEqual(shortcut({ action: 'run', shortcutId: id, tabId: 7, values: { 1: 'new' } }), {
    action: 'run',
    shortcutId: id,
    tabId: 7,
    values: { 1: 'new' },
  });
});

test('each platform advertises the registry minus its unavailable tools', () => {
  const registry = tools.map(({ name }) => name);
  for (const platform of platformNames) {
    const profile = capabilityProfile(platform);
    const unavailable = Object.keys(profile.unavailableTools ?? {});
    const advertised = profile.tools().map(({ name }) => name);
    assert.deepEqual(
      advertised,
      registry.filter((name) => !unavailable.includes(name)),
      platform,
    );
    assert.deepEqual(
      unavailable.filter((name) => !registry.includes(name)),
      [],
      `${platform} names only registered tools`,
    );
  }
});

test('platform exclusions and overrides stay consistent with the advertised catalogue', () => {
  const firefox = capabilityProfile('firefox');
  const advertised = new Set(firefox.tools().map(({ name }) => name));
  for (const name of Object.keys(firefox.unavailableTools)) assert.equal(advertised.has(name), false, name);
  for (const name of Object.keys(firefox.toolOverrides)) assert.equal(advertised.has(name), true, name);
  const batchNames = (platform) => {
    const tool = capabilityProfile(platform)
      .tools()
      .find(({ name }) => name === 'browser_batch');
    return tool.inputSchema.properties.steps.items.properties.name.enum;
  };
  assert.deepEqual(
    batchNames('firefox'),
    batchNames('chrome').filter((name) => advertised.has(name)),
  );
});

test('MCP-only tools name registered tools', () => {
  const registered = new Set(tools.map(({ name }) => name));
  for (const name of mcpOnlyTools) assert.equal(registered.has(name), true, name);
});

test('browser targets name only the platforms with capability profiles', () => {
  const targetPlatforms = [...new Set(Object.values(browserTargets).map(({ platform }) => platform))];
  assert.deepEqual([...platformNames].sort(), targetPlatforms.sort());
});
