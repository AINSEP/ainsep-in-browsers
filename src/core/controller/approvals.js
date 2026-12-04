const approvalLifetimeMs = 100_000;

export function finishApproval(context, id, answer) {
  const { approvals, clearTimer, onChange } = context;
  const pending = approvals.get(id);
  if (!pending) return;
  clearTimer(pending.timer);
  approvals.delete(id);
  pending.resolve(answer);
  onChange();
}

/**
 * @typedef {object} Review
 * @property {string} owner
 * @property {number} tabId
 * @property {string} origin
 * @property {string} description
 * @property {string} [preview]
 * @property {{x: number, y: number}[]} [points]
 * @property {AbortSignal} [signal]
 */

export function ask(context, /** @type {Review} */ { owner, tabId, origin, description, preview, points, signal }) {
  if (!context.reviewActions) return Promise.resolve(!signal?.aborted);
  const { newId, setTimer, approvals, clients, onChange } = context;
  if (signal?.aborted || context.paused) return Promise.resolve(false);
  const id = newId();
  return new Promise((resolve) => {
    const cancel = () => finishApproval(context, id, false);
    const timer = setTimer(cancel, approvalLifetimeMs);
    approvals.set(id, {
      owner,
      tabId,
      origin,
      description,
      preview,
      points,
      label: clients.get(owner),
      timer,
      resolve: (answer) => {
        signal?.removeEventListener('abort', cancel);
        resolve(answer);
      },
    });
    signal?.addEventListener('abort', cancel, { once: true });
    onChange();
  });
}

export function cancelTabApprovals(context, tabId) {
  for (const [id, pending] of context.approvals) {
    if (pending.tabId === tabId) finishApproval(context, id, false);
  }
}
