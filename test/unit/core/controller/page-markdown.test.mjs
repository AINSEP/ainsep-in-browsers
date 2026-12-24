import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { controllerFixture, origin, otherOrigin, tabId } from './fixture.mjs';

const paragraph = (text) => [{ tag: 'div' }, text, { end: 'div' }];
const content = (text, page = {}) => ({ title: 'Fixture', source: 'main', tokens: paragraph(text), ...page });

test('Markdown page text joins the main content and the embedded frames', async (t) => {
  const reads = [];
  const { root, child, call, panel } = await controllerFixture(t, {
    browser: {
      async runInPage(id, documentId, operation) {
        reads.push({ id, documentId, operation });
        return content(documentId === root.documentId ? 'Main text' : 'Frame text');
      },
    },
  });
  const text = `Main text\n\n---\n\nEmbedded frame: ${otherOrigin}/\n\nFrame text`;
  assert.deepEqual(await call('browser_page_text', { format: 'markdown' }), {
    tabId,
    title: 'Fixture',
    source: 'main',
    format: 'markdown',
    offset: 0,
    text,
    totalChars: text.length,
    truncated: false,
    untrustedPageContent: true,
  });
  assert.deepEqual(reads, [
    { id: tabId, documentId: root.documentId, operation: { kind: 'read-content', origin, embedded: false } },
    {
      id: tabId,
      documentId: child.documentId,
      operation: { kind: 'read-content', origin: otherOrigin, embedded: true },
    },
  ]);
  assert.deepEqual(panel().approvals, [], 'a read asks for no approval');
});

test('long Markdown continues from the next offset, and a frame without text adds nothing', async (t) => {
  const long = 'a'.repeat(1500);
  const { root, call } = await controllerFixture(t, {
    browser: { runInPage: async (_id, documentId) => content(documentId === root.documentId ? long : ' ') },
  });
  const read = (args) => call('browser_page_text', { format: 'markdown', maxChars: 1000, ...args });
  const first = await read();
  assert.deepEqual([first.text.length, first.nextOffset, first.truncated], [1000, 1000, true]);
  const last = await read({ offset: first.nextOffset });
  assert.deepEqual([last.text.length, last.offset, last.truncated], [500, 1000, false]);
  assert.equal(last.totalChars, long.length);
});

test('frames that fail or stall are counted, and the page is still read', async (t) => {
  const { state, root, child, timers, call } = await controllerFixture(t, {
    browser: {
      async runInPage(_id, documentId) {
        if (documentId === root.documentId) return content('Main text');
        if (documentId === 'stalled') return new Promise(() => {});
        throw new Error('The frame was removed.');
      },
    },
  });
  state.frames.push({ ...child, frameId: 4, documentId: 'stalled' });
  const reading = call('browser_page_text', { format: 'markdown' });
  // The deadline starts once the main document has answered.
  while (![...timers.keys()].some(({ delay }) => delay === 3000)) await setImmediate();
  await setImmediate();
  for (const [{ delay }, expire] of timers) if (delay === 3000) expire();
  const { text, skippedFrames } = await reading;
  assert.deepEqual({ text, skippedFrames }, { text: 'Main text', skippedFrames: 2 });
});

test('Markdown from a document that was replaced during the read is discarded', async (t) => {
  const { state, root, call } = await controllerFixture(t, {
    browser: {
      async runInPage() {
        state.frames = [{ ...root, documentId: 'replacement' }];
        return content('Old text');
      },
    },
  });
  await assert.rejects(call('browser_page_text', { format: 'markdown' }), /page or session changed/);
});
