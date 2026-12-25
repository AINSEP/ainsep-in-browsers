import assert from 'node:assert/strict';
import test from 'node:test';
import { encodedSize } from '../../../../src/core/bounded-text.js';
import { manageArtifact } from '../../../../src/core/controller/artifacts.js';
import { presentGenerated, storeGenerated } from '../../../../src/core/controller/generated-files.js';
import { createArtifacts } from '../../../../src/core/file-export.js';
import { maxCompoundReceiptBytes } from '../../../../src/protocol/limits.js';
import { maxImageBytes } from '../../../../src/protocol/tools.js';

const owner = 'session';
const fileId = '00000000-0000-4000-8000-000000000003';
const tabId = 7;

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
    maxBytes: maxCompoundReceiptBytes,
  });
  assert.equal(received.omitted, true);
  assert.ok(result.startsWith(received.preview));
  assert.ok(encodedSize(received) <= maxCompoundReceiptBytes);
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
    maxBytes: maxCompoundReceiptBytes,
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
    maxBytes: maxCompoundReceiptBytes,
  });
  assert.equal(receipt.file.filename, 'capture.png');
  assert.deepEqual(read().image, image);
});
