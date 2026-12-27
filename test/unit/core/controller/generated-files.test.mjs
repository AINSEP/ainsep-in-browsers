import assert from 'node:assert/strict';
import test from 'node:test';
import { encodedSize } from '../../../../src/core/bounded-text.js';
import { manageArtifact } from '../../../../src/core/controller/artifacts.js';
import {
  artifactSink,
  presentGenerated,
  presentLog,
  storeGenerated,
} from '../../../../src/core/controller/generated-files.js';
import { createArtifacts } from '../../../../src/core/file-export.js';
import { maxImageBytes } from '../../../../src/protocol/tools.js';

const owner = 'session';
const fileId = '00000000-0000-4000-8000-000000000003';
const tabId = 7;
// A small inline room, so that short results are stored as files.
const maxBytes = 1_100;

function fixture() {
  const context = { artifacts: createArtifacts({ newId: () => fileId }) };
  const read = (range) => manageArtifact(context, owner, { input: { action: 'read', fileId, ...range } });
  return { context, read };
}

test('generated text stays complete when its encoded preview is bounded', () => {
  const { context, read } = fixture();
  const result = 'emoji 🛒, quote ", newline \n'.repeat(5000);
  const received = presentGenerated(context, owner, {
    result,
    filename: 'report',
    maxBytes,
  });
  assert.equal(received.omitted, true);
  assert.ok(result.startsWith(received.preview));
  assert.ok(encodedSize(received) <= maxBytes);
  assert.deepEqual(received.file, {
    fileId,
    filename: 'report.txt',
    mimeType: 'text/plain',
    bytes: Buffer.byteLength(result),
    downloadId: null,
    complete: true,
  });
  let complete = '';
  let offset;
  do {
    const page = read({ offset });
    complete += page.text;
    offset = page.nextOffset;
    assert.equal(page.untrustedPageContent, true);
  } while (offset !== undefined);
  assert.equal(complete, result);
});

test('a summary that uses all available space still returns the complete JSON artifact', () => {
  const { context, read } = fixture();
  const result = { untrustedPageContent: true, items: ['fixture'.repeat(800)] };
  const file = {
    fileId,
    filename: 'report.json',
    mimeType: 'application/json',
    bytes: encodedSize(result),
    downloadId: null,
    complete: true,
  };
  const base = { omitted: true, file, untrustedPageContent: true };
  assert.deepEqual(
    presentGenerated(context, owner, {
      result,
      filename: 'report',
      maxBytes: encodedSize(base),
      summary: { observed: 'too large'.repeat(100), tabId },
    }),
    base,
  );
  const artifact = read();
  assert.equal(artifact.tabId, tabId);
  assert.equal(artifact.source, 'generated');
  assert.deepEqual(JSON.parse(artifact.text), result);
});

test('masked JPEGs are stored as actual images and returned outside reply metadata', () => {
  const { context, read } = fixture();
  const image = { mimeType: 'image/jpeg', data: '/9j/' };
  const summary = { tabId, regionsMasked: 2 };
  const received = presentGenerated(context, owner, {
    result: { image, untrustedPageContent: true },
    filename: 'capture',
    maxBytes,
    summary,
  });
  assert.deepEqual(received, {
    ...summary,
    omitted: true,
    file: { fileId, filename: 'capture.jpg', mimeType: 'image/jpeg', bytes: 3, downloadId: null, complete: true },
    untrustedPageContent: true,
  });
  assert.deepEqual(read().image, image);
  assert.equal(read().text, undefined);
});

test('a large picture is scaled down to fit unless its bytes are asked for', async () => {
  const { context, read } = fixture();
  const data = Buffer.alloc(maxImageBytes * 2, 124);
  storeGenerated(context, owner, { filename: 'capture.png', mimeType: 'image/png', chunks: [data] });
  const small = { mimeType: 'image/png', data: 'AA==', width: 10, height: 20 };
  context.capture = {
    fitFile: async (file, budget) => {
      assert.deepEqual([file.bytes.byteLength, budget], [data.byteLength, maxImageBytes]);
      return small;
    },
  };
  const scaled = await read();
  assert.deepEqual(scaled.image, { mimeType: 'image/png', data: 'AA==' });
  assert.deepEqual([scaled.scaled, scaled.width, scaled.height], [true, 10, 20]);
  assert.equal(read({ offset: 0 }).encoding, 'base64');
});

test('a large PNG remains recoverable through ordered base64 pages', () => {
  const { context, read } = fixture();
  const data = Buffer.alloc(maxImageBytes, 124);
  storeGenerated(context, owner, { filename: 'capture.png', mimeType: 'image/png', chunks: [data] });
  let base64 = '';
  let offset;
  do {
    const page = read({ offset });
    assert.equal(page.mimeType, 'image/png');
    assert.equal(page.encoding, 'base64');
    assert.equal(page.image, undefined);
    base64 += page.imageData;
    offset = page.nextOffset;
  } while (offset !== undefined);
  assert.deepEqual(Buffer.from(base64, 'base64'), data);

  const image = { mimeType: 'image/png', data: 'AA==' };
  const receipt = presentGenerated(context, owner, {
    result: { image },
    filename: 'capture',
    maxBytes,
  });
  assert.equal(receipt.file.filename, 'capture.png');
  assert.deepEqual(read().image, image);
});

test('generated browser downloads have one readable image artifact with their browser path', () => {
  const { context, read } = fixture();
  const sink = artifactSink(context, owner, { tabId, source: 'generated' });
  const mimeType = 'image/png';
  const filename = 'capture.png';
  const downloadId = 42;
  const id = sink.started({ filename, mimeType, downloadId });
  assert.equal(id, fileId);
  const path = '/downloads/capture.png';
  const data = Uint8Array.of(20, 127, 200);
  sink.completed(id, { chunks: [data], bytes: data.length, mimeType, path, filename, downloadId });
  const image = read();
  assert.equal(image.path, path);
  assert.equal(image.downloadId, downloadId);
  assert.deepEqual(image.image, { mimeType, data: Buffer.from(data).toString('base64') });
  assert.equal(context.artifacts.list(owner).length, 1);
});

test('a log reply with one oversized entry is stored whole and keeps its counts', () => {
  const { context } = fixture();
  const result = { tabId, entries: [{ text: 'x'.repeat(300_000) }], total: 1, truncated: false };
  const received = presentLog(context, owner, { result, filename: 'console' });
  assert.equal(received.omitted, true);
  assert.equal(received.total, 1);
  assert.equal(received.entries, undefined);
  assert.equal(received.file.filename, 'console.json');
  assert.equal(received.file.bytes, Buffer.byteLength(JSON.stringify(result)));
  const small = { tabId, entries: [], total: 0, truncated: false };
  assert.equal(presentLog(context, owner, { result: small, filename: 'console' }), small);
});
