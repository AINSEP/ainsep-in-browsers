import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

const field = "document.querySelector('#field')";
const longText = 'Line of clipboard text.\n'.repeat(4000);

async function copyAndPasteInPage({ mcp, browser, openFixture }) {
  const { tabId, page } = await openFixture('/rich-text');
  if (browser === 'chrome') await page.command('Page.bringToFront');
  await page.evaluate(`(() => {
    const copy = document.createElement('button');
    copy.id = 'copy-fixture';
    copy.textContent = 'Copy fixture text';
    copy.onclick = () => {
      ${field}.value = 'Copied by the page';
      ${field}.select();
      copy.dataset.copied = document.execCommand('copy');
    };
    document.body.prepend(copy);
  })()`);
  await page.click('#copy-fixture');
  assert.equal(await page.evaluate("document.querySelector('#copy-fixture').dataset.copied"), 'true');
  await assertOutcome(mcp, { name: 'browser_clipboard', args: { action: 'read' } }, ({ text }) =>
    assert.equal(text, 'Copied by the page', 'the tool reads what the page copied'),
  );

  if (browser === 'chrome') await pasteInPage({ mcp, tabId, page });
}

async function pasteInPage({ mcp, tabId, page }) {
  const modifier = process.platform === 'darwin' ? 'meta' : 'ctrl';
  const press = (keys) =>
    mcp.call('browser_keyboard', { tabId, keys: keys.map((key) => `${modifier}+${key}`).join(' ') });

  await mcp.call('browser_clipboard', { action: 'write', text: 'Written by the tool' });
  await page.evaluate(`void ${field}.focus()`);
  await press(['a', 'v']);
  assert.equal(await page.evaluate(`${field}.value`), 'Written by the tool', 'the page pastes what the tool wrote');
}

async function run(session) {
  const { mcp } = session;
  const text = 'Total: 42 €\n\t"Second" line 😀';
  await assertOutcome(mcp, { name: 'browser_clipboard', args: { action: 'write', text } }, (receipt) =>
    assert.deepEqual(receipt, { written: true, verified: true, totalChars: text.length }),
  );
  await assertOutcome(mcp, { name: 'browser_clipboard', args: { action: 'read' } }, (read) =>
    assert.deepEqual(read, { offset: 0, text, totalChars: text.length, untrustedPageContent: true }),
  );

  await mcp.call('browser_clipboard', { action: 'write', text: longText });
  let read = '';
  for (let offset = 0; offset !== undefined;) {
    const part = await mcp.call('browser_clipboard', { action: 'read', offset });
    assert.ok(part.text.length > 0, 'each page of a long text moves forward');
    read += part.text;
    offset = part.nextOffset;
  }
  assert.equal(read, longText, 'the pages of a long text join without a gap');

  await copyAndPasteInPage(session);
  assert.deepEqual(await mcp.call('browser_clipboard', { action: 'write', text: '' }), {
    written: true,
    verified: true,
    totalChars: 0,
  });
  assert.deepEqual(await mcp.call('browser_clipboard', { action: 'read' }), {
    offset: 0,
    text: '',
    totalChars: 0,
    untrustedPageContent: true,
  });
}

export const clipboard = {
  id: 'clipboard',
  title: 'Read and replace the clipboard text without a focused page',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
