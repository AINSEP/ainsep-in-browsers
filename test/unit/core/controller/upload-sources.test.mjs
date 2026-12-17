import assert from 'node:assert/strict';
import test from 'node:test';
import { maxAttachmentBytes } from '../../../../src/protocol/limits.js';
import { controllerFixture, origin, owner, ref, tabId } from './fixture.mjs';

function uploadPage(browser) {
  const original = browser.runInPage;
  const operations = [];
  browser.runInPage = async (id, documentId, input) => {
    if (input.kind === 'inspect') {
      operations.push(input);
      return { role: 'button', label: 'Choose file', signature: 'same' };
    }
    if (input.kind === 'act') {
      operations.push(input);
      return { dispatched: true };
    }
    return original(id, documentId, input);
  };
  return operations;
}

async function uploadFixture(t, ports = {}) {
  const fixture = await controllerFixture(t, ports);
  const operations = uploadPage(fixture.browser);
  await fixture.call('browser_snapshot');
  const upload = (args, staged) =>
    fixture.controller.call(owner, 'browser_upload', { args: { tabId, ref, ...args }, upload: staged });
  return { ...fixture, operations, upload };
}

test('files the companion read from local paths reach the file input after approval', async (t) => {
  const { upload, approve, operations } = await uploadFixture(t);
  const staged = [
    { name: 'notes.txt', mimeType: 'text/plain', data: 'Zml4dHVyZQ==' },
    { name: 'photo.png', mimeType: 'image/png', data: '' },
  ];
  const uploading = upload({ paths: ['/files/notes.txt', '/files/photo.png'] }, staged);
  const review = await approve();
  assert.equal(review.description, 'Attach notes.txt, photo.png to button “Choose file”');
  assert.equal(review.preview, undefined, 'local files have no image preview');
  assert.deepEqual(await uploading, { tabId, action: 'upload', dispatched: true });
  const [inspect, act] = operations;
  assert.deepEqual(
    inspect.files,
    staged.map(({ name, mimeType }) => ({ name, mimeType })),
    'the page validates names and types before approval',
  );
  assert.deepEqual(act.files, staged, 'the approved action carries the file bytes');
});

test('a path upload without the matching staged files fails before the page is touched', async (t) => {
  const { upload, operations } = await uploadFixture(t);
  const error = { message: 'The companion did not deliver the files. Try again.' };
  await assert.rejects(upload({ paths: ['/files/notes.txt'] }), error, 'no staged files');
  await assert.rejects(
    upload({ paths: ['/files/a.txt', '/files/b.txt'] }, [{ name: 'a.txt' }]),
    error,
    'too few files',
  );
  assert.deepEqual(operations, []);
});

test('uploaded artifact IDs share the aggregate attachment limit', async (t) => {
  const { upload, operations, controller, share } = await uploadFixture(t);
  const half = Math.floor(maxAttachmentBytes / 2) + 1;
  const file = (name) => ({
    name,
    mimeType: 'application/octet-stream',
    data: Buffer.alloc(half).toString('base64'),
  });
  await controller.attachFiles(tabId, origin, [file('first.bin')]);
  await share({ tabId: 8 });
  await controller.attachFiles(8, origin, [file('second.bin')]);
  const ids = (await controller.call(owner, 'browser_artifact', { args: { action: 'list' } })).artifacts.map(
    ({ id }) => id,
  );
  assert.equal(ids.length, 2);
  await assert.rejects(upload({ fileIds: ids }), { message: 'Attachments must total at most 6 MiB.' });
  assert.deepEqual(operations, [], 'the oversized selection never reaches the page');
});

test('a screenshot of the shared viewport is attached with a preview in the approval', async (t) => {
  const captures = [];
  let mimeType = 'image/jpeg';
  const capture = {
    async screenshot(target) {
      captures.push(target);
      return { mimeType, data: 'AAAA', width: 10, height: 10 };
    },
  };
  const { upload, approve, operations, state, root } = await uploadFixture(t, { capture });
  state.now = 1_234;
  const uploading = upload({ screenshot: true });
  const review = await approve();
  assert.equal(review.description, 'Attach screenshot-1234.jpg to button “Choose file”');
  assert.equal(review.preview, 'data:image/jpeg;base64,AAAA', 'the approval shows the image to be attached');
  assert.equal((await uploading).dispatched, true);
  assert.deepEqual(captures, [
    { tabId, origin, documentId: root.documentId, signal: undefined, imageBytes: maxAttachmentBytes },
  ]);
  assert.deepEqual(operations.at(-1).files, [{ name: 'screenshot-1234.jpg', mimeType: 'image/jpeg', data: 'AAAA' }]);
  mimeType = 'image/png';
  const png = upload({ screenshot: true });
  const pngReview = await approve();
  assert.equal(pngReview.preview, 'data:image/png;base64,AAAA');
  assert.deepEqual(await png, { tabId, action: 'upload', dispatched: true });
  assert.deepEqual(
    operations.at(-1).files,
    [{ name: 'screenshot-1234.png', mimeType: 'image/png', data: 'AAAA' }],
    'a PNG attachment keeps its extension, MIME type, and bytes',
  );
});

test('a screenshot upload needs a capture port', async (t) => {
  const { upload, operations } = await uploadFixture(t);
  await assert.rejects(upload({ screenshot: true }), {
    message: 'Screenshot uploads need tab capture, which this browser does not offer yet.',
  });
  assert.deepEqual(operations, []);
});
