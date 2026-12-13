import { TabReleasedError } from './sessions.js';
import { frameChain } from '../frame-chain.js';
import { allowedFrame, documentScope, observationTargets } from './scopes.js';

async function writableTargets(context, main, targets) {
  const frames = await context.browser.frames(main.tabId);
  const state = context.tabs.get(main.tabId);
  if (!state) throw new TabReleasedError();
  return targets.filter(({ documentId }) => {
    const chain = frameChain(frames ?? [], documentId);
    const root = chain.at(-1);
    return root?.documentId === main.documentId && chain.every((frame) => allowedFrame(state, frame, root));
  });
}

async function selectorTargets(context, main, { name, frameId }) {
  const targets = await observationTargets(context.browser, main);
  if (name === 'browser_find') {
    return targets.filter((target) => frameId === undefined || target.frameId === frameId);
  }
  return writableTargets(context, main, targets);
}

function uniqueMatch(matches) {
  if (!matches.length) throw new Error('CSS selector matched no elements in the permitted documents.');
  if (matches.length !== 1) {
    const list = matches.map(({ frameId, tag, label }) => `frame ${frameId} <${tag}> ${label}`).join('; ');
    throw new Error(`CSS selector matched ${matches.length} elements: ${list}. Choose a unique selector.`);
  }
  return matches[0];
}

async function selectInFrame(browser, tabId, { target, selector, matchRef }) {
  const { documentId, origin, frameId } = target;
  if (!(await browser.hasAccess(new URL(origin))))
    throw new Error('Access to the selector document changed. Try again.');
  const result = await browser.runInPage(tabId, documentId, { kind: 'select-elements', selector, matchRef, origin });
  if (result.invalid) throw new Error('Invalid CSS selector.');
  return result.matches.map((match) => ({ ...match, frameId, target }));
}

export async function resolveSelector(context, owner, { name, input: { tabId, selector, frameId }, signal }) {
  const { browser, tabs, newId } = context;
  const main = await documentScope(context, owner, tabId);
  const requested = { name, frameId };
  const targets = await selectorTargets(context, main, requested);
  // Each document keeps its own node registry. A fresh prefix avoids replacing existing refs.
  const matches = await Promise.all(
    targets.map((target) => selectInFrame(browser, tabId, { target, selector, matchRef: `${newId()}:1` })),
  );
  const current = await selectorTargets(context, main, requested);
  await main.check();
  signal?.throwIfAborted();
  if (JSON.stringify(targets) !== JSON.stringify(current)) {
    throw new Error('The permitted documents changed during the selector search. Try again.');
  }
  const { target, ref, ...match } = uniqueMatch(matches.flat());
  tabs.get(tabId).refs.set(ref, { ...target, label: match.label, stable: true });
  return { ref, ...match };
}
