import english from '../locales/en.json' with { type: 'json' };
import { t } from './panel-copy.js';

const statusKeys = [
  'connected',
  'connecting',
  'disconnected',
  'companionNotInstalled',
  'companionVersionMismatch',
  'historyCompleted',
  'historyStopped',
  'historyFailed',
  'visualReady',
  'shareATabToRecordA',
];
const errorKeys = [
  'panelRestarted',
  'browserWindowTimeout',
  'browserWindowUnknown',
  'backgroundTimeout',
  'sitePermissionDenied',
  'modelPermissionDenied',
  'modelSettingsUnavailable',
  'connectToChat',
  'settingsWriteFailed',
  'reinstallCompanion',
  'activeTabChanged',
  'noPendingHandoff',
  'visualUnavailable',
  'activeTabTimeout',
  'unknownPanelRequest',
  'attachmentReadFailed',
  'invalidWorkflowSteps',
];

// These status and error strings also travel in English on existing background interfaces.
const byEnglish = new Map([...statusKeys, ...errorKeys].map((key) => [english[key], key]));

/** @param {string} message */
export function localizedStatus(message) {
  const key = byEnglish.get(message);
  return key ? t(key) : message;
}

/** @param {string | Error} message */
export function localizedNotice(message) {
  const text = typeof message === 'string' ? message : message.message;
  return errorKeys.includes(text) ? t(text) : localizedStatus(text);
}
