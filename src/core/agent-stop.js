export function runningCounts({ tasks, workflows, visual }, agents = []) {
  const counts = workflows.runningCounts?.() ?? { workflows: 0, recordings: 0 };
  return {
    tasks: tasks?.runningCount() ?? 0,
    agents: agents.length,
    workflows: counts.workflows,
    recordings: counts.recordings + Number(Boolean(visual?.active())),
  };
}

export function stopAgent({ native }, owner, { caller, afterReply } = {}) {
  return { accepted: native.stopClient(owner, caller === undefined || caller === owner ? afterReply : undefined) };
}

export async function stopAgents(ports, { panel, caller, afterReply } = {}) {
  const { controller, workflows, visual, tasks, agentChat } = ports;
  const agents = controller.stateFor(panel).agents ?? [];
  const counts = runningCounts(ports, agents);
  for (const { id } of agents) stopAgent(ports, id, { caller, afterReply });
  agentChat?.stop();
  tasks?.stop();
  controller.stop();
  await Promise.all([workflows.pause(), visual?.stopAll()]);
  return counts;
}
