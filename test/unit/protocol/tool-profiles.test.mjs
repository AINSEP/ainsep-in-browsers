import assert from 'node:assert/strict';
import test from 'node:test';
import { platformTools, validatePlatformCall } from '../../../src/protocol/capabilities.js';
import { toolFailures } from '../../../src/protocol/errors.js';
import { compileToolProfile } from '../../../src/protocol/tool-profiles.js';
import { validateCall } from '../../../src/protocol/tools.js';

const tabId = 7;
const ref = '00000000-0000-4000-8000-000000000000:1';
const batch = (name, args) => ({ steps: [{ name, arguments: args }] });

test('Firefox rejects the hidden upload argument even when it is false or undefined', () => {
  const upload = { tabId, ref, screenshot: true };
  for (const chooser of [true, false, undefined]) {
    const args = { ...upload, chooser };
    if (chooser !== undefined) assert.equal(validatePlatformCall('chrome', 'browser_upload', args), args);
    assert.throws(() => validatePlatformCall('firefox', 'browser_upload', args), {
      message: 'Argument "chooser" is unavailable in this browser.',
      failure: toolFailures.unsupportedCapability,
    });
  }
  assert.equal(validatePlatformCall('firefox', 'browser_upload', upload), upload);
  assert.throws(() => validatePlatformCall('firefox', 'browser_record', {}), {
    failure: toolFailures.unsupportedCapability,
  });
  assert.throws(() => validatePlatformCall('firefox', 'constructor', {}), /Unknown Ainsep tool/);
});

test('editing a discovery result cannot alter later discovery or validation', () => {
  for (const platform of ['chrome', 'firefox']) {
    const getTool = () => platformTools(platform).find(({ name }) => name === 'browser_press');
    const discovery = getTool();
    discovery.inputSchema.properties.key.enum.length = 0;
    discovery.inputSchema.required.push('invented');
    const args = { tabId, ref, key: 'Enter' };
    assert.notDeepEqual(getTool(), discovery);
    assert.equal(validatePlatformCall(platform, 'browser_press', args), args);
  }
});

test('overrides remove actions, enum members and nested fields in discovery and calls', () => {
  const profile = compileToolProfile({
    unavailableTools: { browser_hover: 'Hover is unavailable.' },
    toolOverrides: {
      browser_history: {
        schema: { properties: { action: { hideEnum: ['list_tasks', 'search_history', 'search_bookmarks'] } } },
      },
      browser_press: { schema: { properties: { key: { hideEnum: ['Enter'] } }, hideProperties: ['shift'] } },
      browser_extract: {
        schema: {
          properties: { fields: { items: { hideProperties: ['match'] } } },
        },
      },
    },
  });
  const properties = (name) => profile.tools().find((tool) => tool.name === name).inputSchema.properties;
  assert.deepEqual(properties('browser_history').action.enum, []);
  assert.ok(!properties('browser_press').key.enum.includes('Enter'));
  assert.ok(!Object.hasOwn(properties('browser_extract').fields.items.properties, 'match'));
  assert.ok(!properties('browser_batch').steps.items.properties.name.enum.includes('browser_hover'));
  assert.throws(() => profile.validateCall('browser_hover', {}), /Hover is unavailable/);

  const history = { action: 'list_tasks' };
  const press = { tabId, ref, key: 'Enter' };
  const extract = { tabId, fields: [{ name: 'body', kind: 'text', match: 'hello' }] };
  for (const [name, args, message] of [
    ['browser_history', history, 'Invalid action.'],
    ['browser_press', press, 'Invalid key.'],
    [
      'browser_press',
      { ...press, key: 'ArrowLeft', shift: true, native: true },
      'Argument "shift" is unavailable in this browser.',
    ],
    ['browser_extract', extract, 'Argument "match" is unavailable in this browser.'],
  ]) {
    assert.equal(validateCall(name, args), args);
    assert.throws(() => profile.validateCall(name, args), { message });
    assert.throws(() => profile.validateCall('browser_batch', batch(name, args)), { message });
  }
  assert.throws(() => profile.validateCall('browser_batch', batch('browser_hover', { tabId, ref })), /Invalid steps/);
  const valid = batch('browser_extract', { tabId, fields: [{ name: 'body', kind: 'text' }] });
  assert.equal(profile.validateCall('browser_batch', valid), valid);
});

test('a custom profile may omit the batch tool altogether', () => {
  const profile = compileToolProfile({ unavailableTools: { browser_batch: 'Batch is unavailable.' } });
  assert.ok(!profile.tools().some(({ name }) => name === 'browser_batch'));
  assert.throws(() => profile.validateCall('browser_batch', {}), /Batch is unavailable/);
});
