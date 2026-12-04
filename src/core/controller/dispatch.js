import { validateCall } from '../../protocol/tools.js';
import { safeUrl } from '../urls.js';
import { act, changeTab, history, navigate, scroll } from './actions.js';
import { batch, fillForm } from './composite.js';
import { exportPage, manageDialog, movePointer, pointAtPicture, pressNative, screenshot } from './native-tools.js';
import { extract, find, pageMetrics, readElement, snapshot, verify, waitForPage } from './reads.js';
import { getShared, handoff, listAttachments, release, releaseIfCurrent, requestTab } from './sessions.js';

const tabTools = Object.freeze({
  browser_screenshot: screenshot,
  browser_pointer: pointAtPicture,
  browser_snapshot: snapshot,
  browser_extract: extract,
  browser_fill_form: (context, owner, input, signal) => fillForm(context, owner, input, signal, dispatchTabTool),
  browser_scroll: scroll,
  browser_history: history,
  browser_navigate: navigate,
  browser_find: find,
  browser_element: readElement,
  browser_wait: waitForPage,
  browser_verify: verify,
  browser_page_metrics: pageMetrics,
  browser_tab: changeTab,
});

export async function call(context, owner, name, args, signal) {
  const { clients, tabs, busy } = context;
  if (!clients.has(owner) || signal?.aborted) throw new Error('The session is disconnected.');
  const input = validateCall(name, args);
  switch (name) {
    case 'browser_batch':
      return batch(call.bind(null, context), owner, input.steps, signal);
    case 'browser_handoff':
      return handoff(context, owner, input);
    case 'browser_request_tab':
      return requestTab(context, owner);
    case 'browser_list_tabs': {
      const shared = [];
      for (const [tabId, tab] of tabs) {
        if (tab.owner !== owner) continue;
        try {
          const { url } = await getShared(context, owner, tabId);
          shared.push({ tabId, url: safeUrl(url.href) });
        } catch {
          releaseIfCurrent(context, tabId, tab);
        }
      }
      return { tabs: shared, paused: context.paused };
    }
    case 'browser_release_tab':
      await getShared(context, owner, input.tabId);
      release(context, input.tabId);
      return { released: true };
  }

  const state = tabs.get(input.tabId);
  if (state?.owner === owner && state.handoff)
    throw new Error('The tab is waiting for you to resume it in the sidebar.');
  if (name === 'browser_list_attachments') {
    const { state } = await getShared(context, owner, input.tabId);
    return listAttachments(state);
  }
  // A tool can be waiting for the dialog that this call will answer.
  if (name === 'browser_dialog') return manageDialog(context, owner, input, signal);
  claimTab(context, input);
  try {
    return await dispatchTabTool(context, owner, name, input, signal);
  } finally {
    busy.delete(input.tabId);
  }
}

function claimTab({ dialogs, busy }, input) {
  if (dialogs?.observed(input.tabId)) throw new Error('Handle the Chrome dialog before using other tools in this tab.');
  if (busy.has(input.tabId)) throw new Error('This tab already has a tool call in progress.');
  busy.add(input.tabId);
}

function dispatchTabTool(context, owner, name, input, signal) {
  if (name === 'browser_press' && input.native) return pressNative(context, owner, input, signal);
  if (name === 'browser_hover' || name === 'browser_drag' || (name === 'browser_click' && input.gesture)) {
    return movePointer(context, owner, name, input, signal);
  }
  if (['browser_diagnostics', 'browser_download', 'browser_pdf'].includes(name)) {
    return exportPage(context, owner, name, input, signal);
  }
  const tool = Object.hasOwn(tabTools, name) ? tabTools[name] : undefined;
  return tool ? tool(context, owner, input, signal) : act(context, owner, name, input, signal);
}
