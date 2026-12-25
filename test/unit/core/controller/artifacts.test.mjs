import assert from 'node:assert/strict';
import test from 'node:test';
import { DownloadInterruptedError } from '../../../../src/core/file-export.js';
import { toolFailures } from '../../../../src/protocol/errors.js';
import { controllerFixture, origin, owner, ref, tabId } from './fixture.mjs';

const attachedFile = { name: 'fixture.txt', mimeType: 'text/plain', data: Buffer.from('fixture').toString('base64') };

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

test('selected attachments become session artifacts that can be read and uploaded by ID', async (t) => {
  const { controller, browser, call } = await controllerFixture(t, {}, { reviewActions: false });
  const operations = uploadPage(browser);
  await call('browser_snapshot');
  await controller.attachFiles(tabId, origin, [attachedFile]);
  const artifact = (args) => controller.call(owner, 'browser_artifact', { args });
  const { artifacts } = await artifact({ action: 'list' });
  assert.equal(artifacts.length, 1);
  const [details] = artifacts;
  assert.deepEqual(
    {
      name: details.name,
      mimeType: details.mimeType,
      bytes: details.bytes,
      source: details.source,
      state: details.state,
      tabId: details.tabId,
    },
    { name: 'fixture.txt', mimeType: 'text/plain', bytes: 7, source: 'attachment', state: 'complete', tabId },
  );
  assert.deepEqual(await artifact({ action: 'read', fileId: details.id }), {
    ...details,
    format: 'text',
    offset: 0,
    text: 'fixture',
    untrustedPageContent: true,
  });
  assert.equal((await call('browser_upload', { ref, fileIds: [details.id] })).dispatched, true);
  assert.equal(operations.at(-1).files[0].data, attachedFile.data);
});

test('completed downloads are listed and readable as text, CSV or Markdown', async (t) => {
  const note = 'x'.repeat(1500);
  const rows = JSON.stringify([{ name: 'alpha', note }, { name: 'beta' }]);
  const chunks = [new TextEncoder().encode(rows)];
  const files = {
    download: async (scope) => {
      const fileId = scope.artifact.started({
        filename: 'ainsep-report.json',
        mimeType: 'application/json',
        downloadId: 9,
      });
      scope.artifact.completed(fileId, {
        chunks,
        bytes: chunks[0].length,
        mimeType: 'application/json',
        downloadId: 9,
        path: '/tmp/ainsep-report.json',
        filename: 'ainsep-report.json',
      });
      return {
        downloadId: 9,
        path: '/tmp/ainsep-report.json',
        filename: 'ainsep-report.json',
        bytes: chunks[0].length,
        fileId,
      };
    },
  };
  const { controller, call } = await controllerFixture(t, { files }, { reviewActions: false });
  const receipt = await call('browser_download', { url: origin + '/report' });
  const artifact = (args) => controller.call(owner, 'browser_artifact', { args });
  const { artifacts } = await artifact({ action: 'list' });
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].id, receipt.fileId);
  assert.equal(artifacts[0].path, '/tmp/ainsep-report.json');
  assert.equal(artifacts[0].source, 'download');
  assert.equal((await artifact({ action: 'read', fileId: receipt.fileId })).text, rows);
  assert.equal(
    (await artifact({ action: 'read', fileId: receipt.fileId, format: 'csv' })).text,
    `name,note\nalpha,${note}\nbeta,`,
  );
  assert.equal(
    (await artifact({ action: 'read', fileId: receipt.fileId, format: 'markdown' })).text,
    `| name | note |\n| --- | --- |\n| alpha | ${note} |\n| beta |  |`,
  );
  const first = await artifact({ action: 'read', fileId: receipt.fileId, offset: 0, maxChars: 1000 });
  assert.equal(first.text.length, 1000);
  assert.equal(first.nextOffset, 1000);
  const rest = await artifact({ action: 'read', fileId: receipt.fileId, offset: first.nextOffset, maxChars: 100_000 });
  assert.equal(rest.nextOffset, undefined);
  assert.equal(first.text + rest.text, rows);
});

test('artifact reads bound the encoded reply and continue from nextOffset', async (t) => {
  const text = '\u0000'.repeat(20_000);
  const file = {
    name: 'control.bin',
    mimeType: 'application/octet-stream',
    data: Buffer.from(text, 'utf8').toString('base64'),
  };
  const { controller } = await controllerFixture(t, {}, { reviewActions: false });
  await controller.attachFiles(tabId, origin, [file]);
  const [details] = (await controller.call(owner, 'browser_artifact', { args: { action: 'list' } })).artifacts;
  const read = (args) =>
    controller.call(owner, 'browser_artifact', { args: { action: 'read', fileId: details.id, ...args } });
  const first = await read({ maxChars: 100_000 });
  assert.ok(first.text.length < text.length, 'control characters expand under JSON escaping');
  assert.ok(Buffer.byteLength(JSON.stringify(first.text)) <= 64 * 1024, 'the encoded reply stays bounded');
  assert.equal(first.nextOffset, first.text.length);
  const rest = await read({ offset: first.nextOffset, maxChars: 100_000 });
  assert.equal(rest.nextOffset, undefined);
  assert.equal(first.text + rest.text, text);
});

test('extraction results become artifacts that export as CSV or Markdown', async (t) => {
  const results = {
    fields: { topic: 'Title', links: [{ text: 'Home', path: '/' }] },
    omitted: [],
    omissions: { links: [{ reason: 'hidden', count: 1 }] },
  };
  const { controller, browser } = await controllerFixture(t, {}, { reviewActions: false });
  const original = browser.runInPage;
  browser.runInPage = async (id, documentId, operation) =>
    operation.kind === 'extract' ? results : original(id, documentId, operation);
  const receipt = await controller.call(owner, 'browser_extract', {
    args: { tabId, fields: [{ name: 'topic', kind: 'title' }] },
  });
  const read = (args) =>
    controller.call(owner, 'browser_artifact', { args: { action: 'read', fileId: receipt.fileId, ...args } });
  assert.equal((await read({})).text, JSON.stringify(results));
  assert.equal(
    (await read({ format: 'csv' })).text,
    'field,value\ntopic,Title\nlinks,"[{""text"":""Home"",""path"":""/""}]"',
  );
  assert.equal(
    (await read({ format: 'markdown' })).text,
    '| field | value |\n| --- | --- |\n| topic | Title |\n| links | [{"text":"Home","path":"/"}] |',
  );
});

test('concurrent sessions with identical filenames receive their own artifact bytes', async (t) => {
  const { controller, share } = await controllerFixture(t);
  controller.connect('other', 'Other session');
  await share({ tabId: 8, owner: 'other', panel: 'other' });
  const first = { ...attachedFile, data: Buffer.from('first bytes').toString('base64') };
  const second = { ...attachedFile, data: Buffer.from('second bytes').toString('base64') };
  await controller.attachFiles(tabId, origin, [first]);
  await controller.attachFiles(8, origin, [second]);
  const artifact = (who, args) => controller.call(who, 'browser_artifact', { args });
  const [a] = (await artifact(owner, { action: 'list' })).artifacts;
  const [b] = (await artifact('other', { action: 'list' })).artifacts;
  assert.notEqual(a.id, b.id, 'the same filename still gets a separate portable ID');
  assert.equal(a.name, b.name);
  assert.equal((await artifact(owner, { action: 'read', fileId: a.id })).text, 'first bytes');
  assert.equal((await artifact('other', { action: 'read', fileId: b.id })).text, 'second bytes');
  await assert.rejects(artifact(owner, { action: 'read', fileId: b.id }), /is not available in this session/);
  await assert.rejects(artifact('other', { action: 'read', fileId: a.id }), {
    message: `Artifact ${a.id} is not available in this session.`,
    failure: { code: 'ARTIFACT_NOT_FOUND', retryable: false },
  });
});

test('artifact reads report unfinished, cancelled, uncertain and failed exports precisely', async (t) => {
  const pending = [];
  const files = {
    download: (scope) => {
      const fileId = scope.artifact.started({
        filename: 'slow.bin',
        mimeType: 'application/octet-stream',
        downloadId: 3,
      });
      pending.push({ fileId, sink: scope.artifact });
      return { downloadId: 3, started: true, fileId };
    },
  };
  const { controller, call } = await controllerFixture(t, { files }, { reviewActions: false });
  const artifact = (args) => controller.call(owner, 'browser_artifact', { args });
  const started = await call('browser_download', { url: origin + '/slow', startOnly: true });
  const { artifacts } = await artifact({ action: 'list' });
  assert.equal(artifacts[0].state, 'pending');
  await assert.rejects(artifact({ action: 'read', fileId: started.fileId }), /is still being saved/);
  const failures = [
    [new DownloadInterruptedError(3), /was cancelled or interrupted and has no content/],
    [Object.assign(new Error('late'), { failure: toolFailures.timeout }), /may not have completed/],
    [Object.assign(new Error('aborted'), { name: 'AbortError' }), /may not have completed/],
    [new Error('disk full'), /could not be saved/],
  ];
  for (const [error, message] of [...failures, [undefined, /could not be saved/]]) {
    pending[0].sink.failed(pending[0].fileId, error);
    await assert.rejects(artifact({ action: 'read', fileId: started.fileId }), message, error?.message);
  }
  await assert.rejects(
    artifact({ action: 'read', fileId: '00000000-0000-4000-8000-000000000099' }),
    /is not available in this session/,
  );
});

test('a completion receipt without path, filename or download ID keeps the started metadata', async (t) => {
  const files = {
    exportPdf: async (scope) => {
      const fileId = scope.artifact.started({
        filename: 'ainsep-page.pdf',
        mimeType: 'application/pdf',
        downloadId: 12,
      });
      scope.artifact.completed(fileId, {
        chunks: [new TextEncoder().encode('%PDF-')],
        bytes: 5,
        mimeType: 'application/pdf',
      });
      return { saved: true, status: 'saved', fileId };
    },
  };
  const { controller, call } = await controllerFixture(t, { files }, { reviewActions: false });
  const receipt = await call('browser_pdf');
  const { artifacts } = await controller.call(owner, 'browser_artifact', { args: { action: 'list' } });
  assert.equal(artifacts[0].id, receipt.fileId);
  assert.equal(artifacts[0].name, 'ainsep-page.pdf');
  assert.equal(artifacts[0].downloadId, 12);
  assert.equal(artifacts[0].path, undefined);
});

test('replacing a selection or releasing its tab drops attachment artifacts', async (t) => {
  const files = {
    download: (scope) => {
      const fileId = scope.artifact.started({ filename: 'saved.txt', mimeType: 'text/plain', downloadId: 4 });
      scope.artifact.completed(fileId, {
        chunks: [new TextEncoder().encode('saved')],
        bytes: 5,
        mimeType: 'text/plain',
        filename: 'saved.txt',
      });
      return { downloadId: 4, filename: 'saved.txt', bytes: 5, fileId };
    },
  };
  const { controller, call, share } = await controllerFixture(t, { files }, { reviewActions: false });
  const ids = async () =>
    (await controller.call(owner, 'browser_artifact', { args: { action: 'list' } })).artifacts.map(({ id }) => id);
  await controller.attachFiles(tabId, origin, [attachedFile]);
  const [first] = await ids();
  await controller.attachFiles(tabId, origin, [{ ...attachedFile, name: 'next.txt' }]);
  const replaced = await ids();
  assert.equal(replaced.length, 1);
  assert.notEqual(replaced[0], first, 'the replaced attachment is gone');
  const download = await call('browser_download', { url: origin + '/file' });
  await share({ tabId: 8, owner, panel: owner });
  await controller.attachFiles(8, origin, [attachedFile]);
  const other = (await ids()).find((id) => id !== download.fileId && id !== replaced[0]);
  controller.release(tabId);
  const remaining = await ids();
  assert.ok(remaining.includes(download.fileId), 'a completed download outlives its tab');
  assert.ok(remaining.includes(other), 'another tab keeps its attachment');
  assert.ok(!remaining.includes(replaced[0]), 'a released tab drops its attachments');
  controller.disconnect(owner);
  controller.connect(owner, 'Fixture sidebar');
  assert.deepEqual(await ids(), [], 'disconnecting drops the remaining artifacts');
});
