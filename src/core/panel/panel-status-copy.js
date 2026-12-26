import english from '../locales/en.json' with { type: 'json' };
import { setPanelRaw, setPanelText, t } from './panel-copy.js';

const statusKeys = [
  'connected',
  'connecting',
  'disconnected',
  'companionNotInstalled',
  'companionVersionMismatch',
  'historyCompleted',
  'historyStopped',
  'historyFailed',
  'historyRunning',
  'historyInterrupted',
  'visualReady',
  'visualShareFirst',
];
const errorKeys = [
  'panelRestarted',
  'browserWindowTimeout',
  'browserWindowUnknown',
  'backgroundTimeout',
  'sitePermissionDenied',
  'modelPermissionDenied',
  'modelSettingsUnavailable',
  'modelProviderSilent',
  'modelProviderUnreachable',
  'modelReplyUnreadable',
  'modelReplyInvalidJson',
  'modelConnectionClosed',
  'connectToChat',
  'settingsWriteFailed',
  'agentTabOpenFailed',
  'pagePickInstruction',
  'pageSendNoAgent',
  'pageSendNoSelection',
  'pageSendUnavailable',
  'pageSendComplete',
  'pageSendTooLarge',
  'pagePictureUnavailable',
  'pagePictureUseMenu',
  'reinstallCompanion',
  'reloadExtension',
  'activeTabChanged',
  'noPendingHandoff',
  'visualUnavailable',
  'activeTabTimeout',
  'unknownPanelRequest',
  'attachmentReadFailed',
  'invalidWorkflowSteps',
  'chooseAModelProvider',
  'enterAModelId',
  'enterTheGeminiModelIdWithoutA',
  'useAnHttpsEndpointOrALocal',
  'theModelReturnedAnEmptyReply',
  'thisToolIsUnavailableInTheSidebar',
  'enterAnApiKeyInModelSettings',
  'useAnHttpSStartPageWith',
  'keepTheExistingShortcutKindWhenEditing',
  'chooseASharedTabToRunThe',
  'theShortcutWasRemoved',
  'thisUrlCannotBeSavedAsA',
  'theTabIsOutsideTheSavedSite',
  'thePageDidNotFinishLoading',
  'shareThisTabWithTheSidebarFirst',
  'thisSiteHasNotBeenShared',
  'openAStartingPageWithNoQuery',
  'recordAtLeastOneActionFirst',
  'recordingHasAlreadyEnded',
  'chooseAPageWithNoQueryOr',
  'finishTheCurrentWorkflowFirst',
  'theRecordedWorkflowWasRemoved',
  'theTabIsOutsideTheRecordedPage',
  'selectTheFilesForThisWorkflowIn',
  'deliveryCouldNotBeConfirmedCheckThe',
  'theSitePermissionWasRevoked',
  'anotherWorkflowWasActive',
  'thePageRedirectedAwayFromTheSaved',
  'chooseHourlyDailyOrWeekly',
  'theWorkflowWasRemoved',
  'keyGone',
  'keyNameRequired',
  'keyRequired',
  'keyReenter',
  'keyChoose',
  'keySessionLost',
  'keyCompanionNeeded',
  'keyNotFound',
];

// These status and error strings also travel in English on existing background interfaces.
const byEnglish = new Map([...statusKeys, ...errorKeys].map((key) => [english[key], key]));

/** @param {string} message */
export function localizedStatus(message) {
  const key = byEnglish.get(message);
  return key ? t(key) : message;
}

function noticeKey(text) {
  return errorKeys.includes(text) ? text : byEnglish.get(text);
}

/** @param {string | Error} message */
function noticeText(message) {
  return typeof message === 'string' ? message : message.message;
}

/** @param {string | Error} message */
export function localizedNotice(message) {
  const text = noticeText(message);
  const key = noticeKey(text);
  return key ? t(key) : text;
}

/** @param {string | Error} message */
export function setPanelNotice(node, message) {
  const text = noticeText(message);
  const key = noticeKey(text);
  if (key) setPanelText(node, key);
  else setPanelRaw(node, text);
}
