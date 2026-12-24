import assert from 'node:assert/strict';
import { elementRef, mainFrame } from './helpers.mjs';

async function run(session) {
  const { mcp } = session;
  const { tabId, page } = await session.openFixture('/pickers');
  const select = async (label, choice) => {
    const ref = elementRef(await mainFrame(session, tabId), label);
    return mcp.call('browser_select', { tabId, ref, ...choice });
  };
  const choose = async (label, choice) => {
    const receipt = await select(label, choice);
    assert.equal(receipt.verified, true, `${label}: ${JSON.stringify(receipt)}`);
  };
  const read = (id, property) => page.evaluate(`document.getElementById('${id}').${property}`);

  await choose('City', { label: 'Lisbon' });
  assert.equal(await read('city', 'value'), 'Lisbon', 'The suggestion was not chosen.');

  const unknown = await select('City', { label: 'Atlantis' });
  assert.equal(unknown.verified, false, 'A missing option was reported as selected.');
  assert.equal(await read('city', 'value'), 'Lisbon', 'A failed search did not restore the text.');

  await choose('Choose a row', { label: 'Row 45' });
  assert.equal(await read('row', 'textContent'), 'Row 45', 'The option outside the drawn rows was not chosen.');

  const closed = await select('Departure', { date: '2026-10-15' });
  assert.equal(closed.verified, false, 'A disabled day was reported as selected.');
  assert.match(closed.observed, /does not offer 2026-10-15/);
  assert.equal(await read('departure', 'textContent'), 'Departure', 'A disabled day changed the field.');
  assert.equal(await read('calendar', 'hidden'), true, 'The calendar stayed open after the failure.');

  await choose('Departure', { date: '2026-06-09' });
  assert.equal(await read('departure', 'textContent'), 'Jun 9, 2026', 'The calendar chose another day.');

  await choose('Birthday', { date: '1990-02-28' });
  assert.equal(await read('birthday', 'value'), '1990-02-28', 'The native date field did not change.');
}

export const customPickers = {
  id: 'custom-pickers',
  title: 'Choose options and dates in scripted dropdowns, search fields, long lists and calendars with one call',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
