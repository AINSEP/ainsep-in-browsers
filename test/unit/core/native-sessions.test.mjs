import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeSessions } from '../../../src/core/native-sessions.js';
import { capabilityProfile } from '../../../src/protocol/capabilities.js';

test('native console event posters are tied to both the owner and the active browser channel', async () => {
  let active = true;
  let postFails = false;
  let lost = 0;
  let emit;
  const messages = [];
  const channel = {
    post(message) {
      if (postFails) throw new Error('closed');
      messages.push(message);
    },
  };
  const controller = {
    connect() {},
    disconnect() {},
    async call(_owner, _name, options) {
      emit = options.emitDeveloper;
      return { tracking: true };
    },
  };
  const sessions = createNativeSessions({
    capabilities: capabilityProfile('chrome'),
    controller,
    isCurrent: () => active,
    lost: () => {
      lost++;
    },
  });
  const owner = 'fixture-owner';
  sessions.receive(channel, { type: 'session-start', owner });
  await sessions.receive(channel, {
    type: 'call',
    id: 'subscription-call',
    owner,
    name: 'browser_console',
    args: { tabId: 7, action: 'subscribe' },
  });
  emit({ tabId: 7, sequence: 1, owner: 'wrong' });
  assert.deepEqual(messages.at(-1), { type: 'developer-event', tabId: 7, sequence: 1, owner });
  active = false;
  emit({ sequence: 2 });
  assert.equal(messages.at(-1).sequence, 1);
  active = true;
  postFails = true;
  emit({ sequence: 3 });
  assert.equal(lost, 1);
  postFails = false;
  sessions.receive(channel, { type: 'session-end', owner });
  emit({ sequence: 4 });
  assert.equal(messages.at(-1).sequence, 1);
});

test('a console subscription inside a batch gets an event poster', async () => {
  const messages = [];
  const emitters = [];
  const controller = {
    connect() {},
    disconnect() {},
    async call(_owner, _name, options) {
      emitters.push(options.emitDeveloper);
      return { complete: true };
    },
  };
  const channel = { post: (message) => messages.push(message) };
  const sessions = createNativeSessions({
    capabilities: capabilityProfile('chrome'),
    controller,
    isCurrent: () => true,
    lost: () => assert.fail('the channel stays open'),
  });
  const owner = 'fixture-owner';
  sessions.receive(channel, { type: 'session-start', owner });
  const steps = [{ name: 'browser_console', arguments: { tabId: 7, action: 'subscribe' } }];
  await sessions.receive(channel, { type: 'call', id: 'batch-call', owner, name: 'browser_batch', args: { steps } });
  emitters[0]({ tabId: 7, sequence: 1 });
  assert.deepEqual(messages.at(-1), { type: 'developer-event', tabId: 7, sequence: 1, owner });
});
