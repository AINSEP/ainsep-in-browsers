import assert from 'node:assert/strict';
import { clickFixture } from './helpers.mjs';

async function run(session) {
  assert.equal(await session.panel.evaluate("document.querySelector('#connection-status').textContent"), 'Connected');
  await clickFixture(session, await session.openFixture());
}

export const openAndClick = {
  id: 'open-and-click',
  title: 'Open the fixture for the agent and click a button',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
