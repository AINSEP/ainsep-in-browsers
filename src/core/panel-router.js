import { withBrowserDeadline } from './browser-deadline.js';
import { webUrl } from './urls.js';

async function state({ windowId }, { browser, controller, panel, workflows, native, visual, deadline, taskHistory }) {
  const active = await deadline(browser.activeTab(windowId), 'The browser did not return the active tab.');
  const url = webUrl(active?.url);
  const [embeds, workflowState, companionProfile, tasks, hasSiteAccess] = await Promise.all([
    active ? deadline(controller.embeddedFrames(active.id), 'Embedded frames did not respond.').catch(() => []) : [],
    deadline(workflows.state(), 'Workflow storage did not respond.').catch(() => undefined),
    native.profile().catch(() => undefined),
    taskHistory && deadline(taskHistory.list(), 'Task history did not respond.').catch(() => []),
    url ? deadline(browser.hasAccess(url), 'Site permissions did not respond.').catch(() => false) : false,
  ]);
  return {
    ...controller.stateFor(panel, active),
    embeds,
    nativeStatus: native.status,
    nativeEnabled: native.enabled,
    companionProfile,
    hasSiteAccess,
    ...(tasks && { tasks }),
    visualActive: visual?.active() ?? false,
    workflows: workflowState,
  };
}

async function runPanelCall(id, { calls, signal }, run) {
  const call = new AbortController();
  calls.set(id, call);
  try {
    return await run(AbortSignal.any([signal, call.signal]));
  } finally {
    calls.delete(id);
  }
}

async function call(request, context) {
  const { controller, panel, capabilities, taskHistory } = context;
  const { name, taskId } = request;
  const args = capabilities.validateCall(name, request.args);
  const invoke = (signal) => controller.call(panel, name, { args, signal });
  if (!taskId) return runPanelCall(request.id, context, invoke);
  return runPanelCall(request.id, context, async (signal) => {
    let output;
    try {
      output = await invoke(signal);
      return output;
    } finally {
      const step = { name, tabId: output?.tabId ?? args.tabId, outcome: stepOutcome(output) };
      // Keep browser delivery and the history write independent when storage is full.
      await taskHistory.step({ id: taskId, owner: panel, step })?.catch(() => {});
    }
  });
}

function stepOutcome(output) {
  if (!output) return 'failed';
  return output.dispatched === 'unknown' ? 'unknown' : 'completed';
}

function waitTask({ id }, context) {
  return runPanelCall(id, context, (signal) => context.controller.waitForTask(context.panel, signal));
}

function checkActiveTab(tab, request) {
  if (tab?.id !== request.tabId) throw new Error('The active tab changed.');
}

const commands = {
  state,
  call,
  'wait-task': waitTask,
  'begin-task': ({ prompt }, { panel, taskHistory }) => taskHistory.begin({ owner: panel, prompt }),
  'finish-task': ({ taskId, outcome }, { panel, taskHistory }) =>
    taskHistory.finish({ id: taskId, owner: panel, outcome }),
  cancel: ({ callId }, { calls }) => calls.get(callId)?.abort(),
  share: async (request, { controller, panel }) => {
    await controller.share({ ...request, panel, owner: request.owner || panel });
  },
  'share-embedded': async (request, { browser, controller }) => {
    checkActiveTab(await browser.activeTab(request.windowId), request);
    await controller.shareEmbedded({ ...request, enabled: request.enabled === true });
  },
  attachments: async ({ tabId, origin, files }, { controller }) => {
    await controller.attachFiles(tabId, origin, files);
  },
  'workflow-record': async ({ tabId }, { workflows, panel }) => {
    await workflows.start({ tabId, panel });
  },
  'workflow-save': async ({ name }, { workflows }) => {
    await workflows.saveRecording(name);
  },
  'workflow-cancel': (_request, { workflows }) => {
    workflows.cancelRecording();
  },
  'workflow-check-create': async ({ tabId, name, phrase }, { workflows, panel }) => {
    await workflows.createCheck({ tabId, panel, name, phrase });
  },
  'workflow-run': ({ workflowId, tabId, values }, { workflows, panel, signal }) =>
    workflows.replay({ id: workflowId, tabId, panel, values, signal }),
  'workflow-check': ({ workflowId }, { workflows }) => workflows.check(workflowId),
  'workflow-schedule': async ({ workflowId, minutes }, { workflows }) => {
    await workflows.schedule(workflowId, minutes);
  },
  'workflow-remove': async ({ workflowId }, { workflows }) => {
    await workflows.remove(workflowId);
  },
  'workflow-resume': async (_request, { workflows }) => {
    await workflows.resume();
  },
  'visual-start': ({ tabId, windowId, followNavigation, pointerOverlay }, { visual, panel }) => {
    if (!visual) throw new Error('Clip recording is unavailable in this browser.');
    return visual.start({
      panel,
      tabId,
      windowId,
      followNavigation: followNavigation === true,
      pointerOverlay: pointerOverlay === true,
    });
  },
  'visual-frame': ({ recordingId }, { visual, panel }) => {
    if (!visual) throw new Error('Clip recording is unavailable in this browser.');
    return visual.frame(panel, recordingId);
  },
  'visual-stop': async ({ recordingId }, { visual, panel }) => {
    await visual?.stopOwned(panel, recordingId);
  },
  stop: async (_request, { controller, workflows, visual }) => {
    controller.stop();
    await Promise.all([workflows.pause(), visual?.stopAll()]);
  },
  release: async (request, { browser, controller }) => {
    checkActiveTab(await browser.activeTab(request.windowId), request);
    controller.release(request.tabId);
  },
  review: ({ approvalId, allow }, { controller }) => {
    controller.finishApproval(approvalId, allow === true);
  },
  'take-over': async (request, { browser, controller }) => {
    checkActiveTab(await browser.activeTab(request.windowId), request);
    return controller.takeOver(request.tabId);
  },
  'resume-handoff': async (request, { browser, controller }) => {
    checkActiveTab(await browser.activeTab(request.windowId), request);
    if (!controller.resumeHandoff) throw new Error('No handoff is pending.');
    await controller.resumeHandoff(request.handoffId, request.tabId);
  },
  connect: async (_request, { native }) => {
    await native.setEnabled(true);
  },
  disconnect: async (_request, { native }) => {
    await native.setEnabled(false);
  },
  'companion-profile': async ({ profile }, { native }) => {
    await native.setProfile(profile);
  },
};

async function handleRequest(port, request, context) {
  try {
    const type = request.type;
    if (typeof type !== 'string' || !Object.hasOwn(commands, type)) throw new Error('Unknown panel request.');
    const response = commands[type](request, context);
    const result = response instanceof Promise ? await response : response;
    if (!context.signal.aborted) port.post({ id: request.id, result });
  } catch (error) {
    if (!context.signal.aborted) port.post({ id: request.id, error: error.message });
  }
}

export function bindPanelConnections(events, services) {
  const { panels, newId, controller, taskHistory, visual, timers: { setTimeout, clearTimeout } = {} } = services;
  const deadline = (promise, message) => withBrowserDeadline(promise, message, { setTimeout, clearTimeout });
  events.onPanelConnect((port) => {
    const panel = `panel:${newId()}`;
    const abort = new AbortController();
    const calls = new Map();
    try {
      controller.connect(panel, 'Ainsep sidebar');
    } catch {
      port.disconnect();
      return;
    }
    panels.add(port);
    port.onClose(() => {
      panels.delete(port);
      abort.abort();
      controller.disconnect(panel);
      taskHistory?.disconnect(panel);
      void visual?.stopPanel(panel);
    });
    const context = { ...services, deadline, panel, calls, signal: abort.signal };
    port.onMessage((request) => handleRequest(port, request, context));
  });
}
