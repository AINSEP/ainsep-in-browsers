import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

async function printedRef(mcp, tabId, selector) {
  const found = await mcp.call('browser_find', { tabId, selector });
  assert.ok(found.best?.ref ?? found.matches?.[0]?.ref);
  return found.best?.ref ?? found.matches[0].ref;
}

async function saveResult(mcp, tabId, ref) {
  const name = 'browser_evaluate';
  const expression = `element => ({
    id: element.id, payload: 'é'.repeat(90000),
    invocations: element.dataset.calls = Number(element.dataset.calls ?? '0') + 1
  })`;
  const args = { tabId, ref, expression, output: 'file', saveAs: 'product-card.json' };
  const saved = await assertOutcome(mcp, { name, args }, (receipt) => {
    assert.equal(receipt.file.complete, true);
    assert.equal(receipt.file.filename, 'product-card.json');
    assert.equal(receipt.file.mimeType, 'application/json');
    assert.ok(receipt.file.bytes > 180_000);
  });
  const artifact = await mcp.call('browser_artifact', { action: 'read', fileId: saved.file.fileId });
  assert.match(artifact.text, /"id":"second"/u);
  assert.ok(artifact.nextOffset > 0);
}

export const evaluateRefFile = {
  id: 'evaluate-ref-file',
  title: 'Run on the exact ref, retain large results and reject stale or sensitive elements',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, browser, openFixture }) {
    const { tabId, page } = await openFixture('/evaluate-ref');
    const name = 'browser_evaluate';
    const ref = await printedRef(mcp, tabId, '#second');
    await saveResult(mcp, tabId, ref);
    assert.equal(await page.evaluate("document.querySelector('#second').dataset.calls"), '1');
    const child = await printedRef(mcp, tabId, '#child');
    const childResult = await mcp.call(name, { tabId, ref: child, expression: 'element => element.id' });
    assert.equal(JSON.parse(childResult.value), 'child');
    await page.evaluate("document.querySelector('#second').replaceWith(document.querySelector('#second').cloneNode())");
    const stale = await mcp.callRaw(name, { tabId, ref, expression: 'element => element.id' });
    assert.equal(stale.isError, true);
    const password = await printedRef(mcp, tabId, '#password');
    const sensitive = await mcp.callRaw(name, { tabId, ref: password, expression: 'element => element.value' });
    assert.equal(sensitive.isError, true);
    assert.match(sensitive.content[0].text, /manual inspection/u);

    const csp = await openFixture('/evaluate-csp');
    const script = await mcp.callRaw(name, { tabId: csp.tabId, expression: '2 + 3' });
    if (browser === 'chrome') assert.equal(script.structuredContent.value, '5');
    else assert.match(script.content[0].text, /content security policy/u);
  },
};
