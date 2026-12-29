import assert from 'node:assert/strict';
import test from 'node:test';
import { checkActionFields } from '../../../src/protocol/action-fields.js';
import { toolFailures } from '../../../src/protocol/errors.js';
import { validateCall } from '../../../src/protocol/tools.js';
import { applySchemaOverrides } from '../../../src/protocol/schema-overrides.js';
import { validateToolArguments } from '../../../src/protocol/tool-arguments.js';
import { body } from '../../../src/protocol/tool-schemas.js';

test('number schemas enforce finite values and inclusive and exclusive bounds on fractions', () => {
  const schema = body({ value: { type: 'number', minimum: 0.25, maximum: 2.5, exclusiveMinimum: 0.5 } }, ['value']);
  for (const value of [0.75, 2.5]) validateToolArguments({ value }, schema);
  for (const value of ['1.5', null, NaN, Infinity, -Infinity, 0, 0.5, 2.51]) {
    assert.throws(() => validateToolArguments({ value }, schema), { message: 'Invalid value.' });
  }
  const inclusive = body({ value: { type: 'number', minimum: 0.25 } });
  validateToolArguments({ value: 0.25 }, inclusive);
});

test('integer enums are enforced alongside normal integer validation', () => {
  const schema = body({ value: { type: 'integer', enum: [1, 3] } });
  for (const value of [1, 3]) validateToolArguments({ value }, schema);
  assert.throws(() => validateToolArguments({ value: 2 }, schema), { message: 'Invalid value.' });
});

test('browser_find accepts a Unicode pattern at its advertised character limit', () => {
  const pattern = '🌲'.repeat(20_000);
  assert.deepEqual(validateCall('browser_find', { tabId: 1, pattern }), { tabId: 1, pattern });
  assert.throws(() => validateCall('browser_find', { tabId: 1, pattern: `${pattern}x` }), /Invalid pattern/);
});

test('string minimum lengths also count code points', () => {
  const schema = body({ text: { type: 'string', minLength: 2 } });
  validateToolArguments({ text: '🌲x' }, schema);
  assert.throws(() => validateToolArguments({ text: '🌲' }, schema), /Invalid text/);
});

test('property overrides remove required keys and reject hidden keys even in an open object', () => {
  const inner = { type: 'object', properties: { hidden: { type: 'boolean' } }, additionalProperties: true };
  const schema = body({ inner, hidden: { type: 'boolean' }, kept: { type: 'string' } }, ['hidden']);
  const effective = applySchemaOverrides(schema, {
    hideProperties: ['hidden'],
    properties: { inner: { hideProperties: ['hidden'] }, absent: {} },
  });
  assert.deepEqual(effective.required, []);
  assert.deepEqual(Object.keys(effective.properties), ['inner', 'kept']);
  assert.deepEqual(schema.required, ['hidden']);
  validateToolArguments({ inner: { other: true } }, effective);
  assert.throws(() => validateToolArguments({ inner: { hidden: false } }, effective), {
    failure: toolFailures.unsupportedCapability,
  });
});

test('action variants accept only their required and optional own arguments', () => {
  const variants = { get: { optional: ['windowId'] }, set: { required: ['name'] }, stop: {} };
  checkActionFields({ action: 'get', windowId: 1 }, variants);
  checkActionFields({ action: 'set', name: 'New name' }, variants);
  checkActionFields({ action: 'stop' }, variants);
  for (const [input, message] of [
    [{ action: 'constructor' }, 'Unknown action "constructor".'],
    [{ action: 'set' }, 'Action "set" requires "name".'],
    [{ action: 'stop', windowId: 1 }, 'Argument "windowId" does not apply to action "stop".'],
  ]) {
    assert.throws(() => checkActionFields(input, variants), { message, failure: toolFailures.invalidCombination });
  }
});

test('download-start waits require their own watch and exclude other targets', () => {
  const watchId = '00000000-0000-4000-8000-000000000001';
  assert.throws(() => validateCall('browser_wait', { tabId: 1, until: 'download_started' }), /only a watchId/u);
  assert.throws(
    () => validateCall('browser_wait', { tabId: 1, until: 'download_started', watchId, query: 'report' }),
    /only a watchId/u,
  );
  assert.throws(
    () => validateCall('browser_wait', { tabId: 1, until: 'present', watchId, query: 'report' }),
    /only for download_started/u,
  );
});
