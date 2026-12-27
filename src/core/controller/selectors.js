import { withBrowserDeadline } from '../browser-deadline.js';
import { documentScope, observationTargets } from './scopes.js';

// A frame that never answers must not hold up the search, and a busy one gets time to finish.
const frameSearchMs = 30_000;

function uniqueMatch(matches, unread) {
  if (!matches.length) {
    const missed = unread ? ` ${unread} embedded frame${unread === 1 ? '' : 's'} did not answer.` : '';
    throw new Error(`CSS selector matched no elements in the permitted documents.${missed}`);
  }
  if (matches.length !== 1) {
    const list = matches.map(({ frameId, tag, label }) => `frame ${frameId} <${tag}> ${label}`).join('; ');
    throw new Error(`CSS selector matched ${matches.length} elements: ${list}. Choose a unique selector.`);
  }
  return matches[0];
}

async function selectInFrame(browser, tabId, { target, selector, matchRef, documentFirst }) {
  const { documentId, origin, site, frameId } = target;
  if (!(await browser.hasAccess(new URL(site)))) throw new Error('Access to the selector document changed. Try again.');
  const result = await browser.runInPage(tabId, documentId, {
    kind: 'select-elements',
    selector,
    matchRef,
    origin,
    ...(documentFirst && { documentFirst }),
  });
  if (result.invalid) throw new Error('Invalid CSS selector.');
  return result.matches.map((match) => ({ ...match, frameId, target }));
}

async function searchTargets({ browser, newId }, main, { selector, targets, documentFirst }) {
  // Each document keeps its own node registry. A fresh prefix avoids replacing existing refs.
  const matches = await Promise.all(
    targets.map((target) =>
      selectInFrame(browser, main.tabId, { target, selector, documentFirst, matchRef: `${newId()}:1` }),
    ),
  );
  return matches.flat();
}

// Embedded frames load, stall and close on their own, so one of them must not fail the search of the others.
async function searchEmbedded({ browser, newId, setTimer, clearTimer }, main, { selector, targets, documentFirst }) {
  const settled = await Promise.allSettled(
    targets.map((target) =>
      withBrowserDeadline(
        selectInFrame(browser, main.tabId, { target, selector, documentFirst, matchRef: `${newId()}:1` }),
        'The frame did not answer.',
        { milliseconds: frameSearchMs, setTimeout: setTimer, clearTimeout: clearTimer },
      ),
    ),
  );
  const current = new Set((await observationTargets(browser, main)).map(({ documentId }) => documentId));
  const matches = settled.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
  return {
    matches: matches.filter(({ target }) => current.has(target.documentId)),
    unread: settled.filter(({ status }) => status === 'rejected').length,
  };
}

export async function resolveSelector(context, owner, { name, input: { tabId, selector, frameId }, signal }) {
  const { browser, tabs } = context;
  const main = await documentScope(context, owner, tabId);
  const find = name === 'browser_find';
  const permitted = async () =>
    (await observationTargets(browser, main)).filter((target) => frameId === undefined || target.frameId === frameId);
  const first = ({ embedded }) => frameId !== undefined || !embedded;
  const compared = (targets) => JSON.stringify(targets.filter((target) => find || first(target)));
  const targets = await permitted();
  const matches = await searchTargets(context, main, {
    selector,
    targets: targets.filter(first),
    documentFirst: !find,
  });
  const current = await permitted();
  await main.check();
  signal?.throwIfAborted();
  if (compared(targets) !== compared(current))
    throw new Error('The permitted documents changed during the selector search. Try again.');
  let unread = 0;
  // An action uses the page's own control when there is one, so an advert cannot make its selector ambiguous.
  if (find || !matches.length) {
    const embedded = await searchEmbedded(context, main, {
      selector,
      documentFirst: !find,
      targets: current.filter((target) => !first(target)),
    });
    matches.push(...embedded.matches);
    unread = embedded.unread;
    await main.check();
    signal?.throwIfAborted();
  }
  const { target, ref, ...match } = uniqueMatch(matches, unread);
  tabs.get(tabId).refs.set(ref, { ...target, label: match.label, stable: true });
  return { ref, ...match };
}
