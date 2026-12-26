import assert from 'node:assert/strict';
import test from 'node:test';
import english from '../../../src/core/locales/en.json' with { type: 'json' };
import { toolStepKey, toolStepKeys } from '../../../src/core/tool-steps.js';
import { tools } from '../../../src/protocol/tools.js';

test('every tool has a plain sidebar phrase of its own that needs no values', () => {
  assert.deepEqual(Object.keys(toolStepKeys).sort(), tools.map(({ name }) => name).sort());
  for (const { name } of tools) {
    const phrase = english[toolStepKey(name)];
    assert.equal(typeof phrase, 'string', name);
    assert.doesNotMatch(phrase, /[_{]|^browser /iu, name);
  }
});

test('a tool the sidebar does not know still gets a phrase instead of its name', () => {
  assert.equal(toolStepKey('browser_invented'), 'stepOther');
  assert.equal(toolStepKey('toString'), 'stepOther');
  assert.equal(typeof english.stepOther, 'string');
});
