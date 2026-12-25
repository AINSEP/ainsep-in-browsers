// The debugger parses the condition in the hit script's lexical scope. The outer condition always returns false.
// JSON encoding keeps user text and expressions from changing the condition's structure.
function breakpointCondition(marker, point) {
  const { logpointId, message, expressions = [] } = point;
  const args = JSON.stringify([marker, logpointId, message]);
  const sources = JSON.stringify(expressions);
  return `(() => {
    try {
      const values = ${sources}.map((source) => {
        try { return eval(source); } catch { return '[expression unavailable]'; }
      });
      console.debug(...${args}, ...values);
    } catch {}
    return false;
  })()`;
}

function publicLocation({ lineNumber, columnNumber }) {
  // The DevTools protocol counts from zero. Tool coordinates match lines visible in a source editor.
  return { line: lineNumber + 1, column: columnNumber + 1 };
}

function publicPoint({ locations, logpointId }) {
  return { logpointId, state: locations.length ? 'resolved' : 'pending', locations: locations.map(publicLocation) };
}

function uniqueLocation(locations, location) {
  return !locations.some(
    ({ scriptId, lineNumber, columnNumber }) =>
      scriptId === location.scriptId && lineNumber === location.lineNumber && columnNumber === location.columnNumber,
  );
}

async function install(lease, marker, point) {
  return lease.send('Debugger.setBreakpointByUrl', {
    url: point.url,
    lineNumber: point.line - 1,
    columnNumber: (point.column ?? 1) - 1,
    condition: breakpointCondition(marker, point),
  });
}

function createPoints(lease, { newId, signal, marker }) {
  const points = new Map();
  const vendor = new Map();
  async function remove(id) {
    const point = points.get(id);
    if (!point) return false;
    await lease.send('Debugger.removeBreakpoint', { breakpointId: point.breakpointId });
    points.delete(id);
    vendor.delete(point.breakpointId);
    return true;
  }
  function receive(method, event) {
    if (method === 'Debugger.globalObjectCleared') {
      for (const point of points.values()) point.locations = [];
    }
    if (method !== 'Debugger.breakpointResolved') return;
    const point = vendor.get(event.breakpointId);
    if (point && uniqueLocation(point.locations, event.location)) point.locations.push(event.location);
  }
  return {
    receive,
    has: (id) => points.has(id),
    list: () => [...points.values()].map(publicPoint),
    async set(input) {
      signal.throwIfAborted();
      const logpointId = newId();
      const response = await install(lease, marker, { ...input, logpointId });
      const point = { logpointId, breakpointId: response.breakpointId, locations: response.locations ?? [] };
      points.set(logpointId, point);
      vendor.set(point.breakpointId, point);
      return publicPoint(point);
    },
    remove,
    async clear() {
      const ids = [...points.keys()];
      const results = await Promise.allSettled(ids.map(remove));
      return results.filter(({ status }) => status === 'fulfilled').length;
    },
  };
}

export async function openLogpoints(lease, options) {
  const points = createPoints(lease, options);
  const unlisten = lease.listen(points.receive);
  const domain = lease.acquireDomain('Debugger');
  async function dispose() {
    unlisten();
    await points.clear();
    await domain.release();
  }
  try {
    await domain.ready;
    options.signal.throwIfAborted();
    return { points, dispose };
  } catch (error) {
    await dispose().catch(() => {});
    throw error;
  }
}
