import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { panelRequest } from '../../panel-request.mjs';
import {
  concurrentDownloadContent,
  downloadContent,
  pageDownloadContent,
  reportDownloadContent,
  scriptDownloadContent,
} from '../fixtures.mjs';
import { firefoxPdfPath } from '../firefox-pdf.mjs';
import { assertOutcome, assertToolError, elementRef, mainFrame } from './helpers.mjs';

const chooserUnavailable = 'Argument "chooser" is unavailable in this browser.';

async function readSaved(receipt, mimeType) {
  assert.ok(Number.isInteger(receipt.downloadId));
  assert.equal(receipt.complete, true);
  assert.equal(receipt.mimeType, mimeType);
  assert.ok(isAbsolute(receipt.path), 'The receipt must contain an absolute path.');
  assert.equal(receipt.filename, basename(receipt.path));
  const bytes = await readFile(receipt.path);
  assert.equal(receipt.bytes, bytes.length);
  return bytes;
}

async function checkDownloads({ mcp }, { tabId, url }) {
  const args = { tabId, url };
  const first = await assertOutcome(mcp, { name: 'browser_download', args }, async (receipt) =>
    assert.equal((await readSaved(receipt, 'text/plain')).toString(), downloadContent),
  );
  await assertOutcome(mcp, { name: 'browser_download', args }, async (receipt) => {
    assert.notEqual(receipt.path, first.path, 'A same-name download must return the uniquified path.');
    assert.equal((await readSaved(receipt, 'text/plain')).toString(), downloadContent);
    assert.equal((await readSaved(first, 'text/plain')).toString(), downloadContent);
  });
}

async function clickDownload(session, tabId, { label, content, gesture }) {
  const ref = elementRef(await mainFrame(session, tabId), label);
  const args = { tabId, ref, ...(gesture && { gesture }) };
  await assertOutcome(session.mcp, { name: 'browser_click', args }, async (receipt) => {
    assert.equal(receipt.dispatched, true, 'The download click was not dispatched.');
    assert.ok(receipt.download, 'The click receipt did not include the page-started download.');
    assert.equal((await readSaved(receipt.download, 'text/plain')).toString(), content);
  });
}

async function checkConcurrentDownloads(session, tabId) {
  const ref = elementRef(await mainFrame(session, tabId), 'Download two files');
  const { mcp } = session;
  const { download } = await assertOutcome(mcp, { name: 'browser_click', args: { tabId, ref } }, (receipt) => {
    const evidence = `Competing downloads must not report one file as the outcome: ${JSON.stringify(receipt)}`;
    assert.equal(receipt.download?.uncertain, true, evidence);
    assert.equal(receipt.download.downloadIds.length, 2, 'Report every download started by the action.');
  });
  const contents = [];
  for (const downloadId of download.downloadIds) {
    await assertOutcome(
      mcp,
      { name: 'browser_wait', args: { tabId, until: 'download_complete', downloadId } },
      async (receipt) => {
        assert.equal(receipt.downloadId, downloadId);
        contents.push((await readSaved(receipt, 'text/plain')).toString());
      },
    );
  }
  assert.deepEqual(contents.sort(), [pageDownloadContent, concurrentDownloadContent].sort());
}

async function checkPageDownloads(session) {
  const { tabId } = await session.openFixture('/page-download');
  await clickDownload(session, tabId, { label: 'Download fixture file', content: pageDownloadContent });
  // A control without a link destination still starts a download.
  await clickDownload(session, tabId, { label: 'Download fixture script', content: scriptDownloadContent });
  await clickDownload(session, tabId, { label: 'Export fixture report', content: reportDownloadContent });
  // The native pointer gesture must produce the same download receipt.
  await clickDownload(session, tabId, {
    label: 'Download fixture file',
    content: pageDownloadContent,
    gesture: 'click',
  });
  await checkConcurrentDownloads(session, tabId);
}

async function checkPdf({ browser, mcp, scratch }, tabId) {
  await assertOutcome(mcp, { name: 'browser_pdf', args: { tabId } }, async (receipt) => {
    if (browser === 'firefox') {
      assert.equal(receipt.status, 'saved');
      assert.equal(receipt.saved, true);
    }
    assert.equal(receipt.complete, true);
    assert.equal(receipt.mimeType, 'application/pdf');
    const bytes =
      browser === 'firefox' ? await readFile(firefoxPdfPath(scratch)) : await readSaved(receipt, 'application/pdf');
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    assert.ok(bytes.subarray(-32).toString().includes('%%EOF'), 'Expected a complete PDF.');
  });
}

async function readUpload(page) {
  return page.evaluate(`(async () => {
    const [file] = document.querySelector('input[type=file]').files;
    return { name: file.name, mimeType: file.type, text: await file.text() };
  })()`);
}

async function checkLocalUpload(session, { tabId, page }) {
  const name = 'local-fixture.txt';
  const path = join(session.scratch, name);
  await writeFile(path, downloadContent);
  const ref = elementRef(await mainFrame(session, tabId), 'Fixture upload');
  const args = { tabId, ref, paths: [path] };
  await assertOutcome(session.mcp, { name: 'browser_upload', args }, async () => {
    assert.deepEqual(await readUpload(page), { name, mimeType: 'text/plain', text: downloadContent });
  });
}

async function checkAttachment(session, { tabId, page }) {
  const { mcp, panel, fixture } = session;
  const name = 'attached-fixture.txt';
  const mimeType = 'text/plain';
  const data = Buffer.from(downloadContent).toString('base64');
  await panelRequest(panel.evaluate, 'attachments', {
    tabId,
    origin: new URL(fixture.url('/')).origin,
    files: [{ name, mimeType, data }],
  });
  const { files } = await assertOutcome(mcp, { name: 'browser_list_attachments', args: { tabId } }, (receipt) => {
    assert.equal(receipt.files.length, 1);
    const { id, ...rest } = receipt.files[0];
    assert.deepEqual(rest, { name, mimeType });
    assert.match(
      id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      'the attachment has a generated id',
    );
  });
  const ref = elementRef(await mainFrame(session, tabId), 'Fixture upload');
  await assertOutcome(mcp, { name: 'browser_upload', args: { tabId, ref, fileIds: [files[0].id] } }, async () => {
    assert.deepEqual(await readUpload(page), { name, mimeType, text: downloadContent });
  });
}

async function checkArtifact(session, { tabId, page, url }) {
  const { mcp } = session;
  const saved = await assertOutcome(mcp, { name: 'browser_download', args: { tabId, url } }, (receipt) => {
    assert.ok(receipt.fileId, 'A completed download returns an artifact ID.');
    assert.equal(receipt.filename, basename(receipt.path));
    assert.equal(receipt.bytes, Buffer.byteLength(downloadContent));
    return receipt;
  });
  await assertOutcome(mcp, { name: 'browser_artifact', args: { action: 'list' } }, ({ artifacts }) => {
    const artifact = artifacts.find(({ id }) => id === saved.fileId);
    assert.ok(artifact, 'The artifact list contains the completed download.');
    assert.deepEqual(
      { name: artifact.name, bytes: artifact.bytes, source: artifact.source, state: artifact.state },
      { name: saved.filename, bytes: saved.bytes, source: 'download', state: 'complete' },
    );
  });
  await assertOutcome(mcp, { name: 'browser_artifact', args: { action: 'read', fileId: saved.fileId } }, ({ text }) => {
    assert.equal(text, downloadContent);
  });
  const ref = elementRef(await mainFrame(session, tabId), 'Fixture upload');
  for (const source of [{ fileIds: [saved.fileId] }, { paths: [saved.path] }]) {
    await assertOutcome(mcp, { name: 'browser_upload', args: { tabId, ref, ...source } }, async () => {
      assert.deepEqual(await readUpload(page), { name: saved.filename, mimeType: 'text/plain', text: downloadContent });
    });
  }
}

async function checkArtifactFormats(session, { tabId, url }) {
  const { mcp } = session;
  const saved = await assertOutcome(mcp, { name: 'browser_download', args: { tabId, url } }, (receipt) => receipt);
  await assertOutcome(
    mcp,
    { name: 'browser_artifact', args: { action: 'read', fileId: saved.fileId, format: 'csv' } },
    ({ text }) => assert.equal(text, 'name,size\nalpha,2\nbeta,1'),
  );
  await assertOutcome(
    mcp,
    { name: 'browser_artifact', args: { action: 'read', fileId: saved.fileId, format: 'markdown', maxChars: 1000 } },
    ({ text }) => assert.equal(text, '| name | size |\n| --- | --- |\n| alpha | 2 |\n| beta | 1 |'),
  );
}

async function stageChooserFile({ panel, fixture, mcp }, tabId) {
  const file = { name: 'chooser-fixture.txt', mimeType: 'text/plain', text: 'Chooser fixture bytes' };
  await panelRequest(panel.evaluate, 'attachments', {
    tabId,
    origin: new URL(fixture.url('/')).origin,
    files: [{ name: file.name, mimeType: file.mimeType, data: Buffer.from(file.text).toString('base64') }],
  });
  const { files } = await mcp.call('browser_list_attachments', { tabId });
  return { ...file, id: files[0].id };
}

async function checkChooserControl({ mcp, page, waitFor }, { args, output, file, connected }) {
  await assertOutcome(mcp, { name: 'browser_upload', args }, async () => {
    const read = () =>
      page.evaluate(`(() => {
        const output = document.querySelector(${JSON.stringify(output)});
        return { text: output.textContent, ...output.dataset };
      })()`);
    await waitFor(async () => (await read()).text !== 'none', 'the page to read the chosen file');
    assert.deepEqual(await read(), {
      text: `${file.name}:${file.text}`,
      input: 'yes',
      change: 'yes',
      connected: String(connected),
    });
  });
}

async function checkChooserUpload(session, { tabId, page }) {
  const { browser, mcp, waitFor } = session;
  const file = await stageChooserFile(session, tabId);
  const frame = await mainFrame(session, tabId);
  const argsFor = (label) => ({ tabId, ref: elementRef(frame, label), fileIds: [file.id], chooser: true });
  if (browser !== 'chrome') {
    const reply = await mcp.callRaw('browser_upload', argsFor('Fixture chooser'));
    assertToolError(reply, chooserUnavailable);
    assert.deepEqual(reply.structuredContent, { code: 'UNSUPPORTED_CAPABILITY', retryable: false });
    return;
  }
  const hidden = { args: argsFor('Fixture chooser'), output: '#chosen', file, connected: true };
  await checkChooserControl({ mcp, page, waitFor }, hidden);
  const detached = { args: argsFor('Detached chooser'), output: '#chosen-detached', file, connected: false };
  await checkChooserControl({ mcp, page, waitFor }, detached);
}

async function checkFileDrop(session, { tabId, page }) {
  const { mcp, waitFor, scratch } = session;
  const file = await stageChooserFile(session, tabId);
  const localPath = join(scratch, 'dropped-fixture.md');
  await writeFile(localPath, 'Dropped path bytes');
  const frame = await mainFrame(session, tabId);
  const zoneText = () => page.evaluate("document.querySelector('#zone-files').textContent");
  const drop = (label, source) => ({
    name: 'browser_upload',
    args: { tabId, ref: elementRef(frame, label), drop: true, ...source },
  });
  await assertOutcome(mcp, drop('Inert zone', { fileIds: [file.id] }), async (receipt) => {
    assert.equal(receipt.dispatched, true);
    assert.equal(receipt.accepted, false);
    assert.equal(await zoneText(), 'none', 'An area that never accepts the drag receives no drop.');
  });
  const expected = [
    [{ fileIds: [file.id] }, `true|${file.name}:${file.mimeType}:${file.text}`],
    [{ paths: [localPath] }, 'true|dropped-fixture.md:text/markdown:Dropped path bytes'],
  ];
  for (const [source, text] of expected) {
    await assertOutcome(mcp, drop('File zone', source), async (receipt) => {
      assert.equal(receipt.accepted, true);
      await waitFor(async () => (await zoneText()) === text, 'the page to read the dropped file');
    });
  }
}

export const coverageFiles = {
  id: 'coverage-files',
  title:
    'Exercise fixture attachment, upload, collision-safe download, page-started and concurrent downloads and PDF export',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  pdfPicker: true,
  async run(session) {
    const tab = await session.openFixture('/tool-input');
    await checkLocalUpload(session, tab);
    await checkAttachment(session, tab);
    await checkChooserUpload(session, tab);
    await checkFileDrop(session, tab);
    const { tabId, page } = tab;
    await session.mcp.call('browser_tab', { tabId, action: 'focus' });
    const ref = elementRef(await mainFrame(session, tabId), 'Fixture upload');
    await assertOutcome(session.mcp, { name: 'browser_upload', args: { tabId, ref, screenshot: true } }, async () => {
      const image = await page.evaluate(`(() => {
        const [file] = document.querySelector('input[type=file]').files;
        return {type:file.type,size:file.size};
      })()`);
      assert.ok(['image/jpeg', 'image/png'].includes(image.type));
      assert.ok(image.size > 0);
    });
    await checkDownloads(session, { tabId: tab.tabId, url: session.fixture.url('/fixture-download.txt') });
    await checkArtifact(session, { ...tab, url: session.fixture.url('/fixture-download.txt') });
    await checkArtifactFormats(session, { tabId: tab.tabId, url: session.fixture.url('/fixture-results.json') });
    await checkPdf(session, tab.tabId);
    await checkPageDownloads(session);
  },
};
