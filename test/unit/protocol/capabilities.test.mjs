import assert from 'node:assert/strict';
import test from 'node:test';
import { browserPlatform, capabilityProfile, platformTools } from '../../../src/protocol/capabilities.js';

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
  assert.throws(
    () => firefox.validateCall('browser_dialog', { ...input, action: 'watch' }),
    /Handle native JavaScript dialogs in the browser/,
  );
});
