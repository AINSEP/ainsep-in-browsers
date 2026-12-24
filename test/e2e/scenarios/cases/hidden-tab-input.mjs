import assert from 'node:assert/strict';

const api = '(globalThis.browser ?? globalThis.chrome)';
const point = { x: 50, y: 50 };

async function minimize(panel, tabId) {
  const state = await panel.evaluate(`${api}.windows.create({ tabId: ${tabId}, focused: true })
    .then(({ id }) => ${api}.windows.update(id, { state: 'minimized' })).then(({ state }) => state)`);
  assert.equal(state, 'minimized');
}

async function hiddenInput({ mcp, openFixture, panel, waitFor }, state) {
  const { tabId, page } = await openFixture('/form');
  if (state === 'minimized') await minimize(panel, tabId);
  const hidden = () => page.evaluate("document.visibilityState === 'hidden'");
  await waitFor(hidden, `the ${state} page to be hidden`);
  await page.evaluate(`void (document.body.style.height = '3000px',
    addEventListener('mousemove', () => { document.documentElement.dataset.moved = 'yes'; }),
    globalThis.inputEvents = [],
    ['wheel', 'scroll', 'scrollend', 'visibilitychange'].forEach((type) => document.addEventListener(type, () => {
      inputEvents.push(type + ' ' + document.visibilityState + ' ' + Math.round(performance.now()));
    }, { passive: true })))`);
  // The console log keeps the debugger attached, so the input itself has to end the focus emulation.
  await mcp.call('browser_console', { tabId });
  const hover = await mcp.call('browser_mouse', { tabId, action: 'hover', point });
  assert.equal(hover.dispatched, true);
  await waitFor(
    () => page.evaluate("document.documentElement.dataset.moved === 'yes'"),
    `a hover in the ${state} page`,
  );
  // Chrome rests a page that has been hidden for a while, and it then takes longer to start scrolling.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const scroll = await mcp.call('browser_mouse', { tabId, action: 'scroll', point, direction: 'down', pixels: 300 });
  assert.equal(scroll.dispatched, true);
  let position;
  await waitFor(async () => {
    position = await page.evaluate('scrollY');
    return position === 300;
  }, `the ${state} page to scroll`).catch(async (error) => {
    const events = await page.evaluate("inputEvents.join(', ')");
    throw new Error(`The ${state} page stayed at ${position}. Its events were: ${events}.`, { cause: error });
  });
  await waitFor(hidden, `the ${state} page to be hidden again after the input`);
}

export const hiddenTabInput = {
  id: 'hidden-tab-input',
  title: 'Hover and scroll with the mouse in a background tab and in a minimized window',
  // Firefox sends synthetic events, which do not depend on the page drawing.
  browsers: ['chrome'],
  dpr: [1],
  async run(session) {
    for (const state of ['background', 'minimized']) await hiddenInput(session, state);
  },
};
