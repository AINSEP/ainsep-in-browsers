import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { encodedSize, textPage } from '../bounded-text.js';
import { redactProjection, redactText, redactField } from '../network-details.js';
import { documentScope, frameScope } from './scopes.js';

// One page keeps storage navigation readable while allowing clients to continue through the entire store.
const defaultLimit = 25;
// A reply repeats its result inside the 1 MiB message limit, so a longer value is read in pages.
const wholeValueBytes = 384 * 1024;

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
  const redact = redactField(field, value);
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

function pageValue(result, { action, offset, maxChars }) {
  if (action !== 'get' || result.value === undefined) return result;
  if (offset === undefined && maxChars === undefined && encodedSize(result.value) <= wholeValueBytes) return result;
  const json = typeof result.value !== 'string';
  const page = textPage(json ? JSON.stringify(result.value) : result.value, { offset, maxChars });
  return {
    ...result,
    value: page.text,
    ...(json && { valueEncoding: 'json' }),
    valueOffset: page.offset,
    ...(page.nextOffset !== undefined && { nextOffset: page.nextOffset }),
  };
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
    ...pageValue(projectStorage(area, result), input),
    ...(action === 'list' && { offset: operation.offset }),
    untrustedPageContent: true,
  };
}
