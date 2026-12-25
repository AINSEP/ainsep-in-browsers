import { operateOnDocument } from '../core/page/page.js';
import {
  callDocumentTool,
  fetchDocumentRequest,
  listDocumentTools,
  pageRequestControl,
} from '../core/page/page-request.js';
import { clearMainWorldOperation, mainWorldOperation } from './page-operation.js';

const pageMethods = { fetch: fetchDocumentRequest, list: listDocumentTools, call: callDocumentTool };

export async function runDocumentOperation(api, scope, operation) {
  const control = (phase) => ({ func: pageRequestControl, args: [{ ...operation, phase }] });
  if (operation.phase === 'forget-tools') return clearMainWorldOperation(api, scope, control('forget-tools'));
  await scope.check();
  try {
    await mainWorldOperation(api, scope, control('arm'));
    await scope.check();
    const result = await mainWorldOperation(api, scope, { func: pageMethods[operation.action], args: [operation] });
    const { markup, ...metadata } = result;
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
