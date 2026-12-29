import assert from 'node:assert/strict';
import test from 'node:test';
import { createFirefoxExports } from '../../../src/firefox/exports.js';

const origin = 'https://fixture.test';
const scope = { tabId: 7, documentId: 'fixture-document', origin };
const frame = { frameId: 0, documentId: scope.documentId, documentLifecycle: 'active', url: origin + '/' };

function fixture(t, { status = 'saved', front = scope.tabId, frames = [frame] } = {}) {
  const steps = [];
  const api = {
    tabs: {
      update: t.mock.fn(async (tabId, change) => {
        steps.push(['activate', tabId, change]);
        return { id: tabId, windowId: 2 };
      }),
      query: t.mock.fn(async (query) => {
        steps.push(['query', query]);
        return front === null ? [] : [{ id: front }];
      }),
      saveAsPDF: t.mock.fn(async (settings) => {
        steps.push(['save', settings]);
        return status;
      }),
    },
    windows: {
      update: t.mock.fn(async (windowId, change) => steps.push(['focus', windowId, change])),
    },
  };
  const getFrames = t.mock.fn(async () => frames);
  return { files: createFirefoxExports(api, { getFrames }), steps, getFrames };
}

test('Firefox brings the shared tab to the front and saves it through the PDF dialog', async (t) => {
  const { files, steps, getFrames } = fixture(t);
  assert.deepEqual(await files.exportPdf(scope), {
    saved: true,
    complete: true,
    mimeType: 'application/pdf',
    status: 'saved',
    observed: 'Firefox asked the user where to save the PDF in a file dialog and reported the dialog result.',
  });
  assert.deepEqual(steps, [
    ['activate', 7, { active: true }],
    ['focus', 2, { focused: true }],
    ['query', { active: true, lastFocusedWindow: true }],
    ['save', { toFileName: 'ainsep-page.pdf', showBackgroundColors: true }],
  ]);
  assert.equal(getFrames.mock.callCount(), 2, 'the document is verified before activation and before saving');
});

test('Firefox reports a replaced, cancelled or unsaved PDF dialog result', async (t) => {
  for (const [status, saved] of [
    ['replaced', true],
    ['canceled', false],
    ['not_saved', false],
  ]) {
    const { files } = fixture(t, { status });
    const receipt = await files.exportPdf(scope);
    assert.deepEqual([receipt.saved, receipt.complete, receipt.status], [saved, saved, status]);
  }
});

test('Firefox refuses to save a PDF of another tab or a changed document', async (t) => {
  for (const front of [99, null]) {
    const { files, steps } = fixture(t, { front });
    await assert.rejects(files.exportPdf(scope), /could not bring the shared tab to the front/);
    assert.ok(!steps.some(([step]) => step === 'save'));
  }
  const changed = fixture(t, { frames: [{ ...frame, documentId: 'other-document' }] });
  await assert.rejects(changed.files.exportPdf(scope), /shared page changed/);
  assert.deepEqual(changed.steps, []);
});

test('stopping a PDF call stops waiting for an open dialog', async (t) => {
  const abort = new AbortController();
  const { files, steps } = fixture(t, { status: new Promise(() => {}) });
  const saving = files.exportPdf({ ...scope, signal: abort.signal });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(steps.at(-1)[0], 'save');
  abort.abort(new Error('Closed'));
  await assert.rejects(saving, /Closed/);
});

test('Firefox saves a generated text file through the download port with the logical MIME type', async () => {
  const text = 'one,two';
  const bytes = new TextEncoder().encode(text);
  const api = {
    downloads: {
      async download({ url, filename }) {
        assert.equal(filename, 'report.csv');
        const response = await fetch(url);
        assert.equal(response.headers.get('content-type'), 'text/csv');
        assert.equal(await response.text(), text);
        return 42;
      },
      search: async () => [{ state: 'complete', filename: '/downloads/report.csv', fileSize: bytes.length }],
    },
  };
  const { saveGenerated } = createFirefoxExports(api, { getFrames: async () => [frame] });
  assert.deepEqual(
    await saveGenerated(
      scope,
      { chunks: [bytes], bytes: bytes.length },
      { filename: 'report.csv', mimeType: 'text/csv' },
    ),
    {
      downloadId: 42,
      filename: 'report.csv',
      path: '/downloads/report.csv',
      mimeType: 'text/csv',
      bytes: bytes.length,
      complete: true,
      fileId: null,
    },
  );
});
