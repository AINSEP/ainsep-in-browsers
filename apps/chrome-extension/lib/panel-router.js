import { validatePlatformCall } from '../protocol/capabilities.js';
import { withBrowserDeadline } from './browser-deadline.js';
import { webUrl } from './urls.js';

async function state({ windowId }, { browser, controller, panel, workflows, native, visual }) {
  const active = await withBrowserDeadline(browser.activeTab(windowId), 'The browser did not return the active tab.');
  const url = webUrl(active?.url);
  const [embeds, workflowState, companionProfile, hasSiteAccess] = await Promise.all([
    active
      ? withBrowserDeadline(controller.embeddedFrames(active.id), 'Embedded frames did not respond.').catch(() => [])
      : [],
    withBrowserDeadline(workflows.state(), 'Workflow storage did not respond.').catch(() => undefined),
    native.profile().catch(() => undefined),
    url ? withBrowserDeadline(browser.hasAccess(url), 'Site permissions did not respond.').catch(() => false) : false,
  ]);
  return {
    ...controller.stateFor(panel, active),
    embeds,
    nativeStatus: native.status,
    nativeEnabled: native.enabled,
    companionProfile,
    hasSiteAccess,
    visualActive: visual?.active() ?? false,
    workflows: workflowState,
  };
}

async function call(request, { calls, controller, panel, platform, signal }) {
  const call = new AbortController();
  calls.set(request.id, call);
  try {
    const args = validatePlatformCall(platform, request.name, request.args);
    return await controller.call(panel, request.name, args, AbortSignal.any([signal, call.signal]));
  } finally {
    calls.delete(request.id);
  }
}

function checkActiveTab(tab, request) {
  if (tab?.id !== request.tabId) throw new Error('The active tab changed.');
}

const commands = {
  state,
  call,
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
    if (!context.signal.aborted) port.postMessage({ id: request.id, result });
  } catch (error) {
    if (!context.signal.aborted) port.postMessage({ id: request.id, error: error.message });
  }
}

export function bindPanelConnections(runtime, panelPath, services) {
  const { panels, newId, controller, visual } = services;
  runtime.onConnect.addListener((port) => {
    if (port.name !== 'ainsep-panel' || port.sender?.url !== runtime.getURL(panelPath)) return;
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
    port.onDisconnect.addListener(() => {
      panels.delete(port);
      abort.abort();
      controller.disconnect(panel);
      void visual?.stopPanel(panel);
    });
    const context = { ...services, panel, calls, signal: abort.signal };
    port.onMessage.addListener((request) => handleRequest(port, request, context));
  });
}
