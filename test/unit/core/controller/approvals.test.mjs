import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  approvalMarker,
  approvalScope,
  cancelOwnerApprovals,
  cancelTabApprovals,
  finishApproval,
  waitingForPerson,
  watchApprovals,
} from '../../../../src/core/controller/approvals.js';
import { approvals, approveAll, controllerFixture, origin, owner, runTimers, tabId } from './fixture.mjs';

const key = JSON.stringify(['Pay now', '']);
const declined = {
  name: 'PageOperationError',
  message: 'The person declined this action, or Stop, pause or release cancelled it.',
};

/** A page that refuses each guarded operation until it carries the approved key, as page.js does. */
function guardedPage(refusal = key) {
  const operations = [];
  const run = async (_tabId, _documentId, operation) => {
    operations.push(operation);
    if (!operation.approved?.includes(refusal)) throw new Error(approvalMarker + refusal);
    return { sensitive: false, editable: true };
  };
  return { operations, run };
}

function scopeContext(t, { browser, notifications } = {}) {
  let sequence = 0;
  return {
    browser,
    notifications,
    approvals: new Map(),
    approvalWatchers: new Set(),
    tabs: new Map(),
    clients: new Map([[owner, 'Sidebar']]),
    clientApprovals: new Set(),
    taskPauses: new Map(),
    paused: false,
    now: () => 0,
    newId: () => String(++sequence),
    onChange: t.mock.fn(),
  };
}

const operation = { kind: 'inspect', origin };
const request = { input: { tabId } };
const inspect = (context, signal) =>
  approvalScope(context, owner, { ...request, signal }).browser.runInPage(tabId, 'root', operation);

async function cardId(context) {
  for (let turn = 0; turn < 10_000 && !context.approvals.size; turn++) await setImmediate();
  assert.ok(context.approvals.size, 'No approval card appeared.');
  return context.approvals.keys().next().value;
}

async function keyboardFixture(t) {
  const page = guardedPage();
  const keys = t.mock.fn(async () => ({ dispatched: true }));
  const fixture = await controllerFixture(t, {
    nativeInput: { keys, insertText: t.mock.fn() },
    browser: { runInPage: page.run },
  });
  return { ...fixture, page, keys };
}

test('a tool waits on a card without a time limit, and Approve performs the action', async (t) => {
  const { controller, call, panel, keys, page, timers, state } = await keyboardFixture(t);
  const pressed = call('browser_keyboard', { keys: 'Enter' });
  const [card] = await approvals(panel);
  assert.deepEqual(card, { id: card.id, description: 'Pay now', origin, label: 'Fixture sidebar' });
  assert.equal(keys.mock.callCount(), 0, 'send nothing before the answer');
  await runTimers(timers);
  assert.deepEqual(await approvals(panel), [card], 'no timer expires a card');
  state.now = 24 * 60 * 60 * 1000;
  controller.finishApproval(card.id, true);
  assert.equal((await pressed).dispatched, true);
  assert.equal(keys.mock.callCount(), 1);
  assert.deepEqual(page.operations.at(-1).approved, [key]);
  assert.deepEqual((await panel()).approvals, []);
});

test('a batch step that raises a card waits for the answer, then the batch goes on', async (t) => {
  const { controller, panel, keys, state } = await keyboardFixture(t);
  const step = { name: 'browser_keyboard', arguments: { tabId, keys: 'Enter' } };
  const running = controller.call(owner, 'browser_batch', { args: { steps: [step] } });
  const [card] = await approvals(panel);
  state.now = 3_600_000;
  controller.finishApproval(card.id, true);
  assert.equal((await running).complete, true);
  assert.equal(keys.mock.callCount(), 1);
});

test('a tool action reads and writes the shared fields of the controller itself', () => {
  const context = { browser: {}, nextGroupOrdinal: 1 };
  const scoped = approvalScope(context, owner, { input: { tabId }, signal: undefined });
  scoped.nextGroupOrdinal++;
  context.paused = true;
  assert.deepEqual([context.nextGroupOrdinal, scoped.paused], [2, true]);
  const inner = approvalScope(scoped, owner, { input: { tabId }, signal: undefined });
  assert.notEqual(inner.browser, scoped.browser, 'a step of a batch asks for itself');
  assert.equal(inner.unscopedBrowser, context.browser);
});

test('one approval covers one press, so each repeat of a paying key asks again', async (t) => {
  const page = guardedPage();
  const sent = t.mock.fn();
  async function keys({ verify, pressed, repeat }) {
    for (let press = 0; press < repeat; press++) {
      await verify({ key: 'Enter', printable: false, modifiers: [] });
      sent();
      pressed();
    }
    return { dispatched: true };
  }
  const { controller, call, panel } = await controllerFixture(t, {
    nativeInput: { keys, insertText: t.mock.fn() },
    browser: { runInPage: page.run },
  });
  const running = call('browser_keyboard', { keys: 'Enter', repeat: 3 });
  for (let paid = 0; paid < 3; paid++) {
    const [card] = await approvals(panel);
    assert.equal(sent.mock.callCount(), paid, 'the press waits for its own card');
    controller.finishApproval(card.id, true);
  }
  await running;
  assert.equal(sent.mock.callCount(), 3);
});

test('two paying steps of one batch raise two cards', async (t) => {
  const { controller, panel, keys } = await keyboardFixture(t);
  const step = { name: 'browser_keyboard', arguments: { tabId, keys: 'Enter' } };
  const running = controller.call(owner, 'browser_batch', { args: { steps: [step, step] } });
  const [first] = await approvals(panel);
  controller.finishApproval(first.id, true);
  const [second] = await approvals(panel);
  assert.notEqual(second.id, first.id);
  controller.finishApproval(second.id, true);
  await running;
  assert.equal(keys.mock.callCount(), 2);
});

test('the test-side helper answers every card a test raises', async (t) => {
  const { controller, call, keys } = await keyboardFixture(t);
  t.after(approveAll(controller));
  await call('browser_keyboard', { keys: 'Enter' });
  await call('browser_keyboard', { keys: 'Enter' });
  assert.equal(keys.mock.callCount(), 2);
});

test('declining returns a clear error and sends nothing', async (t) => {
  const { controller, call, panel, keys } = await keyboardFixture(t);
  const pressed = assert.rejects(call('browser_keyboard', { keys: 'Enter' }), declined);
  const [card] = await approvals(panel);
  controller.finishApproval(card.id, false);
  controller.finishApproval(card.id, true);
  await pressed;
  assert.equal(keys.mock.callCount(), 0);
});

const cancellations = {
  Stop: (controller) => controller.stop(),
  release: (controller) => controller.release(tabId),
  pause: (controller) => controller.call(owner, 'browser_handoff', { args: { action: 'pause_task' } }),
  'Take over': (controller) => controller.takeOver(tabId),
};

for (const [name, cancel] of Object.entries(cancellations))
  test(`${name} cancels a waiting card`, async (t) => {
    const { controller, call, panel, keys } = await keyboardFixture(t);
    const pressed = assert.rejects(call('browser_keyboard', { keys: 'Enter' }));
    await approvals(panel);
    await cancel(controller);
    await pressed;
    assert.deepEqual((await panel()).approvals, []);
    assert.equal(keys.mock.callCount(), 0);
  });

test('a cancelled call closes its card and reports the cancellation', async (t) => {
  const context = scopeContext(t, { browser: { runInPage: guardedPage().run } });
  const abort = new AbortController();
  const result = assert.rejects(inspect(context, abort.signal), { name: 'AbortError' });
  await cardId(context);
  abort.abort();
  await result;
  assert.equal(context.approvals.size, 0);
});

test('a suspended session raises no card', async (t) => {
  const context = scopeContext(t, { browser: { runInPage: guardedPage().run } });
  context.paused = true;
  await assert.rejects(inspect(context), declined);
  context.paused = false;
  context.taskPauses.set(owner, new AbortController());
  await assert.rejects(inspect(context), declined);
  await assert.rejects(inspect(context, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(context.approvals.size, 0);
  assert.equal(context.onChange.mock.callCount(), 0);
});

test('one action asks once per target, and the agent cannot approve itself', async (t) => {
  const second = JSON.stringify(['', '/pay']);
  const sent = [];
  const fillField = async (_tabId, _documentId, field) => {
    sent.push(field.approved);
    for (const refusal of [key, second])
      if (!field.approved.includes(refusal)) throw new Error(approvalMarker + refusal);
    return 'filled';
  };
  const context = scopeContext(t, { browser: { fillField } });
  const scope = approvalScope(context, owner, request);
  const inner = approvalScope(scope, owner, request).browser;
  assert.equal(Object.getPrototypeOf(inner), context.browser, 'an inner tool gets its own approvals, not stacked ones');
  const filled = scope.browser.fillField(tabId, 'root', { origin, approved: [] });
  finishApproval(context, await cardId(context), true);
  const id = await cardId(context);
  assert.equal(context.approvals.get(id).description, '/pay', 'a form without a button names its destination');
  finishApproval(context, id, true);
  assert.equal(await filled, 'filled');
  assert.deepEqual(sent.at(-1), [key, second]);
  await scope.browser.fillField(tabId, 'root', { origin, approved: ['agent input'] });
  assert.deepEqual(sent.at(-1), [key, second], 'replace approvals that did not come from a card');
});

test('other page errors and a repeated refusal reach the caller', async (t) => {
  const broken = async () => {
    throw new Error('The element is disabled.');
  };
  await assert.rejects(inspect(scopeContext(t, { browser: { runInPage: broken } })), /disabled/);
  const stubborn = async () => {
    throw new Error(approvalMarker + key);
  };
  const context = scopeContext(t, { browser: { runInPage: stubborn } });
  const result = assert.rejects(inspect(context), { message: approvalMarker + key });
  finishApproval(context, await cardId(context), true);
  await result;
});

test('a waiting card alerts the person and tells watchers', async (t) => {
  const show = t.mock.fn(async () => true);
  const browser = { runInPage: guardedPage().run, activeTab: async () => ({ windowId: 3 }) };
  const context = scopeContext(t, { browser, notifications: { show } });
  const seen = [];
  const unwatch = watchApprovals(context, (waiting) => seen.push(waiting));
  const result = inspect(context);
  const id = await cardId(context);
  assert.equal(waitingForPerson(context, tabId), true);
  assert.equal(waitingForPerson(context, tabId + 1), false);
  const late = [];
  watchApprovals(context, (waiting) => late.push(waiting))();
  assert.deepEqual(late, [true], 'a new watcher learns of a waiting card');
  for (let turn = 0; turn < 10_000 && !show.mock.callCount(); turn++) await setImmediate();
  const [title, message, alert] = show.mock.calls[0].arguments;
  assert.deepEqual(title, { key: 'alertHandoffTitle', values: { agent: 'Sidebar' } });
  assert.equal(message, `Pay now\n${origin}`);
  assert.equal(alert, `ainsep.sidebar.3.approval.${id}`);
  finishApproval(context, id, true);
  await result;
  assert.deepEqual(seen, [true, false]);
  unwatch();
  assert.equal(context.approvalWatchers.size, 0);
});

test('a card waits although its alert fails, and cancellation is scoped', async (t) => {
  const show = t.mock.fn(async () => Promise.reject(new Error('No alerts.')));
  const context = scopeContext(t, { browser: { runInPage: guardedPage().run }, notifications: { show } });
  const first = assert.rejects(inspect(context), declined);
  await cardId(context);
  cancelTabApprovals(context, tabId + 1);
  cancelOwnerApprovals(context, 'someone else');
  assert.equal(context.approvals.size, 1);
  cancelOwnerApprovals(context, owner);
  await first;
  const second = assert.rejects(inspect(context), declined);
  await cardId(context);
  cancelTabApprovals(context, tabId);
  await second;
});

test('a field write that waits on a card is not treated as stalled', async (t) => {
  const fillField = async (_tabId, _documentId, field) => {
    if (!field.approved) throw new Error(approvalMarker + key);
    return { dispatched: true, verified: true };
  };
  const { controller, call, panel, timers } = await controllerFixture(t, { browser: { fillField } });
  const filled = call('browser_form_fill', { fields: [{ label: 'First', value: 'a' }] });
  const [card] = await approvals(panel);
  // The field bound is the only 45-second timer in this call.
  const [timer, expire] = [...timers].find(([{ delay }]) => delay === 45_000);
  timers.delete(timer);
  expire();
  assert.ok(
    [...timers.keys()].some(({ delay }) => delay === 45_000),
    'bound the write again instead of reporting it stalled',
  );
  controller.finishApproval(card.id, true);
  assert.equal((await filled).complete, true);
});

test('client approvals are scoped to the declaring connection and a payment still waits for the sidebar', async (t) => {
  const { controller, panel, browser, share } = await keyboardFixture(t);
  const agent = 'agent:with-cards';
  const ordinary = JSON.stringify(['Delete', '', true]);
  const press = () => controller.call(agent, 'browser_keyboard', { args: { tabId, keys: 'Enter' } });

  controller.connect(agent, 'Client with cards', { clientApprovals: true });
  await share({ owner: agent, panel: agent, transfer: true });
  browser.runInPage = guardedPage(ordinary).run;
  assert.equal((await press()).dispatched, true);
  assert.deepEqual(panel().approvals, []);

  browser.runInPage = guardedPage().run;
  const payment = press();
  const [pay] = await approvals(panel);
  assert.equal(pay.description, 'Pay now');
  controller.finishApproval(pay.id, true);
  await payment;

  controller.disconnect(agent);
  controller.connect(agent, 'Client without cards');
  await share({ owner: agent, panel: agent });
  browser.runInPage = guardedPage(ordinary).run;
  const deletion = press();
  const [card] = await approvals(panel);
  assert.equal(card.description, 'Delete');
  controller.finishApproval(card.id, true);
  await deletion;
});
