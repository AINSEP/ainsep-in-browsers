import { runningCounts, stopAgent, stopAgents } from './agent-stop.js';
import { saveCompanionProfile } from './native-profile.js';
import { withBrowserDeadline } from './browser-deadline.js';
import { deferReplyEffect } from './reply-effect.js';
import { createUploadStaging } from './native-uploads.js';
import { webUrl } from './urls.js';

const sidebarUpload = 'sidebar';

// Each store has its own deadline and fallback, so one that stalls cannot hold back the rest of the sidebar.
function readStores(url, { browser, notifications, workflows, native, deadline, taskHistory, modelKeys }) {
  return Promise.all([
    deadline(workflows.state(), 'Workflow storage did not respond.').catch(() => undefined),
    native.profile().catch(() => undefined),
    taskHistory && deadline(taskHistory.list(), 'Task history did not respond.').catch(() => []),
    url ? deadline(browser.hasAccess(url), 'Site permissions did not respond.').catch(() => false) : false,
    deadline(notifications.allowed(), 'Alert permissions did not respond.').catch(() => false),
    modelKeys && deadline(modelKeys.list(), 'Saved keys did not respond.').catch(() => undefined),
  ]);
}

async function state({ windowId }, context) {
  const { browser, controller, panel, workflows, native, visual, deadline, pageSharing, tasks: sidebarTasks } = context;
  const active = await deadline(browser.activeTab(windowId), 'activeTabTimeout');
  const url = webUrl(active?.url);
  const [workflowState, companionProfile, tasks, hasSiteAccess, alerts, keys] = await readStores(url, context);
  const state = controller.stateFor(panel, active);
  const pageSendNotice = pageSharing?.takeNotice(windowId);
  return {
    ...state,
    running: runningCounts({ workflows, visual, tasks: sidebarTasks }, state.agents),
    nativeStatus: native.status,
    ...(native.newerCompanion && { newerCompanion: true }),
    nativeEnabled: native.enabled,
    companionProfile,
    ...(native.profileFailure !== undefined && { companionProfileFailed: native.profileFailure }),
    hasSiteAccess,
    alerts,
    ...(pageSendNotice && { pageSendNotice }),
    ...(tasks && { tasks }),
    // Entry details only. Key values stay in the background.
    ...(keys && { keys }),
    ...(sidebarTasks && { chat: sidebarTasks.state(windowId) }),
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
  const { controller, panel, capabilities } = context;
  const { name } = request;
  const args = capabilities.validateCall(name, request.args);
  return runPanelCall(request.id, context, (signal) => controller.call(panel, name, { args, signal }));
}

function checkActiveTab(tab, request) {
  if (tab?.id !== request.tabId) throw new Error('activeTabChanged');
}

const commands = {
  state,
  call,
  'start-chat': ({ windowId, prompt, keyId }, { panel, tasks }) =>
    tasks.start({ windowId, owner: panel, prompt, keyId }),
  'key-save': async (request, { modelKeys }) => ({ keyId: await modelKeys.save(request) }),
  'key-delete': async ({ keyId }, { modelKeys }) => {
    await modelKeys.remove(keyId);
  },
  'key-default': async ({ keyId }, { modelKeys }) => {
    await modelKeys.setDefault(keyId);
  },
  'agent-chat': (request, { agentChat, native }) => agentChat.send(request, native),
  'clear-chat': ({ windowId }, { tasks, agentChat }) => {
    agentChat?.clear(windowId);
    return tasks.clear(windowId);
  },
  cancel: ({ callId }, { calls }) => calls.get(callId)?.abort(),
  share: async (request, { controller, panel }) => {
    await controller.share({ ...request, panel, owner: request.owner || panel });
  },
  'attachment-part': ({ part }, { uploads }) => {
    uploads.receive({ ...part, owner: sidebarUpload });
  },
  attachments: async ({ tabId, origin, files, upload }, { controller, uploads }) => {
    await controller.attachFiles(tabId, origin, files ?? uploads.take(upload, sidebarUpload));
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
    if (!visual) throw new Error('visualUnavailable');
    return visual.start({
      panel,
      tabId,
      windowId,
      followNavigation: followNavigation === true,
      pointerOverlay: pointerOverlay === true,
    });
  },
  'visual-frame': ({ recordingId }, { visual, panel }) => {
    if (!visual) throw new Error('visualUnavailable');
    return visual.frame(panel, recordingId);
  },
  'visual-stop': async ({ recordingId }, { visual, panel }) => {
    await visual?.stopOwned(panel, recordingId);
  },
  stop: (_request, context, afterReply) => stopAgents(context, { panel: context.panel, afterReply }),
  'stop-agent': ({ owner }, context, afterReply) => stopAgent(context, owner, { afterReply }),
  'follow-agent': ({ owner, enabled }, { controller }) => controller.setFollow(owner, enabled === true),
  'send-selection': ({ windowId, owner }, { pageSharing }) => pageSharing.send({ windowId, owner, mode: 'selection' }),
  // Escape and a second press cancel by request id, so the picker must be registered as a call.
  'pick-element': ({ id, windowId, owner }, context) =>
    runPanelCall(id, context, (signal) => context.pageSharing.send({ windowId, owner, signal, mode: 'pick' })),
  'send-page-picture': ({ windowId, owner }, { pageSharing, signal }) =>
    pageSharing.send({ windowId, owner, signal, mode: 'picture' }),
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
  // The sidebar lists requests from every tab, so the answer does not depend on which one is in front.
  'resume-handoff': async (request, { controller }) => {
    if (!controller.resumeHandoff) throw new Error('noPendingHandoff');
    await controller.resumeHandoff(request.handoffId, request.tabId);
  },
  connect: async (_request, { native }) => {
    await native.setEnabled(true);
  },
  disconnect: async (_request, { native }) => {
    await native.setEnabled(false);
  },
  'companion-profile': ({ profile }, context, afterReply) => saveCompanionProfile(context, profile, { afterReply }),
};

async function handleRequest(port, request, context) {
  const effects = [];
  const afterReply = (effect) => {
    effects.push(deferReplyEffect(effect, context.timers));
  };
  try {
    const type = request.type;
    if (typeof type !== 'string' || !Object.hasOwn(commands, type)) throw new Error('unknownPanelRequest');
    const response = commands[type](request, context, afterReply);
    const result = response instanceof Promise ? await response : response;
    if (!context.signal.aborted) port.post({ id: request.id, result });
  } catch (error) {
    if (context.signal.aborted) return;
    try {
      port.post({ id: request.id, error: error.message });
    } catch {
      // A detached panel cannot receive an error reply either.
    }
  } finally {
    for (const effect of effects) effect();
  }
}

function registerOwner(owners, owner) {
  owners.set(owner, (owners.get(owner) ?? 0) + 1);
}

function unregisterOwner({ controller, taskHistory, tasks, panelOwners }, owner) {
  const remaining = panelOwners.get(owner) - 1;
  if (remaining) {
    panelOwners.set(owner, remaining);
    return;
  }
  panelOwners.delete(owner);
  if (!tasks?.hasOwner(owner)) {
    controller.disconnect(owner);
    taskHistory?.disconnect(owner);
  }
}

function routePanelRequest(port, context) {
  return async (request) => {
    if (context.tasks) await context.tasks.ready.catch(() => {});
    if (context.signal.aborted) return;
    const owner = context.tasks?.owner(request.windowId);
    if (owner && owner !== context.panel) {
      unregisterOwner(context, context.panel);
      context.panel = owner;
      registerOwner(context.panelOwners, owner);
    }
    return handleRequest(port, request, context);
  };
}

export function bindPanelConnections(events, services) {
  const {
    panels,
    newId,
    controller,
    visual,
    panelOwners = new Map(),
    timers: { setTimeout, clearTimeout } = {},
  } = services;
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
    // Each connection stages its own large attachment pieces, so they are dropped when the sidebar closes.
    const uploads = createUploadStaging();
    const context = { ...services, panelOwners, deadline, panel, calls, uploads, signal: abort.signal };
    registerOwner(panelOwners, panel);
    panels.add(port);
    port.onClose(() => {
      panels.delete(port);
      abort.abort();
      unregisterOwner(context, context.panel);
      void visual?.stopPanel(context.panel);
    });
    port.onMessage(routePanelRequest(port, context));
  });
}
