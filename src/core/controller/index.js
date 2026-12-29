import { validateCall as validateCommonCall } from '../../protocol/tools.js';
import { createArtifacts } from '../file-export.js';
import { setFollow, setGroupName } from './agent-glow.js';
import { finishApproval, watchApprovals } from './approvals.js';
import { callFromSession } from './dispatch.js';
import { pageLoadFailed } from './load-failures.js';
import { popupOpened, tabClosed } from './popups.js';
import { restoreSidebar, sidebarCheckpoint } from './sidebar-session.js';
import { bindDialogWatches } from './dialog-watches.js';
import { bindAgentSessionCheckpoint } from './session-keys.js';
import { grantScope, visualScope } from './scopes.js';
import { capturePagePicture, retainPagePicture } from './page-picture.js';
import {
  attachFiles,
  connect,
  completeHandoffAfterNavigation,
  disconnect,
  frameChanged,
  release,
  resumeHandoff,
  share,
  stateFor,
  stop,
  tabChanged,
  takeOver,
  waitForTask,
} from './sessions.js';

export { childTarget } from './scopes.js';

/** @param {Pick<import('../ports.js').Ports, 'browser' | 'files' | 'clipboard' | 'notifications' | 'nativeInput' | 'capture' | 'diagnostics' | 'devtools' | 'emulation' | 'siteStorage' | 'performance' | 'engineTrace' | 'authenticators' | 'library'> & {dialogs?: import('../ports.js').DialogTracker, sessionStorage?: import('../ports.js').StorageArea} & import('../ports.js').AgentServices} ports */
export function createController(ports, options = {}) {
  const settings = controllerSettings(options);
  const tabs = new Map();
  const context = {
    ...ports,
    ...settings,
    validateCall: options.validateCall ?? validateCommonCall,
    artifacts: createArtifacts(settings),
    tabs,
    dialogs: ports.dialogs && bindDialogWatches(ports.dialogs, tabs),
    retiringGrants: new Map(),
    newGrantId: options.newGrantId ?? (() => crypto.randomUUID()),
    clients: new Map(),
    clientApprovals: new Set(),
    requests: new Map(),
    approvals: new Map(),
    approvalWatchers: new Set(),
    busy: new Map(),
    iconWatchers: new Set(),
    clickNavigations: new Map(),
    popupShares: new Map(),
    tabOpeners: new Map(),
    loadFailures: new Map(),
    taskPauses: new Map(),
    agentSteps: new Map(),
    agentColors: new Map(),
    follow: { owner: undefined, tabs: new Map() },
    groupSessions: new Map(),
    nextGroupOrdinal: 0,
    sessionKeys: new Map(),
    endedSessions: new Map(),
    activity: [],
    paused: false,
    stopEpoch: 0,
    sessionCheckpoint: undefined,
  };
  if (ports.sessionStorage) {
    context.sessionCheckpoint = bindAgentSessionCheckpoint(context, ports.sessionStorage);
    context.onChange = () => {
      settings.onChange();
      void context.sessionCheckpoint.save();
    };
  }
  return bindController(context);
}

function controllerSettings({
  onChange = () => {},
  onOperation = () => {},
  onInvalidated = () => {},
  onDisconnect = () => {},
  reportChanges = true,
  now = Date.now,
  setTimeout: setTimer = setTimeout,
  clearTimeout: clearTimer = clearTimeout,
  newId = () => crypto.randomUUID(),
}) {
  return {
    onChange,
    onOperation,
    onInvalidated,
    onDisconnect,
    reportChanges,
    now,
    setTimer,
    clearTimer,
    newId,
  };
}

function bindController(context) {
  return {
    connect(owner, label, { clientApprovals = false } = {}) {
      if (clientApprovals) context.clientApprovals.add(owner);
      connect(context, owner, label);
    },
    agentSessionKey: (owner) => context.sessionKeys.get(owner),
    waitForTask: waitForTask.bind(null, context),
    disconnect: disconnect.bind(null, context),
    sidebarCheckpoint: sidebarCheckpoint.bind(null, context),
    restoreSidebar: restoreSidebar.bind(null, context),
    share: share.bind(null, context),
    stop: stop.bind(null, context),
    release: (tabId) => release(context, tabId, { announce: true }),
    sharedTabs: () => context.tabs.size,
    shareReference(owner, { tabId, documentId, refs }) {
      const tab = context.tabs.get(tabId);
      if (tab?.owner !== owner) return undefined;
      return refs.find((ref) => tab.refs.get(ref)?.documentId === documentId);
    },
    capturePagePicture: capturePagePicture.bind(null, context),
    retainPagePicture: retainPagePicture.bind(null, context),
    setFollow: setFollow.bind(null, context),
    setGroupName: setGroupName.bind(null, context),
    call(owner, name, /** @type {import('./dispatch.js').CallOptions} */ options = {}) {
      return callFromSession(context, owner, { ...options, name });
    },
    tabChanged: tabChanged.bind(null, context),
    popupOpened: popupOpened.bind(null, context),
    tabClosed: tabClosed.bind(null, context),
    frameChanged: frameChanged.bind(null, context),
    pageLoadFailed: pageLoadFailed.bind(null, context),
    stateFor: stateFor.bind(null, context),
    finishApproval: finishApproval.bind(null, context),
    watchApprovals: watchApprovals.bind(null, context),
    attachFiles: (tabId, origin, files) => attachFiles(context, tabId, { origin, files }),
    grantScope: grantScope.bind(null, context),
    visualScope: visualScope.bind(null, context),
    completeHandoffAfterNavigation: completeHandoffAfterNavigation.bind(null, context),
    takeOver: takeOver.bind(null, context),
    resumeHandoff: resumeHandoff.bind(null, context),
  };
}
