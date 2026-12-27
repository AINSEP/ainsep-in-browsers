import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createController } from '../../../../src/core/controller/index.js';

export const owner = 'owner';
export const origin = 'https://fixture.test';
export const tabId = 7;
export const otherOrigin = 'https://frame.test';
export const ref = '00000000-0000-4000-8000-000000000001:1';
export const childRef = '00000000-0000-4000-8000-000000000002:1';

export async function controllerFixture(t, ports = {}, options = {}) {
  const tab = { id: tabId, url: origin + '/start' };
  const root = { frameId: 0, documentId: 'root', documentLifecycle: 'active', url: tab.url };
  const child = {
    frameId: 3,
    parentFrameId: root.frameId,
    parentDocumentId: root.documentId,
    documentId: 'child',
    documentLifecycle: 'active',
    url: otherOrigin + '/',
  };
  const state = { frames: [root, child], now: 0, reads: [] };
  const browser = {
    tab: async () => tab,
    hasAccess: async () => true,
    frames: async () => state.frames,
    async runInPage(_id, documentId, operation) {
      state.reads.push({ documentId, ...operation });
      if (operation.kind === 'snapshot') {
        return {
          title: documentId,
          text: 'Fixture contents',
          omitted: false,
          elements: [{ ref: documentId === root.documentId ? ref : childRef, role: 'textbox', label: 'Fixture' }],
        };
      }
      if (operation.kind === 'focus-sensitive') return { sensitive: false, editable: true };
      if (operation.kind === 'coordinate-point') return operation.point;
      assert.fail(`Unexpected page probe: ${operation.kind}`);
    },
    ...ports.browser,
  };
  const timers = new Map();
  let sequence = 0;
  const controller = createController(
    { ...ports, browser },
    {
      // Most tests look at the action itself, so the extra page readings around it are off here.
      reportChanges: false,
      newId: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
      setTimeout(callback, delay) {
        const timer = { delay };
        timers.set(timer, callback);
        return timer;
      },
      clearTimeout: (timer) => timers.delete(timer),
      now: () => state.now,
      ...options,
    },
  );
  const share = (other = {}) => controller.share({ owner, panel: owner, tabId, origin, ...other });
  const call = (name, args = {}, signal) => controller.call(owner, name, { args: { tabId, ...args }, signal });
  const panel = () => controller.stateFor(owner, tab);
  // Ends the short windows in which a click receipt waits for a navigation, child tab or download.
  async function finishReceipt() {
    await setImmediate();
    for (const [{ delay }, expire] of [...timers]) if (delay === 300 || delay === 500) expire();
  }
  controller.connect(owner, 'Fixture sidebar');
  t.after(() => controller.stop());
  await share();
  return { controller, browser, tab, root, child, state, timers, share, call, panel, finishReceipt };
}

/** Expires pending timers until the work under test sets no more of them. */
export async function runTimers(timers, onTimer = () => {}) {
  for (let idle = 0, turn = 0; idle < 3; idle++, turn++) {
    assert.ok(turn < cardTurns, 'The work under test never stopped setting timers.');
    await setImmediate();
    for (const [timer, expire] of [...timers]) {
      timers.delete(timer);
      onTimer(timer);
      expire();
      idle = 0;
    }
  }
}

// Far more turns of the event loop than any card needs, so a missing card fails the test instead of hanging it.
const cardTurns = 10_000;

/** Waits for approval cards to reach the sidebar state, then returns them. */
export async function approvals(panel) {
  for (let turn = 0; turn < cardTurns; turn++) {
    const { approvals: cards } = await panel();
    if (cards.length) return cards;
    await setImmediate();
  }
  assert.fail('No approval card appeared.');
}

/** Approves every card a test raises. Only tests use this: the product has no such setting. */
export function approveAll(controller) {
  const answer = async () => {
    const { approvals: cards } = await controller.stateFor(owner, { id: tabId, url: origin });
    for (const { id } of cards) controller.finishApproval(id, true);
  };
  return controller.watchApprovals((waiting) => {
    if (waiting) void setImmediate().then(answer);
  });
}
