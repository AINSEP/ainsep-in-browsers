// Compile both contexts because an expression cannot close the wrapper's parenthesis or template brace in both.
async function checkLogpointExpression(lease, source) {
  for (const expression of [`(\n${source}\n)`, '`logpoint${\n' + source + '\n}`']) {
    const result = await lease.send('Runtime.compileScript', { expression, sourceURL: '', persistScript: false });
    if (result.exceptionDetails)
      throw new Error('Invalid logpoint expression. Provide a single JavaScript expression.');
  }
}

// Unnamed arrow scopes evaluate directly in the hit script's lexical scope and require no page eval permission.
function breakpointCondition(marker, point) {
  const { logpointId, message, expressions = [] } = point;
  const args = JSON.stringify([marker, logpointId, message]);
  const values = expressions.map(
    (source) => `(() => { try { return (\n${source}\n); } catch { return '[expression unavailable]'; } })()`,
  );
  return `(() => {
    try {
      console.debug(...${args}, ...[${values.join(', ')}]);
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
  for (const source of point.expressions ?? []) await checkLogpointExpression(lease, source);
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

async function recoverLease(lease, options) {
  if (!lease.recover) return;
  const kinds = await lease.recover();
  options.report?.(kinds);
}

export async function openLogpoints(lease, options) {
  const points = createPoints(lease, options);
  const unlisten = lease.listen((method, event) => {
    if (method === 'Debugger.paused') {
      void Promise.resolve()
        .then(() => lease.send('Debugger.resume'))
        .catch(() => recoverLease(lease, options).catch(() => {}));
    } else points.receive(method, event);
  });
  const domain = lease.acquireDomain('Debugger');
  async function dispose() {
    try {
      await points.clear();
      await domain.release();
    } catch (error) {
      await recoverLease(lease, options);
      throw error;
    }
    unlisten();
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
