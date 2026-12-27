import assert from 'node:assert/strict';
import test from 'node:test';
import { developerEvent, loggingNotification } from '../../../src/protocol/developer-events.js';

const subscriptionId = '12345678-1234-4234-9234-123456789012';
const generation = '00000000-0000-4000-8000-000000000000';
const base = { type: 'developer-event', subscriptionId, generation, tabId: 7, sequence: 2 };

test('developer event validation rejects unexpected types and normalizes worker and logpoint metadata', () => {
  assert.equal(developerEvent(undefined), undefined);
  assert.equal(developerEvent({ ...base, tabId: 0 }), undefined);
  assert.equal(developerEvent({ ...base, tabId: 1.25 }), undefined);
  assert.equal(developerEvent({ ...base, sequence: 0 }), undefined);
  assert.equal(developerEvent({ ...base, generation: 'bad' }), undefined);
  assert.equal(developerEvent({ ...base, subscriptionId: 'wrong' }), undefined);
  assert.equal(developerEvent(base), undefined);
  assert.equal(developerEvent({ ...base, entry: { source: 'unknown', level: 'log', text: '' } }), undefined);
  assert.equal(developerEvent({ ...base, entry: { source: 'page', level: 'unknown', text: '' } }), undefined);
  assert.equal(developerEvent({ ...base, entry: { source: 'page', level: 'log', text: 2 } }), undefined);
  assert.equal(developerEvent({ ...base, gap: true, after: 2 }), undefined);
  assert.equal(developerEvent({ ...base, gap: true, after: -1 }), undefined);
  const worker = developerEvent({
    ...base,
    entry: {
      source: 'service_worker',
      level: 'warning',
      text: 'cached',
      workerId: generation,
      url: 'https://fixture.test/worker.js',
      line: 5,
      exception: true,
      rawArgs: ['must stay private'],
    },
  });
  assert.equal(worker.entry.attribution, 'shared-worker');
  assert.equal(worker.entry.workerId, generation);
  assert.equal(worker.entry.line, 5);
  assert.ok(!Object.hasOwn(worker.entry, 'rawArgs'));
  const logpoint = developerEvent({
    ...base,
    entry: { source: 'logpoint', text: 'point', level: 'debug', logpointId: generation },
  });
  assert.equal(logpoint.entry.logpointId, generation);
  const { params } = loggingNotification(logpoint, { browser: 'chrome', profile: 'fixture' });
  assert.equal(params.level, 'debug');
  assert.equal(params.data.profile, 'fixture');
  assert.equal(params.data.untrustedPageContent, true);
});
