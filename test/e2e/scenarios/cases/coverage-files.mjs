import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { panelRequest } from '../../panel-request.mjs';
import { downloadContent, pageDownloadContent, reportDownloadContent, scriptDownloadContent } from '../fixtures.mjs';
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

async function clickDownload(session, tabId, { label, content, gesture }) {
  const ref = elementRef(await mainFrame(session, tabId), label);
  const args = { tabId, ref, ...(gesture && { gesture }) };
  await assertOutcome(session.mcp, { name: 'browser_click', args }, async (receipt) => {
    assert.equal(receipt.dispatched, true, 'The download click was not dispatched.');
    assert.ok(receipt.download, 'The click receipt did not include the page-started download.');
    assert.equal((await readSaved(receipt.download)).toString(), content);
  });
}

async function checkConcurrentDownloads(session, tabId) {
  const ref = elementRef(await mainFrame(session, tabId), 'Download two files');
  await assertOutcome(session.mcp, { name: 'browser_click', args: { tabId, ref } }, (receipt) => {
    const evidence = `Competing downloads must not report one file as the outcome: ${JSON.stringify(receipt)}`;
    assert.equal(receipt.download?.uncertain, true, evidence);
    assert.equal(receipt.download.downloadIds.length, 2, 'Report every download started by the action.');
  });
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

export const coverageFiles = {
  id: 'coverage-files',
  title:
    'Exercise fixture attachment, upload, collision-safe download, page-started and concurrent downloads and PDF export',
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
    await checkPdf(session, tab.tabId);
    await checkPageDownloads(session);
  },
};
