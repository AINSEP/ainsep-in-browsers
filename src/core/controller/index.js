import { finishApproval } from './approvals.js';
import { call } from './dispatch.js';
import { restoreSidebar, sidebarCheckpoint } from './sidebar-session.js';
import { embeddedFrames, shareEmbedded, visualScope } from './scopes.js';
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

/** @param {Pick<import('../ports.js').Ports, 'browser' | 'files' | 'dialogs' | 'nativeInput' | 'capture' | 'diagnostics' | 'devtools'> & import('../ports.js').AgentServices} ports */
export function createController(
  { browser, files, dialogs, nativeInput, capture, diagnostics, devtools, shortcuts, recording, taskHistory },
  {
    onChange = () => {},
    onOperation = () => {},
    onInvalidated = () => {},
    onDisconnect = () => {},
    reviewActions = false,
    now = Date.now,
    setTimeout: setTimer = setTimeout,
    clearTimeout: clearTimer = clearTimeout,
    newId = () => crypto.randomUUID(),
  } = {},
) {
  const context = {
    browser,
    files,
    dialogs,
    nativeInput,
    capture,
    diagnostics,
    devtools,
    shortcuts,
    recording,
    taskHistory,
    onChange,
    onOperation,
    onInvalidated,
    onDisconnect,
    reviewActions,
    now,
    setTimer,
    clearTimer,
    newId,
    tabs: new Map(),
    clients: new Map(),
    requests: new Map(),
    approvals: new Map(),
    busy: new Set(),
    taskPauses: new Map(),
    hiddenGlow: new Map(),
    activity: [],
    paused: false,
    stopEpoch: 0,
  };
  return bindController(context);
}

function bindController(context) {
  return {
    connect: connect.bind(null, context),
    waitForTask: waitForTask.bind(null, context),
    disconnect: disconnect.bind(null, context),
    sidebarCheckpoint: sidebarCheckpoint.bind(null, context),
    restoreSidebar: restoreSidebar.bind(null, context),
    share: share.bind(null, context),
    shareEmbedded: shareEmbedded.bind(null, context),
    embeddedFrames: embeddedFrames.bind(null, context),
    stop: stop.bind(null, context),
    release: release.bind(null, context),
    call(owner, name, /** @type {import('./dispatch.js').CallOptions} */ { args, signal, checkpoint, upload } = {}) {
      return call(context, owner, { name, args, signal, checkpoint, upload });
    },
    tabChanged: tabChanged.bind(null, context),
    frameChanged: frameChanged.bind(null, context),
    stateFor: stateFor.bind(null, context),
    finishApproval: finishApproval.bind(null, context),
    attachFiles: (tabId, origin, files) => attachFiles(context, tabId, { origin, files }),
    visualScope: visualScope.bind(null, context),
    completeHandoffAfterNavigation: completeHandoffAfterNavigation.bind(null, context),
    takeOver: takeOver.bind(null, context),
    resumeHandoff: resumeHandoff.bind(null, context),
  };
}
