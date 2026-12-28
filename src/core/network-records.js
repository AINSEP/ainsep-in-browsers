import { append } from './activity-log.js';
import {
  createBodyStore,
  headerValue,
  redactBody,
  redactHeaderEntries,
  redactUrl,
  unavailableBody,
} from './network-details.js';

// Metadata follows the buffered entry. Clearing or evicting it removes public lookup access.
const records = new WeakMap();
// One body store per tracked tab bounds the memory its captured bodies hold.
const bodyStores = new WeakMap();

function bodyStore(state) {
  if (!bodyStores.has(state)) bodyStores.set(state, createBodyStore());
  return bodyStores.get(state);
}

export function trackRequest(state, entry, { startedAt, previous, navigation = false }) {
  const requestId = state.newId();
  const url = redactUrl(entry.url);
  const record = {
    ...entry,
    url,
    requestId,
    ...(previous && { redirectFrom: previous.entry.requestId }),
  };
  records.set(record, {
    url,
    keepBody: bodyStore(state),
    page: navigation ? undefined : state.page?.(),
    navigation,
    previous: previous && records.get(previous.entry),
    timing: { startedAt: new Date(startedAt).toISOString() },
    pending: new Set(),
  });
  append(state.network, record);
  return record;
}

function networkPage(newId, { url, startedAt }) {
  return { id: newId(), startedDateTime: new Date(startedAt).toISOString(), title: redactUrl(url), pageTimings: {} };
}

function placeNavigation(buffer, page) {
  const latest = buffer.entries.findLast((entry) => {
    const record = records.get(entry);
    return record.navigation && !record.page && record.url === page.title;
  });
  for (let record = records.get(latest); record && !record.page; record = record.previous) {
    record.page = page;
    page.startedDateTime = record.timing.startedAt;
  }
}

export function networkPageTracking(newId, { url, startedAt, now, buffer }) {
  let page = url && networkPage(newId, { url, startedAt });
  return {
    page: () => page || undefined,
    navigation({ url, timeStamp }) {
      if (!url) return;
      page = networkPage(newId, { url, startedAt: timeStamp ?? now() });
      placeNavigation(buffer, page);
    },
  };
}

export function requestMetadata(entry) {
  return records.get(entry);
}

export function trackBody(entry, pending) {
  const record = requestMetadata(entry);
  record.pending.add(pending);
  void pending.then(() => record.pending.delete(pending));
}

/**
 * @param {{details: Record<string, unknown>}} entry
 * @param {string} side
 * @param {{body: string | undefined, contentType: string | undefined}} captured
 */
export function recordBody(entry, side, { body, contentType }) {
  entry.details[side] = redactBody(body, contentType);
  requestMetadata(entry)?.keepBody(entry.details, side, body?.length ?? 0);
}

export function recordHeaders(entry, side, headers) {
  const record = requestMetadata(entry);
  record[side] = redactHeaderEntries(headers, record.url);
}

function recordTiming(timing) {
  const { startedAt, dnsMs, connectMs, sslMs, sendMs, waitMs, receiveMs, totalMs } = timing;
  return {
    startedAt,
    dnsMs: dnsMs ?? null,
    connectMs: connectMs ?? null,
    sslMs: sslMs ?? null,
    sendMs: sendMs ?? null,
    waitMs: waitMs ?? null,
    receiveMs: receiveMs ?? null,
    totalMs: totalMs ?? null,
  };
}

function omissions({ timing, requestHeaders, responseHeaders, requestBody, responseBody, status }) {
  const missing = Object.fromEntries(
    Object.entries(timing)
      .filter(([, value]) => value === null)
      .map(([name]) => [name, 'browser timing unavailable']),
  );
  if (requestHeaders === null) missing.requestHeaders = 'browser did not expose request headers';
  if (responseHeaders === null) missing.responseHeaders = 'browser did not expose response headers';
  if (status === undefined) missing.status = 'browser did not report a response status';
  if (requestBody.unavailable) missing.requestBody = requestBody.unavailable;
  if (responseBody.unavailable) missing.responseBody = responseBody.unavailable;
  return missing;
}

function bodyDetails(details, complete) {
  return {
    requestBody: details?.requestBody ?? unavailableBody('not captured'),
    responseBody: details?.responseBody ?? unavailableBody(complete ? 'not captured' : 'pending'),
  };
}

function publicRecord(entry) {
  const publicEntry = { ...entry };
  delete publicEntry.origin;
  delete publicEntry.details;
  const meta = requestMetadata(entry);
  const complete = Boolean(meta.complete);
  const record = {
    ...publicEntry,
    url: meta.url,
    page: meta.page,
    requestHeaders: meta.requestHeaders ?? null,
    responseHeaders: meta.responseHeaders ?? null,
    ...bodyDetails(entry.details, complete),
    timing: recordTiming(meta.timing),
    redirectUrl: meta.redirectUrl ?? headerValue(meta.responseHeaders, 'location') ?? '',
    httpVersion: meta.httpVersion,
    transferBytes: meta.transferBytes,
    complete,
    redacted: true,
  };
  return { ...record, omissions: omissions(record) };
}

export async function retainedRequests(state, { requestId, urlPattern }) {
  const matching = state.network.entries.filter((entry) => {
    if (requestId) return entry.requestId === requestId;
    return !urlPattern || requestMetadata(entry).url.includes(urlPattern);
  });
  await Promise.all(matching.flatMap((entry) => [...requestMetadata(entry).pending]));
  return matching.map(publicRecord);
}
