import test from 'node:test';
import assert from 'node:assert/strict';

import { runningCounts, stopAgent, stopAgents } from '../../../src/core/agent-stop.js';

test('runningCounts combines tasks, agents, workflows, and visual recordings with safe defaults', () => {
  const full = runningCounts(
    {
      tasks: { runningCount: () => 4 },
      workflows: { runningCounts: () => ({ workflows: 2, recordings: 3 }) },
      visual: { active: () => true },
    },
    [{ id: 'agent:a' }, { id: 'agent:b' }],
  );
  assert.deepEqual(full, { tasks: 4, agents: 2, workflows: 2, recordings: 4 });

  const inactiveVisual = runningCounts(
    {
      tasks: { runningCount: () => 0 },
      workflows: { runningCounts: () => ({ workflows: 1, recordings: 2 }) },
      visual: { active: () => false },
    },
    [{ id: 'agent:a' }],
  );
  assert.deepEqual(inactiveVisual, { tasks: 0, agents: 1, workflows: 1, recordings: 2 });

  const minimal = runningCounts({ workflows: {} });
  assert.deepEqual(minimal, { tasks: 0, agents: 0, workflows: 0, recordings: 0 });

  const undefinedReturns = runningCounts({
    tasks: { runningCount: () => undefined },
    workflows: { runningCounts: () => undefined },
  });
  assert.deepEqual(undefinedReturns, { tasks: 0, agents: 0, workflows: 0, recordings: 0 });
});

test('stopAgent forwards afterReply only when caller is absent or matches owner', () => {
  const calls = [];
  let accept = true;
  const ports = {
    native: {
      stopClient(owner, afterReply) {
        calls.push({ owner, afterReply });
        return accept;
      },
    },
  };
  const afterReply = () => {};

  assert.deepEqual(stopAgent(ports, 'agent:a'), { accepted: true });
  assert.deepEqual(stopAgent(ports, 'agent:a', { afterReply }), { accepted: true });
  assert.deepEqual(stopAgent(ports, 'agent:a', { caller: 'agent:a', afterReply }), { accepted: true });
  assert.deepEqual(stopAgent(ports, 'agent:b', { caller: 'agent:a', afterReply }), { accepted: true });

  accept = false;
  assert.deepEqual(stopAgent(ports, 'agent:c', { caller: 'agent:c', afterReply }), { accepted: false });

  assert.deepEqual(calls, [
    { owner: 'agent:a', afterReply: undefined },
    { owner: 'agent:a', afterReply },
    { owner: 'agent:a', afterReply },
    { owner: 'agent:b', afterReply: undefined },
    { owner: 'agent:c', afterReply },
  ]);
});

test('stopAgents stops other agents without afterReply and defers caller until after cleanup completes', async () => {
  const events = [];
  const pauseGate = Promise.withResolvers();
  const visualGate = Promise.withResolvers();
  const afterReply = () => {};
  let seenPanel;

  const ports = {
    native: {
      stopClient(owner, hook) {
        events.push(`stopClient:${owner}:${hook === afterReply ? 'afterReply' : 'none'}`);
        return true;
      },
    },
    controller: {
      stateFor(panel) {
        seenPanel = panel;
        return {
          agents: [{ id: 'agent:caller' }, { id: 'agent:other-1' }, { id: 'agent:other-2' }],
        };
      },
      stop() {
        events.push('controller.stop');
      },
    },
    workflows: {
      runningCounts: () => ({ workflows: 2, recordings: 1 }),
      async pause() {
        events.push('workflows.pause:start');
        await pauseGate.promise;
        events.push('workflows.pause:done');
      },
    },
    visual: {
      active: () => true,
      async stopAll() {
        events.push('visual.stopAll:start');
        await visualGate.promise;
        events.push('visual.stopAll:done');
      },
    },
    tasks: {
      runningCount: () => 3,
      stop() {
        events.push('tasks.stop');
      },
    },
    agentChat: {
      stop() {
        events.push('agentChat.stop');
      },
    },
  };

  const pending = stopAgents(ports, { panel: 'panel-1', caller: 'agent:caller', afterReply });

  assert.equal(seenPanel, 'panel-1');
  assert.deepEqual(events, [
    'stopClient:agent:other-1:none',
    'stopClient:agent:other-2:none',
    'agentChat.stop',
    'tasks.stop',
    'controller.stop',
    'workflows.pause:start',
    'visual.stopAll:start',
  ]);

  pauseGate.resolve();
  visualGate.resolve();
  const counts = await pending;

  assert.deepEqual(counts, { tasks: 3, agents: 3, workflows: 2, recordings: 2 });
  assert.deepEqual(events, [
    'stopClient:agent:other-1:none',
    'stopClient:agent:other-2:none',
    'agentChat.stop',
    'tasks.stop',
    'controller.stop',
    'workflows.pause:start',
    'visual.stopAll:start',
    'workflows.pause:done',
    'visual.stopAll:done',
    'stopClient:agent:caller:afterReply',
  ]);
});

test('stopAgents stops every agent with afterReply when invoked from sidebar with no caller', async () => {
  const events = [];
  const afterReply = () => {};

  const ports = {
    native: {
      stopClient(owner, hook) {
        events.push({ owner, hasAfterReply: hook === afterReply });
        return true;
      },
    },
    controller: {
      stateFor() {
        return { agents: [{ id: 'agent:a' }, { id: 'agent:b' }] };
      },
      stop() {
        events.push('controller.stop');
      },
    },
    workflows: {
      runningCounts: () => ({ workflows: 0, recordings: 0 }),
      async pause() {
        events.push('workflows.pause');
      },
    },
  };

  const counts = await stopAgents(ports, { panel: 'sidebar', afterReply });

  assert.deepEqual(counts, { tasks: 0, agents: 2, workflows: 0, recordings: 0 });
  assert.deepEqual(events, [
    { owner: 'agent:a', hasAfterReply: true },
    { owner: 'agent:b', hasAfterReply: true },
    'controller.stop',
    'workflows.pause',
  ]);
});

test('stopAgents handles default options, missing optional ports, absent agents array, and non-member caller', async () => {
  const stopped = [];
  let controllerStopped = 0;
  let workflowsPaused = 0;

  const minimalPorts = {
    native: {
      stopClient(owner, hook) {
        stopped.push({ owner, hook });
        return true;
      },
    },
    controller: {
      stateFor: () => ({}),
      stop() {
        controllerStopped += 1;
      },
    },
    workflows: {
      async pause() {
        workflowsPaused += 1;
      },
    },
  };

  const emptyCounts = await stopAgents(minimalPorts);
  assert.deepEqual(emptyCounts, { tasks: 0, agents: 0, workflows: 0, recordings: 0 });
  assert.deepEqual(stopped, []);
  assert.equal(controllerStopped, 1);
  assert.equal(workflowsPaused, 1);

  const afterReply = () => {};
  const nonMemberPorts = {
    ...minimalPorts,
    controller: {
      stateFor: () => ({ agents: [{ id: 'agent:other' }] }),
      stop() {
        controllerStopped += 1;
      },
    },
  };
  const counts = await stopAgents(nonMemberPorts, { caller: 'agent:not-present', afterReply });
  assert.deepEqual(counts, { tasks: 0, agents: 1, workflows: 0, recordings: 0 });
  assert.deepEqual(stopped, [{ owner: 'agent:other', hook: undefined }]);
});

test('stopAgents still stops the calling agent when pausing workflows fails', async () => {
  const stopped = [];
  const ports = {
    native: { stopClient: (owner) => stopped.push(owner) > 0 },
    controller: { stateFor: () => ({ agents: [{ id: 'agent:caller' }] }), stop() {} },
    workflows: { pause: async () => Promise.reject(new Error('Storage failed')) },
  };
  await assert.rejects(stopAgents(ports, { caller: 'agent:caller', afterReply() {} }), /Storage failed/);
  assert.deepEqual(stopped, ['agent:caller']);
});
