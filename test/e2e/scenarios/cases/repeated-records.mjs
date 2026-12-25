import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';
import { toolContent } from '../mcp.mjs';

const item = '.order';
const title = { name: 'title', selector: 'h3' };
const total = { name: 'total', selector: '.total', type: 'number' };

const openOrders = {
  name: 'open',
  kind: 'records',
  within: '#open',
  item,
  columns: [
    title,
    total,
    { name: 'due', selector: 'time', type: 'date' },
    { name: 'paid', selector: 'input[type=checkbox]', type: 'boolean' },
    { name: 'link', selector: 'a', type: 'link' },
    { name: 'note', selector: 'em', optional: true },
    { name: 'card', selector: '.card' },
  ],
};
const closedOrders = { name: 'closed', kind: 'records', within: '#closed', item, columns: [title, total] };

function assertOrders(raw, link) {
  const result = toolContent('browser_extract', raw);
  assert.deepEqual(result.fields, {
    open: [
      { title: 'Desk', total: 1234.5, due: '2026-03-05', paid: true, link, note: 'Fragile', card: '[masked]' },
      { title: 'Lamp', total: null, due: '2026-04-01', paid: false, link, note: null, card: null },
    ],
    closed: [{ title: 'Chair', total: 80 }],
  });
  assert.deepEqual(result.omissions, {
    open: [
      { reason: 'hidden', count: 1 },
      { reason: 'embedded-frame', count: 1 },
      { column: 'card', reason: 'sensitive', records: [0, 1] },
      { column: 'total', reason: 'type', text: 'On request', records: [1] },
    ],
    closed: [],
  });
  assert.equal(result.untrustedPageContent, true);
  // Generated tab and file IDs can contain 1111, so match the run of ones found only in the card number.
  assert.doesNotMatch(JSON.stringify(raw), /Fixture secret|111\s*1111/, 'A private value reached the reply.');
}

async function run({ mcp, fixture, openFixture }) {
  const { tabId } = await openFixture('/records');
  const link = fixture.url('/form');
  await assertOutcome(
    mcp,
    { name: 'browser_extract', raw: true, args: { tabId, fields: [openOrders, closedOrders] } },
    (raw) => assertOrders(raw, link),
  );
  const everywhere = { name: 'orders', kind: 'records', item, columns: [title, total], start: 1 };
  const { fields, fileId } = await mcp.call('browser_extract', { tabId, fields: [everywhere] });
  assert.deepEqual(
    fields.orders.map((order) => order.title),
    ['Lamp', 'Chair'],
    'A continued read did not start at the requested record.',
  );
  const table = await mcp.call('browser_artifact', { action: 'read', fileId, format: 'csv' });
  assert.equal(table.text, 'title,total\nLamp,\nChair,80');
  const unclear = await mcp.callRaw('browser_extract', { tabId, fields: [{ ...everywhere, within: 'section' }] });
  assert.equal(unclear.isError, true);
  assert.match(JSON.stringify(unclear), /matched 2 visible elements/);
}

export const repeatedRecords = {
  id: 'repeated-records',
  title: 'Extract typed records from one of two similar sections and report omissions',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
