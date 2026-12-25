export function runningCounts({ tasks, workflows, visual }, agents = []) {
  const counts = workflows.runningCounts?.() ?? { workflows: 0, recordings: 0 };
  return {
    tasks: tasks?.runningCount() ?? 0,
    agents: agents.length,
    workflows: counts.workflows,
    recordings: counts.recordings + Number(Boolean(visual?.active())),
  };
}

/**
 * @typedef {object} StopOptions
 * @property {string} [caller]
 * @property {import('./reply-effect.js').AfterReply} [afterReply]
 */

/** @param {StopOptions} [options] */
export function stopAgent(ports, owner, options = {}) {
  const { caller, afterReply } = options;
  const { native } = ports;
  return { accepted: native.stopClient(owner, caller === undefined || caller === owner ? afterReply : undefined) };
}

function stopOtherAgents(ports, agents, { caller, afterReply }) {
  let deferCaller = false;
  for (const { id } of agents) {
    if (caller !== undefined && id === caller) deferCaller = true;
    else stopAgent(ports, id, { caller, afterReply });
  }
  return deferCaller;
}

/** @param {StopOptions & { panel?: string }} [options] */
export async function stopAgents(ports, options = {}) {
  const { panel, caller, afterReply } = options;
  const { controller, workflows, visual, tasks, agentChat, pageSharing } = ports;
  const agents = controller.stateFor(panel).agents ?? [];
  const counts = runningCounts(ports, agents);
  const deferCaller = stopOtherAgents(ports, agents, { caller, afterReply });
  pageSharing?.stop();
  agentChat?.stop();
  tasks?.stop();
  controller.stop();
  try {
    await Promise.all([workflows.pause(), visual?.stopAll()]);
  } finally {
    // The calling agent is stopped last so it can read the reply, and must still stop when cleanup fails.
    if (deferCaller) stopAgent(ports, caller, { caller, afterReply });
  }
  return counts;
}
