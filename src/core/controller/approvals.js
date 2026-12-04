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

// A site approval stands in for a share request, so it may appear after Stop. Other reviews may not.
export function ask(context, { owner, tabId, origin, description, preview, points, site, signal }) {
  const { newId, setTimer, approvals, clients, onChange } = context;
  if (signal?.aborted || (context.paused && !site)) return Promise.resolve(false);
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
      ...(site && { site: true }),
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

export function cancelApprovals(context, matches) {
  for (const [id, pending] of context.approvals) {
    if (matches(pending)) finishApproval(context, id, false);
  }
}

export function cancelTabApprovals(context, tabId) {
  cancelApprovals(context, (pending) => pending.tabId === tabId);
}
