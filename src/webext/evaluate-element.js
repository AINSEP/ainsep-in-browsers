import { evaluateRequestedPageScript } from '../core/page/evaluate.js';
import { clearMainWorldOperation, mainWorldOperation } from './page-operation.js';

export async function evaluateElement(api, scope) {
  const { eventName: name, expression, deliver, check } = scope;
  const script = (phase) => ({ func: evaluateRequestedPageScript, args: [expression, { name, phase }] });
  await check();
  try {
    await mainWorldOperation(api, scope, script('arm'));
    await deliver();
    await check();
    const result = await mainWorldOperation(api, scope, script('run'));
    if (result.blocked) throw new Error('The page’s content security policy blocks JavaScript from strings.');
    return result;
  } finally {
    await clearMainWorldOperation(api, scope, script('clear'));
  }
}
