import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { redactProjection, redactText, redactValue } from '../network-details.js';
import { documentScope, frameScope } from './scopes.js';

// One page keeps storage navigation readable while allowing clients to continue through the entire store.
const defaultLimit = 25;

async function storageDocument(context, owner, { tabId, frameId }) {
  const main = await documentScope(context, owner, tabId);
  if (frameId === undefined || frameId === 0) return { ...main, url: main.href, topUrl: main.href, frameId: 0 };
  const frame = await frameScope(context, owner, { tabId, target: { frameId }, preparedScope: main });
  const [target] = await frame.check();
  return {
    ...frame,
    url: target.url,
    topUrl: main.href,
    frameId,
    features: main.features,
    grantSignal: main.grantSignal,
  };
}

function maskValue(field, value) {
  const redact = redactValue(field, value);
  const masked = typeof redact === 'string' ? redactText(redact) : redactProjection(redact);
  return { value: masked, ...(masked === '[redacted]' && { hidden: true }) };
}

function maskRecord(entry) {
  if (!Object.hasOwn(entry, 'value')) return entry;
  return { ...entry, ...maskValue(typeof entry.key === 'string' ? entry.key : '', entry.value) };
}

function project(result) {
  if (Array.isArray(result.entries)) return { ...result, entries: result.entries.map(maskRecord) };
  return maskRecord(result);
}

function maskDatabaseKey(key, path) {
  if (Array.isArray(key) && Array.isArray(path)) return key.map((part, index) => maskDatabaseKey(part, path[index]));
  const label = typeof path === 'string' ? path.replaceAll('.', ' ') : '';
  const { value } = maskValue(label, key);
  if (Array.isArray(value)) return value.map((part) => maskDatabaseKey(part, undefined));
  if (typeof value === 'number' && redactText(value) !== String(value)) return '[redacted]';
  return value;
}

function maskDatabaseRecord({ keyPath, indexKeyPath, ...record }) {
  const masked = maskRecord(record);
  if (Object.hasOwn(record, 'key')) masked.key = maskDatabaseKey(record.key, keyPath);
  if (Object.hasOwn(record, 'indexKey')) masked.indexKey = maskDatabaseKey(record.indexKey, indexKeyPath);
  return masked;
}

function projectStorage(area, result) {
  if (area !== 'indexedDB') return project(result);
  if (Array.isArray(result.entries)) {
    const { keyPath, indexKeyPath, entries, ...page } = result;
    return { ...page, entries: entries.map((entry) => maskDatabaseRecord({ keyPath, indexKeyPath, ...entry })) };
  }
  return maskDatabaseRecord(result);
}

function storagePage({ cursor, limit = defaultLimit }) {
  const offset = cursor === undefined ? 0 : Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0 || (cursor !== undefined && String(offset) !== cursor))
    throw new BrowserToolError('Invalid storage cursor.', toolFailures.invalidCombination);
  return { offset, limit };
}

function cookieIds(scope, newId) {
  return scope.features.start('cookie-identities', {
    create: async () => {
      const ids = new Map();
      const value = (identity) => {
        if (!ids.has(identity)) ids.set(identity, newId());
        return ids.get(identity);
      };
      return { value, dispose: () => ids.clear() };
    },
  });
}

export async function manageStorage(context, owner, { input, signal }) {
  if (!context.siteStorage)
    throw new BrowserToolError('Site storage is unavailable in this browser.', toolFailures.unsupportedCapability);
  const { area, tabId, action } = input;
  const scope = await storageDocument(context, owner, input);
  signal?.throwIfAborted();
  const allocateCookieId = area === 'cookies' ? await cookieIds(scope, context.newId) : undefined;
  const operation = { ...input, ...storagePage(input), allocateCookieId, signal };
  const result = await context.siteStorage(scope, operation);
  scope.grantSignal.throwIfAborted();
  await scope.check();
  return {
    tabId,
    area,
    action,
    ...projectStorage(area, result),
    ...(action === 'list' && { offset: operation.offset }),
    untrustedPageContent: true,
  };
}
