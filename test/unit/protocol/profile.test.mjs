import assert from 'node:assert/strict';
import test from 'node:test';
import { hostNameWithAlias, profileNativeHostName, validateProfileAlias } from '../../../src/protocol/profile.js';

test('aliases preserve the default connection and support the full allowed length', () => {
  const longest = `a${'0'.repeat(22)}_`;
  assert.equal(validateProfileAlias(), '', 'the omitted alias selects the default connection');
  assert.equal(validateProfileAlias(longest), longest, 'a 24-character alias is valid');
  assert.throws(() => validateProfileAlias('default'), /reserved/, 'the reserved alias cannot name a connection');
  assert.throws(
    () => validateProfileAlias(`${longest}0`),
    /1–24 lowercase letters/,
    'a 25-character alias is rejected',
  );
  assert.throws(() => validateProfileAlias(7), /profile alias/, 'numeric aliases are rejected without coercion');
  for (const alias of ['Work', '2work', '_work', 'team-work', ' work']) {
    assert.throws(() => validateProfileAlias(alias), /1–24 lowercase letters/, alias);
  }
});

test('native host names apply an alias to the selected browser host', () => {
  assert.equal(profileNativeHostName(), 'com.ainsep.browser', 'the default Chrome connection uses the base host name');
  assert.equal(profileNativeHostName('work_2'), 'com.ainsep.browser.work_2');
  assert.throws(() => profileNativeHostName('default'), /reserved/);
  assert.equal(
    profileNativeHostName('', 'firefox'),
    'com.ainsep.firefox',
    'an empty Firefox alias uses the base Firefox host name',
  );
  assert.equal(
    profileNativeHostName('work_2', 'firefox'),
    'com.ainsep.firefox.work_2',
    'named Firefox connections use the Firefox host name with an alias suffix',
  );
});

test('the extension and the companion build an aliased host name the same way', () => {
  for (const alias of ['', 'work_2']) {
    assert.equal(
      hostNameWithAlias('com.ainsep.firefox', alias),
      profileNativeHostName(alias, 'firefox'),
      alias || 'the default connection',
    );
  }
  assert.throws(() => hostNameWithAlias('com.ainsep.browser', 'default'), /reserved/);
  assert.throws(() => hostNameWithAlias('com.ainsep.browser', 'Work'), /1–24 lowercase letters/);
});
