import assert from 'node:assert/strict';
import test from 'node:test';

const downloads = new URL('../../../src/chrome/offscreen/downloads.js', import.meta.url);
const ownId = 'fixture-extension';
const fixtureId = '00000000-0000-4000-8000-00000000000f';

// A document whose editing commands exchange text with one held clipboard, as Chrome does for the offscreen page.
function clipboardDocument() {
  const held = { text: 'Copied text', allowed: true, fields: 0 };
  let field;
  return {
    held,
    body: { append: () => { held.fields++; } },
    createElement() {
      field = Object.assign(new EventTarget(), { select() {}, remove: () => { held.fields--; } });
      return field;
    },
    execCommand(command) {
      if (!held.allowed) return;
      if (command === 'copy' && !field.value) return;
      const clipboardData = { getData: () => held.text, setData: (_type, text) => { held.text = text; } };
      field.dispatchEvent(Object.assign(new Event(command, { cancelable: true }), { clipboardData }));
    },
  };
}

test('local download blobs require the extension sender and valid bytes, and queue past four files', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previous = globalThis.chrome;
  const page = clipboardDocument();
  globalThis.document = page;
  globalThis.MediaRecorder = class {};
  globalThis.createImageBitmap = async () => { throw new Error('Malformed frame.'); };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.MediaRecorder;
    delete globalThis.createImageBitmap;
  });
  const listeners = [];
  const ids = Array.from({ length: 6 }, (_, index) => fixtureId.replace(/f$/, String(index)));
  globalThis.chrome = {
    runtime: { id: ownId, onMessage: { addListener: (value) => listeners.push(value) } },
  };
  t.after(() => {
    ids.forEach((id) => message({ id, operation: 'revoke' }));
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  });
  await import(downloads.href);
  function message(fields = {}, sender = { id: ownId }) {
    const command = { type: 'ainsep-local-file', id: fixtureId, operation: 'start', mimeType: 'application/pdf',
      bytes: '%PDF-fixture'.length, ...fields };
    let result;
    for (const listener of listeners) listener(command, sender, (response) => { result = response; });
    return result;
  }

  assert.equal(message({ type: 'other' }), undefined);
  const [, downloadListener, clipListener] = listeners;
  for (const listener of listeners) assert.equal(listener(null, { id: ownId }, assert.fail), undefined);
  async function encode(fields) {
    const reply = Promise.withResolvers();
    const command = { type: 'ainsep-clip-encoder', id: fixtureId, ...fields };
    assert.equal(downloadListener(command, { id: ownId }, assert.fail), undefined);
    assert.equal(clipListener(command, { id: ownId }, reply.resolve), true);
    return reply.promise;
  }
  assert.deepEqual(await encode({ operation: 'start', input: { format: 'gif' } }), {});
  assert.match((await encode({ operation: 'add', frame: { data: btoa('frame'), mimeType: 'image/jpeg' } })).error, /Malformed frame/);
  assert.match((await encode({ operation: 'finish' })).error, /No recording frames/);
  assert.deepEqual(await encode({ operation: 'discard' }), {});
  assert.equal(message({}, { id: 'another-extension' }), undefined);
  assert.equal(message({}, { id: ownId, tab: { id: 7 } }), undefined);
  assert.equal(message({ id: 'bad' }), undefined);
  const clip = { type: 'ainsep-clip-encoder', id: fixtureId, operation: 'start', input: { format: 'gif' } };
  assert.equal(clipListener(clip, { id: 'another-extension' }, assert.fail), undefined);
  assert.equal(clipListener(clip, { id: ownId, tab: { id: 7 } }, assert.fail), undefined);
  assert.equal(clipListener({ ...clip, id: 'bad' }, { id: ownId }, assert.fail), undefined);
  assert.equal(message({ operation: 'other' }), undefined);
  for (const fields of [{ mimeType: null }, { mimeType: '' }, { bytes: 1.5 }, { bytes: 0 }]) {
    assert.match(message(fields).error, /unsupported size or format/);
  }
  const append = (data, id = fixtureId) => message({ id, operation: 'append', data });
  const finish = (id = fixtureId) => message({ id, operation: 'finish' });
  assert.match(append(btoa('no start')).error, /unsupported size or format/);
  assert.deepEqual(message(), {});
  assert.match(finish().error, /unsupported size or format/);
  for (const data of ['', {}, ' '.repeat(32), '    ']) {
    assert.match(append(data).error, /unsupported size or format/);
  }
  assert.match(append('*****').error, /could not decode/);
  message({ operation: 'revoke' });

  const clipboard = { operation: 'paste' };
  assert.deepEqual(message(clipboard), { text: 'Copied text' });
  assert.deepEqual(message({ ...clipboard, operation: 'copy', text: 'One\r\nTwo' }), { text: 'One\r\nTwo' });
  assert.equal(page.held.text, 'One\r\nTwo', 'the text keeps its line endings');
  assert.deepEqual(message({ ...clipboard, operation: 'copy', text: '' }), { text: '' });
  assert.equal(page.held.text, '', 'the previous clipboard text is cleared');
  page.held.allowed = false;
  assert.deepEqual(message(clipboard), { error: 'Chrome did not allow access to the clipboard.' });
  assert.equal(page.held.fields, 0, 'no command leaves its field behind');
  assert.equal(message(clipboard, { id: 'another-extension' }), undefined);
  assert.equal(message(clipboard, { id: ownId, tab: { id: 7 } }), undefined);
  assert.equal(message({ ...clipboard, id: 'not-a-uuid' }), undefined);

  // Larger than one extension message, assembled from the runtime-sized chunks.
  const limit = 9 * 1024 * 1024;
  const startFile = (id, mimeType = 'application/pdf', text = '%PDF-fixture') => {
    assert.deepEqual(message({ id, mimeType, bytes: text.length }), {});
    assert.deepEqual(append(btoa(text.slice(0, 5)), id), {});
    assert.deepEqual(append(btoa(text.slice(5)), id), {});
    return finish(id).url;
  };
  assert.deepEqual(message({ bytes: limit, mimeType: 'application/octet-stream' }), {});
  const chunk = Buffer.alloc(256 * 1024).toString('base64');
  for (let written = 0; written < limit; written += 256 * 1024) assert.deepEqual(append(chunk), {});
  const atLimit = finish();
  assert.equal((await (await fetch(atLimit.url)).blob()).size, limit);
  assert.match(append(btoa('x')).error, /unsupported size or format/, 'finished files are immutable');
  message({ operation: 'revoke' });
  assert.deepEqual(message({ bytes: 1 }), {});
  assert.match(append(btoa('ab')).error, /unsupported size or format/, 'the decoded byte count must fit');
  message({ operation: 'revoke' });

  const url = startFile(ids[0]);
  const response = await fetch(url);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.equal(await response.text(), '%PDF-fixture');
  assert.match(message({ id: ids[0] }).error, /Finish an existing local download/);
  for (const id of ids.slice(1, 4)) assert.deepEqual(message({ id }), {}, 'pending files use the existing slots');
  const answered = [];
  for (const id of ids.slice(4)) {
    const command = { type: 'ainsep-local-file', id, operation: 'start', mimeType: 'application/pdf', bytes: 1 };
    assert.equal(downloadListener(command, { id: ownId }, (reply) => answered.push([id, reply])), true);
  }
  await new Promise(setImmediate);
  assert.deepEqual(answered, [], 'a fifth and sixth file wait for a slot');
  assert.deepEqual(message({ id: ids[0], operation: 'revoke' }), {});
  await assert.rejects(fetch(url), TypeError);
  await new Promise(setImmediate);
  assert.deepEqual(answered, [[ids[4], {}]], 'the first to wait gets the freed slot');
  assert.deepEqual(message({ id: ids[4], operation: 'revoke' }), {});
  await new Promise(setImmediate);
  assert.deepEqual(answered, [[ids[4], {}], [ids[5], {}]]);
  assert.deepEqual(message({ id: ids[5], operation: 'revoke' }), {});
  const json = '{"count":42}';
  const expiring = startFile(ids[4], 'application/json', json);
  const report = await fetch(expiring);
  assert.equal(report.headers.get('content-type'), 'application/json');
  assert.equal(await report.text(), json);
  t.mock.timers.tick(120_000);
  await assert.rejects(fetch(expiring), TypeError, 'expiry revokes a blob even without a download event');
  assert.deepEqual(message({ bytes: 2 }), {});
  t.mock.timers.tick(100_000);
  assert.deepEqual(append(btoa('a')), {});
  t.mock.timers.tick(100_000);
  assert.deepEqual(append(btoa('b')), {}, 'a transfer that keeps moving outlives one lifetime');
  message({ operation: 'revoke' });
  assert.deepEqual(message({ id: ids[4], operation: 'revoke' }), {}, 'revocation is idempotent after expiry');
  assert.deepEqual(message({ id: ids[1] }), {}, 'a pending file releases its slot on expiry');
});
