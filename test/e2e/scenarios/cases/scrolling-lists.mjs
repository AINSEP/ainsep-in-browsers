import assert from 'node:assert/strict';
import { fixtureRef } from './helpers.mjs';

const rows = {
  name: 'rows',
  kind: 'records',
  within: '#window',
  item: 'li',
  columns: [{ name: 'number', selector: 'b', type: 'number' }],
};
const posts = { name: 'posts', kind: 'records', item: 'article', columns: [{ name: 'title', selector: 'h3' }] };

async function run({ mcp, openFixture }) {
  const { tabId, page } = await openFixture('/scrolling-lists');
  const collect = async (field) => {
    const stopped = (await page.evaluate('document.hidden')) ? 'background' : 'end';
    const args = { tabId, fields: [field], scroll: true, timeoutMs: 60_000 };
    const { fields, scroll, fileId } = await mcp.call('browser_extract', args);
    const records = fields[field.name];
    assert.deepEqual(scroll, { collected: records.length, stopped });
    return { records, fileId };
  };

  await page.evaluate("document.querySelector('#window').scrollTop = 400");
  const { records, fileId } = await collect(rows);
  assert.deepEqual(
    records.map(({ number }) => number),
    Array.from({ length: 100 }, (_, index) => index),
    'The list that keeps only its visible rows was not read once in full.',
  );
  assert.equal(await page.evaluate("document.querySelector('#window').scrollTop"), 400);
  const file = await mcp.call('browser_artifact', { action: 'read', fileId, format: 'csv' });
  assert.match(file.text, /\b99\b/, 'The file does not hold the last row.');

  await mcp.call('browser_tab', { tabId, action: 'focus' });
  if (!(await page.evaluate('document.hidden'))) {
    const feed = await collect(posts);
    assert.deepEqual(
      feed.records.map(({ title }) => title),
      ['Post 1', 'Advert', 'Post 2', 'Advert', 'Post 3', 'Advert'],
      'The feed was not read to its end.',
    );
    assert.equal(await page.evaluate('scrollY'), 0, 'The page kept the scroll position of the read.');
  }

  const ref = await fixtureRef(mcp, tabId, 'Corner button');
  const shown = await mcp.call('browser_scroll', { tabId, ref });
  assert.equal(shown.dispatched, true);
  const inside = `(() => { const { top, bottom } = document.querySelector('#corner').getBoundingClientRect();
    return top >= 0 && bottom <= innerHeight; })()`;
  assert.equal(await page.evaluate(inside), true, 'The referenced element is not in view.');
  await mcp.call('browser_scroll', { tabId, direction: 'up', pixels: 100_000 });
  const { remaining } = await mcp.call('browser_scroll', { tabId, direction: 'down', pixels: 100 });
  const left = await page.evaluate('document.scrollingElement.scrollHeight - innerHeight - scrollY');
  assert.ok(Math.abs(remaining - left) <= 1, `The receipt says ${remaining} pixels remain, and the page has ${left}.`);
}

export const scrollingLists = {
  id: 'scrolling-lists',
  title: 'Read lists that load or replace their rows while they scroll, and bring an element into view',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
