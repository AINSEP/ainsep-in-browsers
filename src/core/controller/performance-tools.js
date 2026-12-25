import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { summarizeTimeline } from '../performance-summary.js';
import { artifactSink, storeGenerated } from './generated-files.js';
import { documentScope, grantScope } from './scopes.js';

const traces = new WeakMap();
const pendingSaves = new WeakMap();
const encoder = new TextEncoder();
const mimeType = 'application/json';

function noTrace() {
  return new BrowserToolError('That trace is no longer active for this tab share.', toolFailures.developerSessionEnded);
}

function finishTrace(timeline, engine) {
  let finishing;
  return ({ collect, signal = undefined }) => {
    finishing ??= Promise.all([timeline(), engine?.stop({ collect, signal })]);
    return finishing;
  };
}

async function startTrace(context, scope, { document, signal }) {
  return scope.features.start('performance-trace', {
    signal,
    create: async (active) => {
      const traceId = context.newId();
      const timeline = await context.performance.open(document, traceId);
      const engine = await context.engineTrace?.({ tabId: scope.tabId, signal: active }).catch(async (error) => {
        await timeline();
        throw error;
      });
      const format = engine ? 'chrome-trace' : 'web-performance';
      const finish = finishTrace(timeline, engine);
      const value = { traceId, format, startedAt: context.now(), finish };
      traces.set(scope.features, value);
      return {
        value,
        async dispose() {
          traces.delete(scope.features);
          await finish({ collect: false }).catch(() => {});
        },
      };
    },
  });
}

function filenameFor(input) {
  // Save one file in the browser download directory regardless of path separators in a supplied name.
  const filename = input?.replace(/[\\/:*?"<>|\p{C}]/gu, '-').replace(/^[. ]+|[. ]+$/gu, '');
  return filename || 'performance.json';
}

async function saveTrace(context, owner, { input, scope, data, signal }) {
  const filename = filenameFor(input.saveAs);
  const chunks = [encoder.encode(JSON.stringify(data))];
  const { tabId } = scope;
  if (input.output !== 'file') return storeGenerated(context, owner, { filename, mimeType, chunks, tabId });
  const document = await documentScope(context, owner, tabId);
  return context.files.saveGenerated(
    { ...document, signal, artifact: artifactSink(context, owner, { tabId, source: 'generated' }) },
    { chunks, bytes: chunks[0].byteLength },
    { filename, mimeType },
  );
}

async function collectTrace(context, scope, { trace, signal }) {
  const { traceId, format, startedAt } = trace;
  const active = signal ? AbortSignal.any([scope.signal, signal]) : scope.signal;
  try {
    const [documents, engine] = await trace.finish({ collect: true, signal: active });
    return { traceId, format, durationMs: context.now() - startedAt, documents, engine };
  } finally {
    await scope.features.disposer('performance-trace')?.();
  }
}

async function saveCollected(context, owner, { recording, scope, input, signal }) {
  const { traceId, format, durationMs, documents, engine } = recording;
  scope.signal.throwIfAborted();
  signal?.throwIfAborted();
  const summary = summarizeTimeline(documents);
  const file = await saveTrace(context, owner, { input, scope, data: { format, documents, ...engine }, signal });
  pendingSaves.get(scope.features)?.delete(traceId);
  return {
    tabId: scope.tabId,
    traceId,
    format,
    durationMs,
    summary,
    file,
    untrustedPageContent: true,
  };
}

async function finishRecording(context, owner, { input, scope, signal, trace }) {
  const { traceId, format } = trace;
  if (input.action === 'traceStatus') return { traceId, format, active: true };
  if (input.action === 'discardTrace') {
    await scope.features.disposer('performance-trace')?.();
    return { traceId, format, discarded: true };
  }
  const recording = await collectTrace(context, scope, { trace, signal });
  const saved = pendingSaves.get(scope.features) ?? new Map();
  pendingSaves.set(scope.features, saved);
  saved.set(traceId, recording);
  return saveCollected(context, owner, { recording, scope, input, signal });
}

async function retrySave(context, owner, { input, scope, signal }) {
  const { traceId, action } = input;
  const saved = pendingSaves.get(scope.features);
  const recording = saved?.get(traceId);
  if (!recording) throw noTrace();
  const { format } = recording;
  if (action === 'traceStatus') return { traceId, format, active: false, savePending: true };
  if (action === 'stopTrace') return saveCollected(context, owner, { recording, scope, input, signal });
  saved.delete(traceId);
  return { traceId, format, discarded: true };
}

async function executeTrace(context, owner, { input, scope, signal }) {
  if (input.action === 'startTrace') {
    const document = await documentScope(context, owner, scope.tabId);
    const { traceId, format } = await startTrace(context, scope, { document, signal });
    return { traceId, format, active: true };
  }
  const trace = traces.get(scope.features);
  if (trace?.traceId === input.traceId) return finishRecording(context, owner, { trace, scope, input, signal });
  return retrySave(context, owner, { input, scope, signal });
}

export async function manageTrace(context, owner, { input, signal }) {
  if (!context.performance)
    throw new BrowserToolError(
      'Performance tracing is unavailable in this browser.',
      toolFailures.unsupportedCapability,
    );
  const scope = await grantScope(context, owner, input.tabId);
  return { tabId: scope.tabId, ...(await executeTrace(context, owner, { input, scope, signal })) };
}
