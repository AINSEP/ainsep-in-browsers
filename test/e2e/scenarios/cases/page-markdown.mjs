import assert from 'node:assert/strict';
import { assertOutcome, waitForPage } from './helpers.mjs';

async function run(session) {
  const { mcp, fixture, waitFor } = session;
  const { tabId, page } = await session.openFixture();
  const open = async (path) => {
    const url = fixture.url(path);
    await mcp.call('browser_navigate', { tabId, url });
    await waitForPage({ page, waitFor }, url);
  };
  const reading = { name: 'browser_page_text', args: { tabId, format: 'markdown' } };

  await open('/markdown');
  const expected = [
    '# Shipping guide',
    `Read the [delivery terms](${fixture.url('/next')}) **before** you order.`,
    '1. Choose a size\n2. Pay\n   - Card\n   - Invoice',
    '| Size | Price |\n| --- | --- |\n| Small | 4 \\| 5 |\n| Large | 9 |',
    '```sh\nship --size small\n  --fast\n```',
    `![A red parcel](${fixture.url('/parcel.png')})`,
    'Shown by a component',
    '---',
    'Embedded frame: about:srcdoc',
    '## Opening hours',
    'Monday to _Friday_',
  ].join('\n\n');
  await assertOutcome(mcp, reading, (result) => {
    assert.equal(result.text, expected);
    assert.equal(result.source, 'main');
    assert.equal(result.skippedFrames, undefined, 'Every frame was read.');
    assert.equal(result.untrustedPageContent, true);
  });

  await open('/rendered-page-text');
  const expectedText = await page.evaluate("document.querySelector('main').innerText");
  const plain = await mcp.call('browser_page_text', { tabId });
  assert.equal(plain.text, expectedText);
  assert.match(plain.text, /\n {2}first\n {4}second/u);

  // A page with little more than a heading and a link has no main part and no frames.
  await open('/sparse');
  const { text, source } = await mcp.call('browser_page_text', reading.args);
  assert.equal(source, 'body');
  assert.equal(text, `# Example\n\nThis page is for examples.\n\n[More information](${fixture.url('/next')})`);
}

export const pageMarkdown = {
  id: 'page-markdown',
  title: 'Read page text as Markdown with its frames',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
