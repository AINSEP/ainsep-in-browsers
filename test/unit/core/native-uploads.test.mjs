import assert from 'node:assert/strict';
import test from 'node:test';
import { createUploadStaging } from '../../../src/core/native-uploads.js';

const file = (id, index, extra = {}) => ({
  type: 'upload-file',
  owner: 'agent',
  id,
  index,
  name: `file-${index}.txt`,
  mimeType: 'text/plain',
  ...extra,
});
const chunk = (id, index, data) => ({ type: 'upload-chunk', owner: 'agent', id, index, data });

test('chunks reassemble into the files of their call once', () => {
  const staging = createUploadStaging();
  for (const message of [
    file('call', 0),
    chunk('call', 0, 'Zml4'),
    chunk('call', 0, 'dHVyZQ=='),
    file('call', 1),
    { type: 'call', owner: 'agent', id: 'call' },
    file(7, 0),
  ]) {
    staging.receive(message);
  }
  assert.equal(staging.take(7, 'agent'), undefined, 'non-string IDs cannot stage files');
  assert.deepEqual(staging.take('call', 'agent'), [
    { name: 'file-0.txt', mimeType: 'text/plain', data: 'Zml4dHVyZQ==' },
    { name: 'file-1.txt', mimeType: 'text/plain', data: '' },
  ]);
  assert.equal(staging.take('call', 'agent'), undefined, 'a staged upload is taken only once');
});

test('another owner cannot take or extend an upload', () => {
  const staging = createUploadStaging();
  staging.receive(file('call', 0));
  assert.equal(staging.take('call', 'intruder'), undefined, 'a different owner gets nothing');
  assert.equal(staging.take('call', 'agent'), undefined, 'and the attempt discards the upload');
  for (const message of [file('call', 0), file('call', 1, { owner: 'intruder' }), chunk('call', 0, 'AAAA')]) {
    staging.receive(message);
  }
  assert.equal(staging.take('call', 'agent'), undefined, 'a file from another owner discards the upload');
  staging.receive(file('call', 0));
  staging.receive({ ...chunk('call', 0, 'AAAA'), owner: 'intruder' });
  assert.equal(staging.take('call', 'agent'), undefined, 'a chunk from another owner discards the upload');
});

test('out-of-order or malformed parts discard the upload', () => {
  const staging = createUploadStaging();
  const cases = [
    [file('call', 1)],
    [file('call', 0, { name: 7 })],
    [file('call', 0, { mimeType: null })],
    [file('call', 0), chunk('call', 1, 'AAAA')],
    [file('call', 0), file('call', 1), chunk('call', 0, 'AAAA')],
    [file('call', 0), chunk('call', 0, 7)],
    [chunk('call', 0, 'AAAA')],
  ];
  for (const messages of cases) {
    for (const message of messages) staging.receive(message);
    assert.equal(staging.take('call', 'agent'), undefined, JSON.stringify(messages));
  }
});

test('cancellation, a session end and a reset drop staged files', () => {
  const staging = createUploadStaging();
  staging.receive(file('cancelled', 0));
  staging.drop('cancelled');
  assert.equal(staging.take('cancelled', 'agent'), undefined, 'a cancelled call drops its files');
  staging.receive(file('first', 0));
  staging.receive(file('second', 0));
  staging.receive(file('other', 0, { owner: 'other' }));
  staging.dropOwner('agent');
  assert.equal(staging.take('first', 'agent'), undefined);
  assert.equal(staging.take('second', 'agent'), undefined, 'a session end drops all of its uploads');
  assert.deepEqual(
    staging.take('other', 'other'),
    [{ name: 'file-0.txt', mimeType: 'text/plain', data: '' }],
    'another session keeps its upload',
  );
  staging.receive(file('reset-other', 0, { owner: 'other' }));
  staging.receive(file('reset', 0));
  staging.clear();
  assert.equal(staging.take('reset', 'agent'), undefined, 'a reset drops the current session upload');
  assert.equal(staging.take('reset-other', 'other'), undefined, 'a reset drops other sessions too');
});
