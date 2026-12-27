import assert from 'node:assert/strict';
import test from 'node:test';
import { maxAttachmentBytes } from '../../../../src/protocol/limits.js';
import { childRef, controllerFixture, origin, otherOrigin, owner, ref, tabId } from './fixture.mjs';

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

function chooserPage(browser) {
  const original = browser.runInPage;
  const operations = [];
  browser.runInPage = async (id, documentId, input) => {
    if (input.kind === 'inspect') {
      operations.push(input);
      return { role: 'button', label: 'Choose file', signature: 'same' };
    }
    if (input.kind === 'pointer-point') {
      operations.push(input);
      return { x: 4, y: 5 };
    }
    if (input.kind === 'upload-chooser') {
      operations.push(input);
      return { dispatched: true, observed: 'The file input reflects the selected attachments.' };
    }
    return original(id, documentId, input);
  };
  return operations;
}

async function uploadFixture(t, ports = {}, { install = uploadPage, ...options } = {}) {
  const fixture = await controllerFixture(t, ports, options);
  const operations = install(fixture.browser);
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

test('a file drop asks to drop on the element and leaves no upload step for a saved workflow', async (t) => {
  const steps = [];
  const { upload, approve, operations } = await uploadFixture(t, {}, { onOperation: (step) => steps.push(step) });
  const staged = [{ name: 'notes.txt', mimeType: 'text/plain', data: 'Zml4dHVyZQ==' }];
  const dropping = upload({ paths: ['/files/notes.txt'], drop: true }, staged);
  const review = await approve();
  assert.equal(review.description, 'Drop notes.txt on button “Choose file”');
  assert.equal((await dropping).dispatched, true);
  assert.deepEqual(
    operations.map(({ kind, drop }) => [kind, drop]),
    [
      ['inspect', true],
      ['act', true],
    ],
  );
  assert.deepEqual(operations[1].files, staged);
  assert.deepEqual(steps, [], 'a workflow can only replay an upload into a file input');
  const uploading = upload({ paths: ['/files/notes.txt'] }, staged);
  await approve();
  await uploading;
  assert.deepEqual(
    steps.map(({ action }) => action),
    ['upload'],
  );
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

test('a chooser upload clicks the approved control and files the input its chooser opened', async (t) => {
  const staged = [{ name: 'notes.txt', mimeType: 'text/plain', data: 'Zml4dHVyZQ==' }];
  let request;
  const nativeInput = {
    async upload(input) {
      request = input;
      assert.deepEqual(await input.start(true), { x: 4, y: 5 });
      return input.setFiles({ token: 'chooser-token', mode: 'selectSingle' });
    },
  };
  const { upload, approve, operations } = await uploadFixture(t, { nativeInput }, { install: chooserPage });
  const uploading = upload({ paths: ['/files/notes.txt'], chooser: true }, staged);
  await approve();
  assert.deepEqual(await uploading, {
    tabId,
    action: 'upload',
    dispatched: true,
    observed: 'The file input reflects the selected attachments.',
  });
  const [inspect, ...rest] = operations;
  assert.equal(inspect.kind, 'inspect');
  assert.equal(inspect.chooser, true, 'the page inspects a chooser control as such');
  const points = rest.filter(({ kind }) => kind === 'pointer-point');
  assert.deepEqual(
    points.map(({ reveal }) => reveal),
    [true],
    'the native click resolves the control point',
  );
  for (const point of points) {
    assert.equal(point.ref, ref);
    assert.equal(point.signature, 'same');
    assert.equal(point.forAct, true);
    assert.equal(point.frameLocal, false);
  }
  const setFiles = rest.at(-1);
  assert.equal(setFiles.kind, 'upload-chooser');
  assert.equal(setFiles.chooserToken, 'chooser-token');
  assert.equal(setFiles.detached, false);
  assert.equal(request.childFrame, false);
  assert.deepEqual(setFiles.files, staged, 'the chooser input receives the approved bytes');
  assert.equal(typeof request.check, 'function');
});

async function checkFrameChooser(t, frameOrigin) {
  const geometry = [];
  const reads = [];
  const nativeInput = {
    async upload(request) {
      assert.equal(request.childFrame, true);
      await request.check();
      const point = await request.start(true);
      return { ...(await request.setFiles({ token: 'frame-token', mode: 'selectSingle' })), point };
    },
  };
  const { controller, call, approve, child } = await controllerFixture(t, {
    nativeInput,
    browser: {
      runInPage: async (_id, documentId, operation) => {
        reads.push({ documentId, ...operation });
        if (operation.kind === 'snapshot') {
          return {
            title: documentId,
            omitted: false,
            elements: [{ ref: documentId === 'root' ? ref : childRef, role: 'textbox', label: 'Fixture' }],
          };
        }
        if (operation.kind === 'inspect') return { role: 'button', label: 'Choose file', signature: 'same' };
        if (operation.kind === 'pointer-point') return { x: 4, y: 5 };
        return { dispatched: true };
      },
      frameGeometry: async (_id, documentId, operation) => {
        geometry.push({ documentId, ...operation });
        return operation.kind === 'parent-index' ? { index: 0 } : { x: 14, y: 15 };
      },
    },
  });
  child.url = frameOrigin + '/child';
  await call('browser_snapshot');
  await controller.attachFiles(tabId, origin, [{ name: 'notes.txt', mimeType: 'text/plain', data: 'Zml4dHVyZQ==' }]);
  const { files } = await call('browser_list_attachments');
  const uploading = call('browser_upload', { ref: childRef, fileIds: [files[0].id], chooser: true });
  await approve();
  assert.deepEqual(await uploading, { tabId, action: 'upload', dispatched: true, point: { x: 14, y: 15 } });
  const point = reads.find(({ kind }) => kind === 'pointer-point');
  assert.equal(point.documentId, child.documentId, 'resolve the point in the embedded document');
  assert.equal(point.frameLocal, true);
  const setFiles = reads.find(({ kind }) => kind === 'upload-chooser');
  assert.equal(setFiles.documentId, child.documentId);
  assert.equal(setFiles.chooserToken, 'frame-token');
  assert.deepEqual(
    geometry,
    [
      { documentId: child.documentId, kind: 'parent-index', origin: frameOrigin },
      { documentId: 'root', kind: 'owner-point', origin, index: 0, point: { x: 4, y: 5 } },
    ],
    'map the frame point onto the shared parent document',
  );
  assert.equal(geometry.length, 2, 'frame sharing checks do not add geometry probes');
}

test('a chooser upload in a shared cross-origin frame maps its point through the parent document', (t) =>
  checkFrameChooser(t, otherOrigin));

test('a same-origin child chooser clicks at the mapped point and fills the child input', (t) =>
  checkFrameChooser(t, origin));

test('a dialog during a chooser click is returned without claiming that files were attached', async (t) => {
  const staged = [{ name: 'notes.txt', mimeType: 'text/plain', data: 'Zml4dHVyZQ==' }];
  const nativeInput = { upload: async () => ({ dispatched: 'queued', requiresDialog: true }) };
  const { upload, approve, panel } = await uploadFixture(t, { nativeInput }, { install: chooserPage });
  const uploading = upload({ paths: ['/files/notes.txt'], chooser: true }, staged);
  await approve();
  assert.deepEqual(await uploading, { tabId, action: 'upload', dispatched: 'queued', requiresDialog: true });
  assert.doesNotMatch(JSON.stringify(panel().activity), /Attached files/);
});

test('a chooser upload needs the native chooser port before asking', async (t) => {
  const staged = [{ name: 'notes.txt', mimeType: 'text/plain', data: 'Zml4dHVyZQ==' }];
  const { upload, operations } = await uploadFixture(t, {}, { install: chooserPage });
  await assert.rejects(upload({ paths: ['/files/notes.txt'], chooser: true }, staged), {
    message: 'This browser cannot attach files through a page control. Upload to the file input directly.',
  });
  assert.deepEqual(
    operations.map(({ kind }) => kind),
    ['inspect'],
    'no click is dispatched',
  );
});

test('a screenshot upload needs a capture port', async (t) => {
  const { upload, operations } = await uploadFixture(t);
  await assert.rejects(upload({ screenshot: true }), {
    message: 'Screenshot uploads need tab capture, which this browser does not offer yet.',
  });
  assert.deepEqual(operations, []);
});

test('each upload step of a batch takes its own local files from the staged list', async (t) => {
  const { controller, approve, operations } = await uploadFixture(t);
  const staged = [
    { name: 'notes.txt', mimeType: 'text/plain', data: 'Zml4dHVyZQ==' },
    { name: 'photo.png', mimeType: 'image/png', data: '' },
  ];
  const step = (path) => ({ name: 'browser_upload', arguments: { tabId, ref, paths: [path] } });
  const steps = [step('/files/notes.txt'), step('/files/photo.png')];
  const running = controller.call(owner, 'browser_batch', { args: { steps }, upload: staged });
  await approve();
  await approve();
  assert.equal((await running).complete, true);
  const sent = operations.filter(({ files }) => files?.[0].data !== undefined);
  assert.deepEqual(
    sent.map(({ files }) => files),
    staged.map((file) => [file]),
  );
});
