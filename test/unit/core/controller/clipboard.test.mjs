import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, owner } from './fixture.mjs';

async function clipboardFixture(t, text) {
  const held = { text };
  const clipboard = {
    read: async () => held.text,
    write: t.mock.fn(async (value) => {
      held.text = value;
    }),
  };
  const { controller, panel } = await controllerFixture(t, { clipboard });
  const use = (args) => controller.call(owner, 'browser_clipboard', { args });
  return { held, clipboard, panel, use };
}

test('the clipboard is read without a tab or an approval, and long text continues from its offset', async (t) => {
  const { held, panel, use } = await clipboardFixture(t, 'x'.repeat(1500));
  const read = await use({ action: 'read', maxChars: 1000 });
  assert.deepEqual(read, {
    offset: 0,
    text: 'x'.repeat(1000),
    nextOffset: 1000,
    totalChars: 1500,
    untrustedPageContent: true,
  });
  const { text, nextOffset } = await use({ action: 'read', offset: read.nextOffset });
  assert.deepEqual([text.length, nextOffset], [500, undefined]);
  held.text = '';
  assert.deepEqual(await use({ action: 'read' }), {
    offset: 0,
    text: '',
    totalChars: 0,
    untrustedPageContent: true,
  });
  assert.equal(panel().approvals.length, 0);
});

test('a clipboard write reports whether the text can be read back', async (t) => {
  const { held, clipboard, use } = await clipboardFixture(t, 'Earlier text');
  assert.deepEqual(await use({ action: 'write', text: 'One\nTwo' }), { written: true, verified: true, totalChars: 7 });
  assert.equal(held.text, 'One\nTwo');

  clipboard.write.mock.mockImplementation(async (value) => {
    held.text = value.replaceAll('\n', '\r\n');
  });
  const { verified } = await use({ action: 'write', text: 'One\nTwo' });
  assert.equal(verified, true, 'Windows line endings still match');

  clipboard.write.mock.mockImplementation(async () => {
    held.text = 'Another app was faster';
  });
  assert.equal((await use({ action: 'write', text: 'Mine' })).verified, false);
});
