import { createBrowser, webUrl } from './lib/browser.js';
import { createController } from './lib/controller.js';
import { createNativeCompanion } from './lib/native-companion.js';
import { createWorkflows } from './lib/workflows.js';
import { createVisualRecording } from './lib/visual-recording.js';

import { createDialogTracker } from './lib/dialogs.js';
import { createTabActions } from './lib/tabs.js';
import { createInteractionDriver } from './lib/interactions.js';
import { extensionApi as chrome, platform } from './lib/extension-api.js';
import { validatePlatformCall } from './protocol/capabilities.js';
import { withBrowserDeadline } from './lib/browser-deadline.js';

const dialogs = platform === 'chrome' ? createDialogTracker(chrome, { onChange: () => notify() }) : undefined;
const browser = { ...createBrowser(chrome, platform), ...createTabActions(chrome),
  ...(platform === 'chrome' && { ...createInteractionDriver(chrome), dialogs }) };
const panels = new Set();
const notify = () => {
  for (const panel of panels) {
    try { panel.postMessage({ event: 'changed' }); } catch { panels.delete(panel); }
  }
};
const controller = createController(browser, {
  onChange: notify,
  onOperation: (event) => workflows.record(event),
  onInvalidated: (tabId, reason) => {
    if (reason === 'navigating') void visual?.navigation(tabId);
    else void visual?.stopTab(tabId);
    void dialogs?.stop(tabId)?.catch(() => {});
  },
});
const visual = browser.openCapture ? createVisualRecording({ browser, controller, action: chrome.action, onChange: notify }) : undefined;
const workflows = createWorkflows({
  browser, controller, storage: chrome.storage.local, alarms: chrome.alarms, onChange: notify,
  notify: async (title, message) => {
    if (await chrome.permissions.contains({ permissions: ['notifications'] })) {
      await chrome.notifications.create({ type: 'basic', title, message, iconUrl: 'icons/128.png' });
    }
  },
});
chrome.alarms.onAlarm.addListener((alarm) => { workflows.onAlarm(alarm).catch(console.error); });
chrome.webNavigation.onCompleted.addListener((event) => { workflows.pageLoaded(event).catch(() => {}); });
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type === 'ainsep-recorded-step' && sender.id === chrome.runtime.id) workflows.receive(message, sender);
});
workflows.restoreAlarms().catch(console.error);
const native = createNativeCompanion(chrome, { platform, controller, onChange: notify });
chrome.runtime.onStartup.addListener(native.restore);
void native.restore();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ainsep-panel' || port.sender?.url !== chrome.runtime.getURL('panel.html')) return;
  const panel = `panel:${crypto.randomUUID()}`;
  const abort = new AbortController();
  const calls = new Map();
  try { controller.connect(panel, 'Ainsep sidebar'); } catch { port.disconnect(); return; }
  panels.add(port);
  port.onDisconnect.addListener(() => {
    panels.delete(port);
    abort.abort();
    controller.disconnect(panel);
    void visual?.stopPanel(panel);
  });
  port.onMessage.addListener(async (request) => {
    try {
      let result;
      switch (request.type) {
        case 'state':
          {
            const active = await withBrowserDeadline(browser.activeTab(request.windowId), 'The browser did not return the active tab.');
            const url = webUrl(active?.url);
            const [embeds, workflowState, companionProfile, hasSiteAccess] = await Promise.all([
              active ? withBrowserDeadline(controller.embeddedFrames(active.id), 'Embedded frames did not respond.').catch(() => []) : [],
              withBrowserDeadline(workflows.state(), 'Workflow storage did not respond.').catch(() => undefined),
              native.profile().catch(() => undefined),
              url ? withBrowserDeadline(browser.hasAccess(url), 'Site permissions did not respond.').catch(() => false) : false,
            ]);
            result = { ...controller.stateFor(panel, active), embeds, nativeStatus: native.status,
              nativeEnabled: native.enabled, companionProfile, hasSiteAccess,
              visualActive: visual?.active() ?? false, workflows: workflowState };
          }
          break;
        case 'share':
          await controller.share({ ...request, panel, owner: request.owner || panel });
          break;
        case 'share-embedded':
          if ((await browser.activeTab(request.windowId))?.id !== request.tabId) throw new Error('The active tab changed.');
          await controller.shareEmbedded({ ...request, enabled: request.enabled === true });
          break;
        case 'call':
          {
            const call = new AbortController();
            calls.set(request.id, call);
            try {
              const args = validatePlatformCall(platform, request.name, request.args);
              result = await controller.call(panel, request.name, args, AbortSignal.any([abort.signal, call.signal]));
            } finally {
              calls.delete(request.id);
            }
          }
          break;
        case 'cancel':
          calls.get(request.callId)?.abort();
          break;
        case 'attachments':
          await controller.attachFiles(request.tabId, request.origin, request.files);
          break;
        case 'workflow-record':
          await workflows.start({ tabId: request.tabId, panel });
          break;
        case 'workflow-save':
          await workflows.saveRecording(request.name);
          break;
        case 'workflow-cancel':
          workflows.cancelRecording();
          break;
        case 'workflow-check-create':
          await workflows.createCheck({ tabId: request.tabId, panel, name: request.name, phrase: request.phrase });
          break;
        case 'workflow-run':
          result = await workflows.replay({ id: request.workflowId, tabId: request.tabId, panel, values: request.values, signal: abort.signal });
          break;
        case 'workflow-check':
          result = await workflows.check(request.workflowId);
          break;
        case 'workflow-schedule':
          await workflows.schedule(request.workflowId, request.minutes);
          break;
        case 'workflow-remove':
          await workflows.remove(request.workflowId);
          break;
        case 'workflow-resume':
          await workflows.resume();
          break;
        case 'visual-start':
          if (!visual) throw new Error('Clip recording is unavailable in this browser.');
          result = await visual.start({ panel, tabId: request.tabId, windowId: request.windowId,
            followNavigation: request.followNavigation === true, pointerOverlay: request.pointerOverlay === true });
          break;
        case 'visual-frame':
          if (!visual) throw new Error('Clip recording is unavailable in this browser.');
          result = await visual.frame(panel, request.recordingId);
          break;
        case 'visual-stop':
          await visual?.stopOwned(panel, request.recordingId);
          break;
        case 'stop':
          controller.stop();
          await Promise.all([workflows.pause(), visual?.stopAll()]);
          break;
        case 'release':
          if ((await browser.activeTab(request.windowId))?.id !== request.tabId) throw new Error('The active tab changed.');
          controller.release(request.tabId);
          break;
        case 'review':
          controller.finishApproval(request.approvalId, request.allow === true);
          break;
        case 'resume-handoff':
          if ((await browser.activeTab(request.windowId))?.id !== request.tabId) throw new Error('The active tab changed.');
          if (!controller.resumeHandoff) throw new Error('No handoff is pending.');
          await controller.resumeHandoff(request.handoffId, request.tabId);
          break;
        case 'connect':
          await native.setEnabled(true);
          break;
        case 'disconnect':
          await native.setEnabled(false);
          break;
        case 'companion-profile':
          await native.setProfile(request.profile);
          break;
        default:
          throw new Error('Unknown panel request.');
      }
      if (!abort.signal.aborted) port.postMessage({ id: request.id, result });
    } catch (error) {
      if (!abort.signal.aborted) port.postMessage({ id: request.id, error: error.message });
    }
  });
});

chrome.tabs.onRemoved.addListener((id) => controller.release(id));
chrome.tabs.onReplaced?.addListener((_added, removed) => controller.release(removed));
chrome.tabs.onUpdated.addListener((id, changes) => {
  controller.tabChanged(id, changes);
  if (changes.url || changes.title || changes.status) notify();
});
chrome.tabs.onActivated.addListener(notify);
chrome.debugger?.onDetach.addListener(({ tabId }) => { void visual?.stopTab(tabId); });
chrome.webNavigation.onCommitted.addListener((event) => {
  controller.frameChanged(event);
  if (event.frameId === 0) {
    void visual?.navigation(event.tabId);
    void dialogs?.stop(event.tabId)?.catch(() => {});
  }
});
chrome.permissions.onRemoved.addListener(notify);
if (platform === 'firefox') {
  chrome.action.onClicked.addListener(() => { void chrome.sidebarAction.open().catch(() => {}); });
} else {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}
