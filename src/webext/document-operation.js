import { operateOnDocument } from '../core/page/page.js';
import {
  callDocumentTool,
  fetchDocumentRequest,
  listDocumentTools,
  pageRequestControl,
  readDocumentBody,
} from '../core/page/page-request.js';
import { clearMainWorldOperation, mainWorldOperation } from './page-operation.js';

const pageMethods = { fetch: fetchDocumentRequest, list: listDocumentTools, call: callDocumentTool };

// A large fetched body is read from the page in pieces after the request itself has answered.
async function withHeldBody(api, scope, { id, result }) {
  const { held, heldLength, ...reply } = result;
  if (!held) return reply;
  const pieces = [];
  for (let offset = 0; offset < heldLength; offset += pieces.at(-1).length) {
    const { piece } = await mainWorldOperation(api, scope, { func: readDocumentBody, args: [{ id, offset }] });
    pieces.push(piece);
  }
  return { ...reply, [held]: pieces.join('') };
}

export async function runDocumentOperation(api, scope, operation) {
  const control = (phase) => ({ func: pageRequestControl, args: [{ ...operation, phase }] });
  if (operation.phase === 'forget-tools') return clearMainWorldOperation(api, scope, control('forget-tools'));
  await scope.check();
  try {
    await mainWorldOperation(api, scope, control('arm'));
    await scope.check();
    const result = await mainWorldOperation(api, scope, { func: pageMethods[operation.action], args: [operation] });
    const { markup, ...metadata } = await withHeldBody(api, scope, { id: operation.id, result });
    const body =
      markup === undefined
        ? {}
        : await mainWorldOperation(api, scope, {
            func: operateOnDocument,
            world: 'ISOLATED',
            args: [{ kind: 'fetched-html', markup, base: result.url, origin: scope.origin }],
          });
    await scope.check();
    scope.signal?.throwIfAborted();
    return { ...metadata, ...body };
  } finally {
    await clearMainWorldOperation(api, scope, control('clear'));
  }
}
