import { approvalScope } from './approvals.js';
import { assertNoPointerHold } from './pointer-session.js';
import { claimTurn, untilTurn } from './tab-turns.js';
import { fetchPage, siteTools } from './page-requests.js';
import { dismiss } from './dismiss.js';
import { browserSelectionError, chatTools, companionTools } from '../../protocol/capabilities.js';
import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { withReadDeadline } from '../browser-deadline.js';
import { safeUrl } from '../urls.js';
import { act, changeTab, history, navigate, scroll } from './actions.js';
import { manageArtifact } from './artifacts.js';
import { withActionChanges } from './action-changes.js';
import { noteAgentStep } from './agent-steps.js';
import { followAgentTab, withAgentGlowActivity } from './agent-glow.js';
import { annotateTabFailure, batch, fillFields, fillForm } from './composite.js';
import { useClipboard } from './clipboard.js';
import { withDeveloperInterruption } from './developer-interruptions.js';
import { emulate } from './emulation-tools.js';
import { finishTask } from './finish-task.js';
import { evaluate, readConsole } from './devtools.js';
import { readNetwork } from './network-tools.js';
import { keyboardInput, mouseInput } from './input-tools.js';
import { explainPageError } from './load-failures.js';
import { exportPage, manageDialog, movePointer, pointAtPicture, pressNative, screenshot } from './native-tools.js';
import { manageTrace } from './performance-tools.js';
import { pageText, resize } from './page-tools.js';
import { openPages, readOpenedPage } from './open-pages.js';
import { listOpenTabs, takeOpenTab, takeSessionTabs } from './open-tabs.js';
import { openerField, pendingPopupShare, popupAction } from './popups.js';
import { typeAndEnter } from './type-and-enter.js';
import { extract, find, pageMetrics, readElement, verify, waitForPage } from './reads.js';
import { snapshot } from './snapshot.js';
import { assertNoObservedDialog } from './scopes.js';
import { resolveSelector } from './selectors.js';
import { getShared, handoff, listAttachments, release, requestTab, setTaskPaused, waitForTask } from './sessions.js';
import { withSessionKey } from './session-keys.js';
import { manageStorage } from './storage-tools.js';
import { openSite } from './sites.js';
import { withAwakePage } from './sleeping-tabs.js';
import { manageAuthenticators } from './webauthn-tools.js';
import { readPage } from './tree.js';

const serviceTools = new Map([
  ['browser_shortcuts', 'shortcuts'],
  ['browser_record', 'recording'],
  ['browser_settings', 'settings'],
]);

// Tools that work on the session or the computer, not on one tab.
const sessionTools = new Map([
  ['browser_artifact', manageArtifact],
  ['browser_clipboard', useClipboard],
]);

// The replies that tell a session which tabs it has.
const tabListingTools = new Set(['browser_open', 'browser_request_tab', 'browser_list_tabs']);

const tabTools = Object.freeze({
  browser_click: act,
  browser_dismiss: dismiss,
  browser_type: act,
  browser_select: act,
  browser_upload: act,
  browser_press: act,
  browser_check: act,
  browser_hover: movePointer,
  browser_drag: movePointer,
  browser_diagnostics: (context, owner, request) =>
    request.input.action && request.input.action !== 'sample'
      ? manageTrace(context, owner, request)
      : exportPage(context, owner, request),
  browser_download: exportPage,
  browser_fetch: fetchPage,
  browser_pdf: exportPage,
  browser_screenshot: screenshot,
  browser_pointer: pointAtPicture,
  browser_snapshot: snapshot,
  browser_extract: extract,
  browser_fill_form: (context, owner, request) => fillForm(context, owner, { ...request, dispatchTabTool }),
  browser_form_fill: fillFields,
  browser_scroll: scroll,
  browser_history: history,
  browser_navigate: navigate,
  browser_find: find,
  browser_element: readElement,
  browser_wait: waitForPage,
  browser_verify: verify,
  browser_page_metrics: pageMetrics,
  browser_tab: (context, owner, request) =>
    ['list_popups', 'adopt_popup'].includes(request.input.action)
      ? popupAction(context, owner, request)
      : changeTab(context, owner, request),
  browser_evaluate: evaluate,
  browser_emulate: emulate,
  browser_storage: manageStorage,
  browser_webauthn: manageAuthenticators,
  browser_webmcp: siteTools,
  browser_console: readConsole,
  browser_network: readNetwork,
  browser_page_text: pageText,
  browser_resize: resize,
  browser_keyboard: keyboardInput,
  browser_mouse: mouseInput,
  browser_read_page: readPage,
});

const unclaimedTabTools = {
  browser_list_attachments: async (context, owner, { input }) =>
    listAttachments((await getShared(context, owner, input.tabId)).state),
  browser_dialog: manageDialog,
};

const directTools = {
  browser_batch: runBatchCall,
  browser_handoff: (context, owner, { input, signal }) => {
    if (input.action === 'done')
      return finishTask(context, owner, /** @type {Parameters<typeof finishTask>[2]} */ (input));
    return handoff(context, owner, {
      .../** @type {Parameters<typeof handoff>[2]} */ (input),
      signal,
      interrupt: false,
    });
  },
  browser_request_tab: requestAgentTab,
  browser_open: openAgentSites,
  browser_list_tabs: (context, owner, { input }) =>
    input.all || input.query || input.offset ? listOpenTabs(context, owner, input) : listTabs(context, owner),
  browser_release_tab: async (context, owner, { input }) => {
    await getShared(context, owner, input.tabId);
    release(context, input.tabId, { announce: true });
    return { released: true };
  },
};

export function hasControllerToolHandler(name) {
  return (
    chatTools.has(name) ||
    serviceTools.has(name) ||
    sessionTools.has(name) ||
    [directTools, unclaimedTabTools, tabTools].some((handlers) => Object.hasOwn(handlers, name))
  );
}

/**
 * @typedef {object} CallOptions
 * @property {(dispose: () => Promise<void>) => void} [onPointerHold] Tracks a press owned by a compound call.
 * @property {object} [args]
 * @property {AbortSignal} [signal]
 * @property {(progress: number, entry: object) => void} [checkpoint]
 * @property {import('./actions.js').ActionFile[]} [upload]
 * @property {import('../reply-effect.js').AfterReply} [afterReply]
 * @property {(event: object) => void} [emitDeveloper]
 */

/** Runs a call that a session made itself. The calls that a tool makes in turn go through `call`. */
export async function callFromSession(context, owner, /** @type {CallOptions & {name: string}} */ request) {
  const reply = await call(context, owner, request);
  const result = tabListingTools.has(request.name) ? withSessionKey(context, owner, reply) : reply;
  await context.sessionCheckpoint?.save();
  return result;
}

async function call(
  context,
  owner,
  /** @type {CallOptions & {name: string}} */ {
    name,
    args,
    signal,
    checkpoint,
    upload,
    afterReply,
    onPointerHold,
    emitDeveloper,
  },
) {
  signal?.throwIfAborted();
  if (!context.clients.has(owner)) throw new Error('The session is disconnected.');
  if (companionTools.has(name)) throw new Error(browserSelectionError);
  const input = context.validateCall(name, args);
  if (!hasControllerToolHandler(name)) throw new Error(`No controller handler for "${name}".`);
  if (chatTools.has(name)) return callChat(context, owner, { name, input, signal });
  if (isTaskControl(name, input)) {
    return setTaskPaused(context, owner, input.action === 'pause_task');
  }
  if (context.taskPauses.has(owner)) await waitForTask(context, owner, signal);
  return callReadyTool(context, owner, {
    name,
    input,
    signal,
    checkpoint,
    upload,
    afterReply,
    onPointerHold,
    emitDeveloper,
  });
}

function callReadyTool(context, owner, request) {
  const { name, input } = request;
  if (name === 'browser_history' && input.action) return searchLibrary(context, input);
  if (!input.selector || name === 'browser_wait') noteAgentStep(context, owner, request);
  if (serviceTools.has(name))
    return withAgentGlowActivity(context, { tabId: input.tabId, owner }, () => callService(context, owner, request));
  if (sessionTools.has(name)) return sessionTools.get(name)(context, owner, request);
  return dispatchCall(context, owner, request);
}

function searchLibrary({ taskHistory, library }, input) {
  if (input.action === 'list_tasks') return savedTasks(taskHistory);
  if (!library)
    throw new BrowserToolError('Browser history and bookmarks are unavailable.', toolFailures.unsupportedCapability);
  return library.search(input);
}

async function savedTasks(history) {
  const tasks = await history?.list();
  if (!tasks) throw new Error('Sidebar task history is unavailable.');
  return { tasks, untrustedPageContent: true };
}

function callChat(context, owner, request) {
  if (!context.agentChat || !owner.startsWith('agent:'))
    throw new Error('Sidebar chat tools are only available to connected MCP clients.');
  return context.agentChat.call({
    ...request,
    owner,
    agent: context.clients.get(owner),
    ...(request.name === 'browser_chat_reply' && { agentColor: context.agentColors.get(owner) }),
    signal: request.signal ?? new AbortController().signal,
  });
}

function isTaskControl(name, input) {
  return name === 'browser_handoff' && ['pause_task', 'resume_task'].includes(input.action);
}

function callService(context, owner, { name, input, signal, afterReply }) {
  const service = context[serviceTools.get(name)];
  if (!service) {
    throw new BrowserToolError('This tool is unavailable in this browser.', toolFailures.unsupportedCapability);
  }
  return service.call({ input, owner, signal, ...(afterReply && { afterReply }) });
}

function dispatchCall(context, owner, request) {
  const { name } = request;
  if (Object.hasOwn(directTools, name)) return directTools[name](context, owner, request);
  return callOnTab(context, owner, request);
}

function requestAgentTab(context, owner, { input, signal }) {
  if (input.sessionKey) return takeSessionTabs(context, owner, input.sessionKey);
  return input.tabId ? takeOpenTab(context, owner, { input, signal }) : requestTab(context, owner);
}

function openAgentSites(context, owner, { input, signal }) {
  if (!input.urls) return openAgentSite(context, owner, { input, signal });
  // Each address is a call of its own, so pausing the task also holds back the pages that are left.
  const open = (args) => call(context, owner, { name: 'browser_open', args, signal });
  return openPages(context, { input, signal, open });
}

async function openAgentSite(context, owner, { input, signal }) {
  const result = await openSite(context, owner, { input, signal });
  if (!result.shared) return result;
  const { tabId, url } = result;
  if (owner.startsWith('agent:')) followAgentTab(context, owner, tabId);
  noteAgentStep(context, owner, { name: 'browser_open', input: { tabId, url } });
  if (!input.read) return result;
  const { read: format, maxChars } = input;
  const readText = (timing) =>
    callOnTab(context, owner, { name: 'browser_page_text', input: { tabId, format, maxChars }, signal, timing });
  return readOpenedPage(context, result, { signal, readText });
}

async function listTabs(context, owner) {
  const shared = [];
  for (const [tabId, tab] of context.tabs) {
    if (tab.owner !== owner) continue;
    try {
      const { url, tab: current } = await getShared(context, owner, tabId);
      shared.push({ tabId, url: safeUrl(url.href), ...openerField(context, current) });
    } catch {
      // Omit unavailable tabs, including tabs between documents that retain their share.
    }
  }
  return { tabs: shared, paused: context.paused };
}

function assertNoHandoff(state) {
  if (state?.handoff)
    throw new Error(
      'The tab is waiting for you to resume it in the sidebar. Use browser_handoff wait to continue after takeover, or resume to end a handoff you requested.',
    );
}

async function callOnTab(context, owner, request) {
  const { input } = request;
  const pending = pendingPopupShare(context, { owner, tabId: input.tabId, signal: request.signal });
  if (pending) {
    await pending;
    request.signal?.throwIfAborted();
  }
  const state = context.tabs.get(input.tabId);
  const ownedState = state?.owner === owner ? state : undefined;
  assertNoHandoff(ownedState);
  try {
    return await withDeveloperInterruption(ownedState, request.name, () => invokeOnTab(context, owner, request));
  } catch (error) {
    throw annotateTabFailure(error, ownedState);
  }
}

async function invokeOnTab(context, owner, request) {
  const { name, input } = request;
  const scope = { tabId: input.tabId, owner };
  // These tools work without taking the tab's exclusive claim.
  if (Object.hasOwn(unclaimedTabTools, name)) {
    return withAgentGlowActivity(context, scope, () => unclaimedTabTools[name](context, owner, request));
  }
  const turn = claimTab(context, input);
  try {
    if (turn.previous) await queuedTurn(context, owner, { turn, input, signal: request.signal });
    return await withAgentGlowActivity(context, scope, () => dispatchClaimed(context, owner, request));
  } finally {
    turn.release();
  }
}

// A queued call starts only if nothing that happened while it waited holds it back.
async function queuedTurn(context, owner, { turn, input, signal }) {
  const { stopEpoch, tabs } = context;
  const lifetime = tabs.get(input.tabId)?.developer.lifetime.signal;
  await untilTurn(turn, signal);
  // Releasing the tab also ends a wait for the task to resume, so the next agent is not held up.
  if (context.taskPauses.has(owner))
    await waitForTask(context, owner, AbortSignal.any([signal, lifetime].filter(Boolean)));
  if (stopEpoch !== context.stopEpoch) throw new Error('The task stopped.');
  assertNoObservedDialog(context.dialogs, input.tabId);
  const state = tabs.get(input.tabId);
  if (state?.owner === owner) assertNoHandoff(state);
}

function dispatchClaimed(context, owner, request) {
  const { timing, signal } = request;
  if (!timing) return dispatchOnPage(context, owner, request);
  return withReadDeadline(context, { ...timing, signal }, (active) =>
    dispatchOnPage(context, owner, { ...request, signal: active }),
  );
}

async function dispatchOnPage(context, owner, request) {
  try {
    const run = () => {
      request.signal?.throwIfAborted();
      return dispatchTargetedTool(context, owner, request);
    };
    return await withAwakePage(context, owner, { request, run });
  } catch (error) {
    throw await explainPageError(context, request, error);
  }
}

async function dispatchTargetedTool(context, owner, request) {
  const { name, input } = request;
  assertNoPointerHold(context, name, input);
  if (!input.selector || name === 'browser_wait') return dispatchWatched(context, owner, request);
  const match = await resolveSelector(context, owner, request);
  noteAgentStep(context, owner, { name, input: { ...input, ref: match.ref } });
  if (name === 'browser_find') {
    return { tabId: input.tabId, matches: [match], best: match, untrustedPageContent: true, omitted: false };
  }
  return dispatchWatched(context, owner, {
    ...request,
    input: { ...input, ref: match.ref, ...(match.frameId && { selectorFrame: match.frameId }) },
  });
}

function dispatchWatched(context, owner, request) {
  return withActionChanges(context, owner, { request, run: () => dispatchTabTool(context, owner, request) });
}

async function runBatchCall(context, owner, { input, signal, checkpoint, upload, afterReply, emitDeveloper }) {
  const holds = new Set();
  const stepFiles = batchFiles(upload);
  const run = (name, args, signal) =>
    call(context, owner, {
      name,
      args: batchArguments(name, args),
      signal,
      upload: stepFiles(name, args),
      afterReply,
      emitDeveloper,
      onPointerHold: (dispose) => holds.add(dispose),
    });
  let complete = false;
  try {
    const result = await batch(context, owner, {
      run,
      steps: input.steps,
      signal,
      checkpoint,
      continueOnError: input.continueOnError,
    });
    complete = result.complete;
    return result;
  } finally {
    if (!complete) await Promise.allSettled([...holds].map((dispose) => dispose()));
  }
}

// The companion sends the files of every upload step together, in step order.
function batchFiles(upload = []) {
  const files = [...upload];
  return (name, args) => (name === 'browser_upload' && args.paths ? files.splice(0, args.paths.length) : undefined);
}

function batchArguments(name, args) {
  // A batch keeps every screenshot as an image artifact, including steps that use the inline default.
  if (name === 'browser_screenshot' && args.output !== 'file') return { ...args, output: 'artifact' };
  return args;
}

function claimTab({ dialogs, busy }, input) {
  assertNoObservedDialog(dialogs, input.tabId);
  return claimTurn(busy, input.tabId);
}

function dispatchTabTool(context, owner, request) {
  return routeTabTool(approvalScope(context, owner, request), owner, request);
}

function routeTabTool(context, owner, request) {
  const { name, input } = request;
  if (name === 'browser_type' && input.enter) return typeAndEnter(context, owner, request);
  if (name === 'browser_press' && input.native) return pressNative(context, owner, request);
  // A plain click runs in the page. Explicit pointer options select pointer events.
  if (name === 'browser_click' && (input.gesture || input.holdMs || input.modifiers))
    return movePointer(context, owner, request);
  return tabTools[name](context, owner, request);
}
