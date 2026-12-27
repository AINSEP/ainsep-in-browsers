import { matchesUrl } from './urls.js';

const framingHeaders = new Set(['content-encoding', 'content-length', 'transfer-encoding']);
// These final HTTP statuses cannot carry a response body.
const bodyless = new Set([204, 205, 304]);

export function canReplaceBody(method, status) {
  // Provisional responses leave the request open for a final status and cannot carry a replacement body.
  return method !== 'HEAD' && status >= 200 && !bodyless.has(status);
}

export function responseHeaders(upstream, overrides) {
  const names = new Set(overrides.map(({ name }) => name.toLowerCase()));
  const inherited = upstream.filter(({ name }) => !names.has(name.toLowerCase()));
  return [...inherited, ...overrides].filter(({ name }) => !framingHeaders.has(name.toLowerCase()));
}

function applies(rule, { url, method, type }) {
  const urlMatches = rule.match === 'exact' ? rule.url === url : matchesUrl(rule.url, url);
  return (
    urlMatches &&
    (!rule.method || rule.method === method) &&
    (!rule.resourceTypes.length || rule.resourceTypes.includes(type))
  );
}

function describe({ routeId, action, url, match, method, resourceTypes, hits }) {
  return { routeId, action, url, match, method, resourceTypes, hits, upstreamRequest: action === 'replaceBody' };
}

export function createRouteRules(newId) {
  const rules = new Map();
  let snapshot = [];
  function changed() {
    snapshot = [...rules.values()];
  }
  return {
    add({ url, match = 'glob', method, resourceTypes = [], action, response }) {
      const routeId = newId();
      const rule = {
        routeId,
        action,
        url,
        match,
        method: method?.toUpperCase(),
        resourceTypes: resourceTypes.map((type) => type.toLowerCase()),
        response,
        hits: 0,
      };
      rules.set(routeId, rule);
      changed();
      return { ...describe(rule), installed: true };
    },
    list: () => snapshot.map(describe),
    match: (request) => snapshot.find((rule) => applies(rule, request)),
    remove(routeId) {
      const removed = rules.delete(routeId);
      changed();
      return removed;
    },
    clear() {
      const removed = rules.size;
      rules.clear();
      changed();
      return removed;
    },
  };
}

export function appliedRoute(rule, status) {
  rule.hits++;
  return {
    routeId: rule.routeId,
    action: rule.action,
    upstreamRequest: rule.action === 'replaceBody',
    ...(status !== undefined && { status }),
  };
}
