import { injectDocument } from './browser.js';
import { indexedDbInventory, indexedDbRead, indexedDbWrite, webStorageOperation } from '../core/page/site-storage.js';
import { redactText, redactField } from '../core/network-details.js';

// Common session and sign-in cookie prefixes in addition to the shared credential-name projection.
const loginName = /session|sign[-_]?in|login|auth|jwt|(?:^|[-_])sid(?:$|[-_])/i;
const hidden = '[redacted]';

async function cookieStore(api, tabId) {
  const tab = await api.tabs.get(tabId);
  if (tab.cookieStoreId) return tab.cookieStoreId;
  const stores = await api.cookies.getAllCookieStores();
  return stores.find(({ tabIds }) => tabIds.includes(tabId))?.id;
}

function sameTopSite(partition, top) {
  try {
    const site = new URL(partition);
    return (
      site.protocol === top.protocol && (top.hostname === site.hostname || top.hostname.endsWith('.' + site.hostname))
    );
  } catch {
    return false;
  }
}

function matchesPartition(cookie, topUrl) {
  const top = new URL(topUrl);
  const { partitionKey, firstPartyDomain } = cookie;
  if (partitionKey?.topLevelSite) return sameTopSite(partitionKey.topLevelSite, top);
  return !firstPartyDomain || top.hostname === firstPartyDomain || top.hostname.endsWith('.' + firstPartyDomain);
}

async function visibleCookies(api, scope, { storeId, firefoxContainers }) {
  const search = { url: scope.url, ...(storeId && { storeId }) };
  if (firefoxContainers) {
    const details = { ...search, firstPartyDomain: null };
    const results = await Promise.all([
      api.cookies.getAll(details),
      api.cookies.getAll({ ...details, partitionKey: {} }),
    ]);
    return results.flat().filter((cookie) => matchesPartition(cookie, scope.topUrl));
  }
  const standard = await api.cookies.getAll(search);
  if (!api.cookies.getPartitionKey) return standard;
  const { tabId, frameId, documentId } = scope;
  const { partitionKey } = await api.cookies.getPartitionKey({ tabId, frameId, documentId });
  if (!partitionKey) return standard;
  const partitioned = await api.cookies.getAll({ ...search, partitionKey });
  return [...standard, ...partitioned];
}

function cookieIdentity({ name, domain, path, hostOnly, storeId, partitionKey, firstPartyDomain }) {
  return JSON.stringify([name, domain, path, hostOnly, storeId, partitionKey, firstPartyDomain]);
}

function cookieEntry(cookie, cookieId) {
  const { name, domain, path, httpOnly, secure, sameSite, expirationDate, hostOnly, partitionKey, firstPartyDomain } =
    cookie;
  const value = httpOnly || loginName.test(name) ? hidden : redactText(redactField(name, cookie.value));
  return {
    cookieId,
    name,
    domain,
    path,
    value,
    httpOnly,
    secure,
    sameSite,
    expirationDate,
    hostOnly,
    partitionKey,
    firstPartyDomain,
    ...(value === hidden && { hidden: true }),
  };
}

function matchCookie(cookies, key, cookieId) {
  const candidates = [...cookies].filter(([id, cookie]) => (cookieId ? id === cookieId : cookie.name === key));
  if (candidates.length > 1) throw new Error('More than one cookie has that name. List cookies and use its cookie ID.');
  return candidates[0];
}

function writeCookie(api, { url, storeId }, input) {
  return api.cookies.set({ url, ...input, ...(storeId && { storeId }) });
}

function expireCookie(api, cookie) {
  const { domain, path, hostOnly, secure, name, storeId, httpOnly, partitionKey, firstPartyDomain } = cookie;
  const host = domain.startsWith('.') ? domain.slice(1) : domain;
  const url = new URL((secure ? 'https://' : 'http://') + host);
  url.pathname = path;
  return api.cookies.set({
    url: url.href,
    name,
    path,
    secure,
    httpOnly,
    value: '',
    ...(!hostOnly && { domain }),
    ...(storeId && { storeId }),
    ...(partitionKey && { partitionKey }),
    ...(firstPartyDomain !== undefined && { firstPartyDomain }),
    // Expire the exact domain/path/partition tuple, including cookies shadowed by another matching name.
    expirationDate: 1,
  });
}

async function editCookies(api, scope, { operation, cookies, storeId, firefoxContainers }) {
  const { action, cookie, key, cookieId, signal } = operation;
  await scope.check();
  signal?.throwIfAborted();
  if (action === 'set') {
    const written = await writeCookie(api, { url: scope.url, storeId }, cookie);
    return { written: Boolean(written), name: cookie.name };
  }
  const selected =
    action === 'clear' ? [...cookies.values()] : [matchCookie(cookies, key, cookieId)?.[1]].filter(Boolean);
  for (const entry of selected) {
    await scope.check();
    signal?.throwIfAborted();
    await expireCookie(api, entry);
  }
  const removed = selected.length ? await countExpired(api, scope, { selected, storeId, firefoxContainers }) : 0;
  return { removed: action === 'clear' ? removed : removed === 1 };
}

async function countExpired(api, scope, { selected, storeId, firefoxContainers }) {
  await scope.check();
  // Expiring a cookie can return no cookie even when Chrome or Firefox removed it successfully.
  const visible = await visibleCookies(api, scope, { storeId, firefoxContainers });
  const remaining = new Set(visible.map(cookieIdentity));
  return selected.filter((entry) => !remaining.has(cookieIdentity(entry))).length;
}

function listCookies(cookies, { offset, limit }) {
  const end = offset + limit;
  const entries = [...cookies].slice(offset, end).map(([id, cookie]) => cookieEntry(cookie, id));
  return { entries, ...(end < cookies.size && { cursor: String(end) }) };
}

async function cookieOperation(api, scope, { operation, firefoxContainers }) {
  const { action, key, cookieId, allocateCookieId } = operation;
  const storeId = await cookieStore(api, scope.tabId);
  const visible = action === 'set' ? [] : await visibleCookies(api, scope, { storeId, firefoxContainers });
  visible.sort((left, right) => cookieIdentity(left).localeCompare(cookieIdentity(right)));
  const cookies = new Map(visible.map((cookie) => [allocateCookieId(cookieIdentity(cookie)), cookie]));
  if (action === 'list') return listCookies(cookies, operation);
  if (action === 'get') {
    const match = matchCookie(cookies, key, cookieId);
    return match ? { found: true, ...cookieEntry(match[1], match[0]) } : { found: false };
  }
  return editCookies(api, scope, { operation, cookies, storeId, firefoxContainers });
}

function pageFunction({ action, area, store }) {
  if (area !== 'indexedDB') return webStorageOperation;
  if (action === 'list') return store ? indexedDbRead : indexedDbInventory;
  return action === 'get' ? indexedDbRead : indexedDbWrite;
}

async function documentStorage(api, scope, operation) {
  const pageInput = { ...operation, origin: scope.origin };
  delete pageInput.signal;
  delete pageInput.allocateCookieId;
  const indexedRecord = operation.area === 'indexedDB' && operation.action === 'get';
  if (indexedRecord) pageInput.limit = 1;
  const result = await injectDocument(api, scope.tabId, {
    documentId: scope.documentId,
    func: pageFunction(pageInput),
    operation: pageInput,
    world: 'MAIN',
  });
  if (!indexedRecord) return result;
  const {
    entries: [entry],
    keyPath,
  } = result;
  return entry ? { found: true, keyPath, ...entry } : { found: false };
}

export function createSiteStorage(api, { firefoxContainers = false } = {}) {
  return (scope, operation) =>
    operation.area === 'cookies'
      ? cookieOperation(api, scope, { operation, firefoxContainers })
      : documentStorage(api, scope, operation);
}
