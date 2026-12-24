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
      const clipboardData = { getData: () => held.text, setData: (_type, text) => { held.text = text; } };
      field.dispatchEvent(Object.assign(new Event(command, { cancelable: true }), { clipboardData }));
    },
  };
}

test('local download blobs require the extension sender, valid bytes, and one of four slots', async (t) => {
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
  const ids = Array.from({ length: 5 }, (_, index) => fixtureId.replace(/f$/, String(index)));
  globalThis.chrome = { runtime: { id: ownId, onMessage: { addListener: (value) => listeners.push(value) } } };
  t.after(() => {
    ids.forEach((id) => message({ id, operation: 'revoke' }));
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  });
  await import(downloads.href);
  function message(fields = {}, sender = { id: ownId }) {
    const command = { type: 'ainsep-local-file', id: fixtureId, operation: 'create', mimeType: 'application/pdf',
      data: btoa('%PDF-fixture'), ...fields };
    let result;
    for (const listener of listeners) listener(command, sender, (response) => { result = response; });
    return result;
  }

  assert.equal(message({ type: 'other' }), undefined);
  const [downloadListener, clipListener] = listeners;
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
  assert.match(message({ mimeType: 'text/plain' }).error, /unsupported size or format/);
  assert.match(message({ data: '' }).error, /unsupported size or format/);
  assert.match(message({ data: {} }).error, /unsupported size or format/);
  assert.match(message({ data: '*****' }).error, /could not decode/);

  const clipboard = { operation: 'paste' };
  assert.deepEqual(message(clipboard), { text: 'Copied text' });
  assert.deepEqual(message({ ...clipboard, operation: 'copy', text: 'One\r\nTwo' }), { text: 'One\r\nTwo' });
  assert.equal(page.held.text, 'One\r\nTwo', 'the text keeps its line endings');
  page.held.allowed = false;
  assert.deepEqual(message(clipboard), { error: 'Chrome did not allow access to the clipboard.' });
  assert.equal(page.held.fields, 0, 'no command leaves its field behind');
  assert.equal(message(clipboard, { id: 'another-extension' }), undefined);
  assert.equal(message(clipboard, { id: ownId, tab: { id: 7 } }), undefined);
  assert.equal(message({ ...clipboard, id: 'not-a-uuid' }), undefined);

  const limit = 8 * 1024 * 1024;
  const boundary = (length) => Buffer.alloc(length).toString('base64');
  const atLimit = message({ data: boundary(limit), mimeType: 'application/octet-stream' });
  assert.equal((await (await fetch(atLimit.url)).blob()).size, limit);
  message({ operation: 'revoke' });
  for (const length of [limit + 1, limit + 2]) {
    assert.deepEqual(message({ data: boundary(length) }), { error: 'The local download has an unsupported size or format.' });
  }

  const { url } = message({ id: ids[0] });
  const response = await fetch(url);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.equal(await response.text(), '%PDF-fixture');
  assert.match(message({ id: ids[0] }).error, /Finish an existing local download/);
  for (const id of ids.slice(1, 4)) assert.match(message({ id, mimeType: 'application/octet-stream' }).url, /^blob:/);
  assert.match(message({ id: ids[4] }).error, /Finish an existing local download/);
  assert.deepEqual(message({ id: ids[0], operation: 'revoke' }), {});
  await assert.rejects(fetch(url), TypeError);
  const { url: expiring } = message({ id: ids[4] });
  assert.match(expiring, /^blob:/, 'revocation frees the slot');
  t.mock.timers.tick(120_000);
  await assert.rejects(fetch(expiring), TypeError, 'expiry revokes a blob even without a download event');
  assert.deepEqual(message({ id: ids[4], operation: 'revoke' }), {}, 'revocation is idempotent after expiry');
});
