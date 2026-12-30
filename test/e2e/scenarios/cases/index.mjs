import { coverageFiles } from './coverage-files.mjs';
import { coverageInput } from './coverage-input.mjs';
import { coverageTabs } from './coverage-tabs.mjs';
import { hiddenTabInput } from './hidden-tab-input.mjs';
import { hiddenTabKeyboard } from './hidden-tab-keyboard.mjs';
import { idleIndicators } from './idle-indicators.mjs';
import { orphanTabGroups } from './orphan-tab-groups.mjs';
import { actionChanges } from './action-changes.mjs';
import { autoConnectCompanion } from './auto-connect-companion.mjs';
import {
  clickNavigation,
  sidebarAgentChat,
  sidebarPageSharing,
  sidebarPagePicture,
  chromeProtectedPicture,
  firefoxProtectedPicture,
  sidebarSiteIcons,
} from './sidebar-agent-chat.mjs';
import { cancelledScript } from './cancelled-script.mjs';
import { batchAndFormDeadlines } from './batch-and-form-deadlines.mjs';
import { closedShadowRoot } from './closed-shadow-root.mjs';
import { largePageMasks } from './large-page-masks.mjs';
import { customPickers } from './custom-pickers.mjs';
import { dialogsAndLeases } from './dialogs-and-leases.mjs';
import { firefoxNativeReconnect } from './firefox-native-reconnect.mjs';
import { firefoxBackgroundWake } from './firefox-background-wake.mjs';
import { foreignExtensionFrame } from './foreign-extension-frame.mjs';
import { formFillDialog } from './form-fill-dialog.mjs';
import { manualActionGuard } from './manual-action-guard.mjs';
import { pageRecording } from './page-recording.mjs';
import { staleElementIdentity } from './stale-element-identity.mjs';
import { structuredToolErrors, structuredToolTimeout } from './structured-tool-errors.mjs';
import { extendedWaits } from './extended-waits.mjs';
import { longMcpWait } from './long-mcp-wait.mjs';
import { pageWideText } from './page-wide-text.mjs';

import { keychain } from './keychain.mjs';
import { workflowMigration } from './workflow-migration.mjs';
import { slowModel } from './slow-model.mjs';
import { offscreenSidebarReconnect } from './offscreen-sidebar-reconnect.mjs';
import { backgroundSidebar } from './background-sidebar.mjs';
import { nativeTransition } from './native-transition.mjs';
import { browserSwitch } from './browser-switch.mjs';
import { blankFrames } from './blank-frames.mjs';
import { sandboxedCard } from './sandboxed-card.mjs';
import { backgroundHandoff } from './background-handoff.mjs';
import { pageMarkdown } from './page-markdown.mjs';
import { pdfText } from './pdf-text.mjs';
import { captureGeometry } from './capture-geometry.mjs';
import { clipboard } from './clipboard.mjs';
import { crossSiteNavigation } from './cross-site-navigation.mjs';
import { failedNavigation } from './failed-navigation.mjs';
import { leavePrompt, firefoxLeavePrompt } from './leave-prompt.mjs';
import { loginHandoff } from './login-handoff.mjs';
import { networkDetails } from './network-details.mjs';
import { networkRoutes } from './network-routes.mjs';
import { liveConsole } from './live-console.mjs';
import { workerConsole } from './worker-console.mjs';
import { logpoints } from './logpoints.mjs';
import { emulation } from './emulation.mjs';
import { siteStorage } from './site-storage.mjs';
import { performanceTrace } from './performance-trace.mjs';
import { virtualAuthenticator } from './virtual-authenticator.mjs';
import { agentWorkflows } from './agent-workflows.mjs';
import { browserLibrary } from './browser-library.mjs';
import { openSeveralPages } from './open-several-pages.mjs';
import { openAndClick } from './open-and-click.mjs';
import { pageActions } from './page-actions.mjs';
import { engineAccessibilityTree } from './engine-accessibility-tree.mjs';
import { pageTreeDiff } from './page-tree-diff.mjs';
import { parity } from './parity.mjs';
import { partlyCoveredControls } from './partly-covered-controls.mjs';
import { pauseTask } from './pause-task.mjs';
import { popupTargets } from './popup-targets.mjs';
import { pageFetch, webMcpNative, webMcpAvailability } from './page-fetch.mjs';
import { dismissOverlays } from './dismiss-overlays.mjs';
import { elementStyleHighlight } from './element-style-highlight.mjs';
import { evaluateRefFile } from './evaluate-ref-file.mjs';
import { lateDownload } from './late-download.mjs';
import { typeEnter } from './type-enter.mjs';
import { mouseButtons, stopHeldPointer } from './mouse-buttons.mjs';
import { holdReleasedOnTimeout, pressAndHold } from './press-and-hold.mjs';
import { recordClip } from './record-clip.mjs';
import { interruptedRecordings, restartedRecording } from './interrupted-recordings.mjs';
import { repeatedRecords } from './repeated-records.mjs';
import { scrollingLists } from './scrolling-lists.mjs';
import { richText } from './rich-text.mjs';
import { selectors } from './selectors.mjs';
import { openStreams } from './open-streams.mjs';
import { sessionResume } from './session-resume.mjs';
import { sessionWindow } from './session-window.mjs';
import { shortcuts } from './shortcuts.mjs';
import { sleepingTabs } from './sleeping-tabs.mjs';
import { batchPageTools } from './batch-page-tools.mjs';
import { settingsCases } from './settings.mjs';
import { visualDiff } from './visual-diff.mjs';
import { screenshotFormats, zoomedScreenshots } from './zoomed-screenshots.mjs';

export const scenarios = [
  autoConnectCompanion,
  openAndClick,
  idleIndicators,
  orphanTabGroups,
  sidebarAgentChat,
  sidebarPageSharing,
  sidebarPagePicture,
  chromeProtectedPicture,
  firefoxProtectedPicture,
  sidebarSiteIcons,
  clickNavigation,
  crossSiteNavigation,
  failedNavigation,
  leavePrompt,
  firefoxLeavePrompt,
  pageActions,
  engineAccessibilityTree,
  pageTreeDiff,
  captureGeometry,
  zoomedScreenshots,
  screenshotFormats,
  visualDiff,
  batchPageTools,
  recordClip,
  interruptedRecordings,
  restartedRecording,
  loginHandoff,
  browserSwitch,
  nativeTransition,
  shortcuts,
  ...settingsCases,
  selectors,
  repeatedRecords,
  scrollingLists,
  richText,
  clipboard,
  pauseTask,
  networkDetails,
  networkRoutes,
  liveConsole,
  workerConsole,
  logpoints,
  emulation,
  siteStorage,
  performanceTrace,
  virtualAuthenticator,
  agentWorkflows,
  browserLibrary,
  backgroundSidebar,
  keychain,
  workflowMigration,
  slowModel,
  offscreenSidebarReconnect,
  ...parity,
  dialogsAndLeases,
  foreignExtensionFrame,
  batchAndFormDeadlines,
  cancelledScript,
  formFillDialog,
  manualActionGuard,
  pageRecording,
  firefoxNativeReconnect,
  firefoxBackgroundWake,
  closedShadowRoot,
  largePageMasks,
  partlyCoveredControls,
  customPickers,
  staleElementIdentity,
  actionChanges,
  coverageFiles,
  coverageInput,
  coverageTabs,
  popupTargets,
  structuredToolErrors,
  structuredToolTimeout,
  extendedWaits,
  longMcpWait,
  openStreams,
  sessionWindow,
  sessionResume,
  sleepingTabs,
  openSeveralPages,
  hiddenTabInput,
  hiddenTabKeyboard,
  pageWideText,
  blankFrames,
  sandboxedCard,
  backgroundHandoff,
  pageMarkdown,
  mouseButtons,
  stopHeldPointer,
  typeEnter,
  lateDownload,
  evaluateRefFile,
  elementStyleHighlight,
  dismissOverlays,
  pageFetch,
  webMcpAvailability,
  webMcpNative,
  pressAndHold,
  holdReleasedOnTimeout,
  pdfText,
];
