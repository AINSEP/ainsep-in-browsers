import assert from 'node:assert/strict';
import test from 'node:test';
import { recordStep } from '../../../../src/core/controller/workflow-step.js';

const action = {
  tabId: 7,
  action: 'press',
  entry: { frameId: 0 },
  target: { role: 'button', label: 'Save' },
  url: new URL('https://fixture.test/form?step=1#end'),
  args: {},
  result: { dispatched: true },
};
const step = {
  tabId: 7,
  origin: 'https://fixture.test',
  action: 'press',
  path: '/form?step=1#end',
  role: 'button',
  label: 'Save',
  option: undefined,
};

test('only a delivered action is recorded', () => {
  const steps = [];
  recordStep({ onOperation: (recorded) => steps.push(recorded) }, { ...action, result: { dispatched: false } });
  recordStep({ onOperation: (recorded) => steps.push(recorded) }, action);
  assert.deepEqual(steps, [step]);
});

test('a step keeps the inputs a replay passes back and marks a target inside a frame', () => {
  const steps = [];
  const args = { key: 'Tab', native: true, text: 'never saved' };
  const context = { onOperation: (recorded) => steps.push(recorded) };
  recordStep(context, { ...action, entry: { frameId: 3 }, args });
  assert.deepEqual(steps, [{ ...step, framed: true, input: { key: 'Tab', native: true } }]);
});
