import assert from 'node:assert/strict';
import { assertToolError, elementRef } from './helpers.mjs';

const noLongerVisible = 'The element is no longer visible. Take a fresh snapshot.';
const unknownRef = 'Stale or unknown element reference. Take a fresh snapshot.';

function inFixture(session, target, expression) {
  const view = target.framePath ? "document.querySelector('#child').contentWindow" : 'window';
  return session.page.evaluate(`(view => ${expression})(${view})`);
}

function countClicks(session, target) {
  return inFixture(session, target, "Number(view.document.querySelector('#identity-clicks').textContent)");
}

async function reference(session, tabId, target) {
  const { frames } = await session.mcp.call('browser_snapshot', { tabId });
  const frame = target.framePath
    ? frames.find(({ frameId, url }) => frameId !== 0 && url === session.fixture.url(target.framePath))
    : frames.find(({ frameId }) => frameId === 0);
  assert.ok(frame, `The snapshot omitted the document for "${target.label}".`);
  return elementRef(frame, target.label);
}

async function rejectClick(session, { tabId, ref }, message) {
  const raw = await session.mcp.callRaw('browser_click', { tabId, ref });
  assertToolError(raw, message);
}

async function click(session, { tabId, ref, target }, count) {
  const { changes, downloadWatchId, ...receipt } = await session.mcp.call('browser_click', { tabId, ref });
  assert.ok(downloadWatchId);
  assert.deepEqual(
    receipt,
    {
      tabId,
      action: 'click',
      dispatched: true,
      observed: 'Page text, title, URL or control state changed.',
      untrustedPageContent: true,
    },
    `Unexpected receipt for "${target.label}".`,
  );
  assert.deepEqual(
    changes,
    { shown: [String(count)], gone: [String(count - 1)] },
    `Wrong changes for "${target.label}".`,
  );
  assert.equal(await countClicks(session, target), count, `Wrong click count for "${target.label}".`);
}

async function replaceTarget(session, tabId, target) {
  const old = await reference(session, tabId, target);
  await inFixture(session, target, 'view.identityFixture.replace()');
  assert.equal(
    await inFixture(session, target, "view.document.querySelector('#identity-target').textContent"),
    target.label,
    'The replacement did not preserve the original label.',
  );
  const previous = { tabId, ref: old, target };
  await rejectClick(session, previous, noLongerVisible);
  assert.equal(await countClicks(session, target), 0, `The old ref clicked the replacement in "${target.label}".`);

  const fresh = await reference(session, tabId, target);
  assert.notEqual(fresh, old, `A fresh snapshot reused the old ref for "${target.label}".`);
  await rejectClick(session, previous, unknownRef);
  assert.equal(await countClicks(session, target), 0, `The obsolete snapshot ref clicked "${target.label}".`);
  await click(session, { tabId, ref: fresh, target }, 1);
  return fresh;
}

async function reattachTarget(session, { tabId, ref, target }) {
  await inFixture(session, target, 'view.identityFixture.detach()');
  await rejectClick(session, { tabId, ref, target }, noLongerVisible);
  assert.equal(await countClicks(session, target), 1, 'The detached button received a click.');

  // The ref holds the original node, which can become visible again with the same signature.
  await inFixture(session, target, 'view.identityFixture.reattach()');
  await click(session, { tabId, ref, target }, 2);
}

async function run(scenario) {
  const { tabId, page } = await scenario.openFixture('/identity');
  const session = { ...scenario, page };
  const target = { label: 'Main identity button' };
  const ref = await replaceTarget(session, tabId, target);
  await reattachTarget(session, { tabId, ref, target });
  await replaceTarget(session, tabId, { label: 'Frame identity button', framePath: '/identity-frame' });
}

export const staleElementIdentity = {
  id: 'stale-element-identity',
  title: 'Reject replaced and detached nodes while preserving the identity of reattached controls',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
