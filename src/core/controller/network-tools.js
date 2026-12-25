import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { maxLogReplyBytes } from '../activity-log.js';
import { serializeHar } from '../har.js';
import { activityScope } from './devtools.js';
import { artifactSink, presentGenerated, storeGenerated } from './generated-files.js';

const encoder = new TextEncoder();
const mimeType = 'application/json';

function filenameFor(saveAs, fallback) {
  if (!saveAs) return fallback;
  // Browser downloads accept relative paths. Generated exports expose only one portable filename.
  const name = saveAs.replace(/[\\/:*?"<>|\p{C}]/gu, '-').replace(/^[. ]+|[. ]+$/gu, '');
  return name || fallback;
}

async function saveRecord(context, owner, { scope, signal, output, filename, result }) {
  const { tabId } = scope;
  const chunks = [encoder.encode(JSON.stringify(result))];
  if (output === 'artifact') return storeGenerated(context, owner, { filename, mimeType, chunks, tabId });
  return context.files.saveGenerated(
    { ...scope, signal, artifact: artifactSink(context, owner, { tabId, source: 'generated' }) },
    { chunks, bytes: chunks[0].byteLength },
    { filename, mimeType },
  );
}

async function listNetwork(devtools, scope, { urlPattern, limit, clear, detail }) {
  const { tabId, origin } = scope;
  const activity = await devtools.readLog(tabId, {
    kind: 'network',
    capture: true,
    origin,
    urlPattern,
    limit,
    clear,
    detail,
  });
  scope.grantSignal.throwIfAborted();
  if (detail) await scope.check();
  return { tabId, ...activity, untrustedPageContent: true };
}

async function getRequest(context, owner, { scope, signal, input, records }) {
  const [request] = records;
  if (!request) {
    throw new BrowserToolError('That request is no longer in the shared tab’s log.', toolFailures.requestNotFound);
  }
  const { output = 'inline', saveAs } = input;
  const { tabId } = scope;
  const result = { tabId, request, untrustedPageContent: true };
  const filename = filenameFor(saveAs, 'request.json');
  if (output === 'inline')
    return presentGenerated(context, owner, {
      result,
      filename: 'request',
      maxBytes: maxLogReplyBytes,
      summary: { tabId },
    });
  return { tabId, file: await saveRecord(context, owner, { scope, signal, output, filename, result }) };
}

async function exportHar(context, owner, { scope, signal, input, records }) {
  const { output = 'artifact', saveAs } = input;
  const result = serializeHar(records);
  const filename = filenameFor(saveAs, 'requests.har');
  const file = await saveRecord(context, owner, { scope, signal, output, filename, result });
  return {
    tabId: scope.tabId,
    entries: records.length,
    pages: result.log.pages.length,
    redacted: true,
    omissions: {
      unavailableBodies: records.filter(({ omissions }) => omissions.requestBody || omissions.responseBody).length,
      pendingRequests: records.filter(({ complete }) => !complete).length,
    },
    file,
    untrustedPageContent: true,
  };
}

export async function readNetwork(context, owner, { input, signal }) {
  const { tabId, action = 'list' } = input;
  const { devtools, scope } = await activityScope(context, owner, { tabId, signal });
  if (action === 'list') return listNetwork(devtools, scope, input);
  const records = await devtools.networkRecords(tabId, input);
  signal?.throwIfAborted();
  await scope.check();
  const request = { scope, signal, input, records };
  return action === 'get' ? getRequest(context, owner, request) : exportHar(context, owner, request);
}
