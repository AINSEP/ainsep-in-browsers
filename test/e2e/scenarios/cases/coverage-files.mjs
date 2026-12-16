import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { panelRequest } from '../../panel-request.mjs';
import { downloadContent, downloadResults } from '../fixtures.mjs';
import { firefoxPdfPath } from '../firefox-pdf.mjs';
import { assertOutcome, elementRef, mainFrame } from './helpers.mjs';

async function readSaved(receipt) {
  assert.ok(isAbsolute(receipt.path), 'The receipt must contain an absolute path.');
  assert.equal(receipt.filename, basename(receipt.path));
  const bytes = await readFile(receipt.path);
  assert.equal(receipt.bytes, bytes.length);
  return bytes;
}

async function checkDownloads({ mcp }, { tabId, url }) {
  const args = { tabId, url };
  const first = await assertOutcome(mcp, { name: 'browser_download', args }, async (receipt) =>
    assert.equal((await readSaved(receipt)).toString(), downloadContent),
  );
  await assertOutcome(mcp, { name: 'browser_download', args }, async (receipt) => {
    assert.notEqual(receipt.path, first.path, 'A same-name download must return the uniquified path.');
    assert.equal((await readSaved(receipt)).toString(), downloadContent);
    assert.equal((await readSaved(first)).toString(), downloadContent);
  });
}

async function checkPdf({ browser, mcp, scratch }, tabId) {
  await assertOutcome(mcp, { name: 'browser_pdf', args: { tabId } }, async (receipt) => {
    if (browser === 'firefox') {
      assert.equal(receipt.status, 'saved');
      assert.equal(receipt.saved, true);
    }
    const bytes = browser === 'firefox' ? await readFile(firefoxPdfPath(scratch)) : await readSaved(receipt);
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    assert.ok(bytes.subarray(-32).toString().includes('%%EOF'), 'Expected a complete PDF.');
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
    assert.deepEqual(receipt.files[0], { id: receipt.files[0].id, name, mimeType });
    assert.ok(receipt.files[0].id);
  });
  const ref = elementRef(await mainFrame(session, tabId), 'Fixture upload');
  await assertOutcome(mcp, { name: 'browser_upload', args: { tabId, ref, fileIds: [files[0].id] } }, async () => {
    const value = await page.evaluate(`(async () => {
      const [file] = document.querySelector('input[type=file]').files;
      return { name: file.name, text: await file.text() };
    })()`);
    assert.deepEqual(value, { name, text: downloadContent });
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
  await assertOutcome(mcp, { name: 'browser_upload', args: { tabId, ref, fileIds: [saved.fileId] } }, async () => {
    const value = await page.evaluate(`(async () => {
      const [file] = document.querySelector('input[type=file]').files;
      return { name: file.name, text: await file.text() };
    })()`);
    assert.deepEqual(value, { name: saved.filename, text: downloadContent });
  });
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

export const coverageFiles = {
  id: 'coverage-files',
  title: 'Exercise fixture attachment, upload, collision-safe download and PDF export',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  pdfPicker: true,
  async run(session) {
    const tab = await session.openFixture('/tool-input');
    await checkAttachment(session, tab);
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
  },
};
