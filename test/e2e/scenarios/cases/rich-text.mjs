import assert from 'node:assert/strict';
import { assertOutcome, fixtureRef } from './helpers.mjs';

const plainText = "document.querySelector('#plain').textContent.replace(/\\s+/g, ' ').trim()";
const modelBlocks = 'editorDocument.blocks.join("|")';

async function run({ mcp, openFixture }) {
  const { tabId, page } = await openFixture('/rich-text');
  const type = async (label, args) =>
    mcp.call('browser_type', { tabId, ref: await fixtureRef(mcp, tabId, label), ...args });
  const typed = async (label, args, [expression, expected]) => {
    const receipt = await type(label, args);
    assert.equal(await page.evaluate(expression), expected, `${label}: ${JSON.stringify(receipt)}`);
    assert.equal(receipt.verified, true, `${label}: ${JSON.stringify(receipt)}`);
  };

  await typed('Plain editor', { text: ' and more', append: true }, [plainText, 'First bold line and more']);
  assert.equal(await page.evaluate("document.querySelector('#plain strong').textContent"), 'bold');
  assert.equal(await page.evaluate("document.querySelector('#plain').children.length"), 1);
  await typed('Plain editor', { text: 'Fresh text' }, [plainText, 'Fresh text']);
  await typed('Plain editor', { text: '<p>One <strong>two</strong></p>', format: 'html' }, [plainText, 'One two']);
  assert.equal(await page.evaluate("document.querySelector('#plain strong').textContent"), 'two');

  // The editor's own document proves that it took the text instead of redrawing over it.
  await typed('Model editor', { text: ' note', append: true }, [modelBlocks, 'Draft note']);
  await typed('Model editor', { text: 'Replaced' }, [modelBlocks, 'Replaced']);
  await typed('Model editor', { text: 'One\nTwo' }, [modelBlocks, 'One|Two']);
  const formatted = { text: '<p>A <em>new</em></p><p>note</p>', format: 'html' };
  await typed('Model editor', formatted, [modelBlocks, 'A <em>new</em>|note']);

  const fields = [
    { label: 'Plain editor', value: 'Filled plain' },
    { label: 'Model editor', value: 'Filled model' },
  ];
  await assertOutcome(mcp, { name: 'browser_form_fill', args: { tabId, fields } }, async ({ complete }) => {
    assert.equal(complete, true);
    assert.equal(await page.evaluate(plainText), 'Filled plain');
    assert.equal(await page.evaluate(modelBlocks), 'Filled model');
  });

  await typed('Plain field', { text: ' two', append: true }, ["document.querySelector('#field').value", 'One two']);
  await assert.rejects(type('Plain field', { text: '<b>No</b>', format: 'html' }), /plain text only/);
  mcp.evidence.add('browser_type');
}

export const richText = {
  id: 'rich-text',
  title: 'Replace, add and format text in a plain editor and in one with its own document',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
