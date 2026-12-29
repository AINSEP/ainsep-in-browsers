import { alertSidebar } from '../alerts.js';

// page.js refuses a payment, delete or permission target with this prefix until the operation carries its key in
// `approved`. The page function is injected and cannot import it.
export const approvalMarker = 'approval-needed:';

const declinedMessage = 'The person declined this action, or Stop, pause or release cancelled it.';

// The native bridge holds its call deadlines while any card waits for the person.
function reportWaiting(context) {
  for (const watch of context.approvalWatchers) watch(context.approvals.size > 0);
}

/** @returns {() => void} Stops watching. */
export function watchApprovals(context, watch) {
  context.approvalWatchers.add(watch);
  if (context.approvals.size) watch(true);
  return () => context.approvalWatchers.delete(watch);
}

export const waitingForPerson = (context, tabId) =>
  [...context.approvals.values()].some((pending) => pending.tabId === tabId);

export function finishApproval(context, id, allow) {
  const pending = context.approvals.get(id);
  if (!pending) return;
  context.approvals.delete(id);
  pending.resolve(allow);
  reportWaiting(context);
  context.onChange();
}

function cancelWhere(context, matches) {
  for (const [id, pending] of context.approvals) if (matches(pending)) finishApproval(context, id, false);
}

export const cancelTabApprovals = (context, tabId) => cancelWhere(context, (pending) => pending.tabId === tabId);
export const cancelOwnerApprovals = (context, owner) => cancelWhere(context, (pending) => pending.owner === owner);

// The sidebar may be closed, so a desktop alert opens it. The card waits whether or not the alert shows.
function alertApproval(context, { id, label, description, origin }) {
  const title = { key: 'alertHandoffTitle', values: { agent: label } };
  const message = `${description}\n${origin}`;
  void alertSidebar(context, { suffix: `approval.${id}`, title, message }).catch(() => false);
}

/** Shows a card and resolves with the person's answer. It has no expiry. */
function ask(context, { owner, tabId, origin, description, signal = undefined }) {
  const id = context.newId();
  const label = context.clients.get(owner);
  const { promise, resolve } = Promise.withResolvers();
  const cancel = () => finishApproval(context, id, false);
  const settle = (answer) => {
    signal?.removeEventListener('abort', cancel);
    resolve(answer);
  };
  context.approvals.set(id, { owner, tabId, origin, description, label, resolve: settle });
  signal?.addEventListener('abort', cancel, { once: true });
  reportWaiting(context);
  alertApproval(context, { id, label, description, origin });
  context.onChange();
  return promise;
}

/** Asks in the sidebar unless the ordinary action is already covered by the client's approval cards. */
export async function confirmAction(context, request) {
  const { owner, signal, clientMayApprove } = request;
  signal?.throwIfAborted();
  if (!context.paused && !context.taskPauses.has(owner)) {
    if (clientMayApprove && context.clientApprovals.has(owner)) return;
    if (await ask(context, request)) return;
  }
  signal?.throwIfAborted();
  throw Object.assign(new Error(declinedMessage), { name: 'PageOperationError' });
}

/** @param {{key: string, owner: string, tabId: number, origin: string, signal?: AbortSignal}} approval */
function requireApproval(context, approval) {
  const { key, ...request } = approval;
  const [label, destination, ordinaryAction] = JSON.parse(key);
  return confirmAction(context, {
    ...request,
    description: label || destination,
    clientMayApprove: ordinaryAction === true,
  });
}

const approvalKey = (error, approved) => {
  const message = String(error?.message);
  const key = message.startsWith(approvalMarker) ? message.slice(approvalMarker.length) : undefined;
  // A page that asks again for an approved key must fail, not raise the same card forever.
  return approved.includes(key) ? undefined : key;
};

/** The browser port for one tool action: it asks the person, then repeats the refused page operation. */
function approvingBrowser(context, request, browser) {
  const approved = [];
  const run = async (operation, invoke) => {
    for (;;) {
      try {
        return await invoke(approved.length ? { ...operation, approved: [...approved] } : operation);
      } catch (error) {
        const key = approvalKey(error, approved);
        if (key === undefined) throw error;
        await requireApproval(context, { ...request, origin: operation.origin, key });
        approved.push(key);
      }
    }
  };
  return Object.assign(Object.create(browser), {
    runInPage: (tabId, documentId, operation) => run(operation, (next) => browser.runInPage(tabId, documentId, next)),
    fillField: (tabId, documentId, operation) => run(operation, (next) => browser.fillField(tabId, documentId, next)),
    // One approval covers one payment or delete, so input that presses again drops it and the person is asked anew.
    spendApproval: () => approved.splice(0),
  });
}

/** Scopes approvals to one tool action. Each step of a batch asks for itself, because each step can pay or delete again. */
export function approvalScope(context, owner, { input, signal }) {
  const unscopedBrowser = context.unscopedBrowser ?? context.browser;
  const request = { owner, tabId: input.tabId, signal };
  const scoped = { browser: approvingBrowser(context, request, unscopedBrowser), unscopedBrowser };
  // A Proxy reads fields such as `paused` live, and unlike a child object it lets a tool's writes, such as the next
  // group number, reach the controller.
  return new Proxy(context, {
    get: (target, name) => (Object.hasOwn(scoped, name) ? scoped[name] : Reflect.get(target, name)),
  });
}
