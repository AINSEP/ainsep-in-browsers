import assert from 'node:assert/strict';
import { assertOutcome, waitForPage } from './helpers.mjs';

function flatten(tree) {
  return tree.flatMap((node) => [node, ...flatten(node.children ?? [])]);
}

// The depth-first rows that a refresh splices.
function rows(tree, depth = 0) {
  return tree.flatMap(({ children = [], ...node }) => [{ depth, node }, ...rows(children, depth + 1)]);
}

function assertNoEmptyRows(tree) {
  for (const { role, name, children = [] } of flatten(tree)) {
    assert.ok(role !== 'InlineTextBox' && role !== 'LineBreak', role);
    assert.ok(role !== 'StaticText' || name, 'A text row without text was returned.');
    if (role === 'RootWebArea' || !name) continue;
    assert.ok(!children.some((child) => child.role === 'StaticText' && child.name === name), `Repeated text: ${name}`);
  }
}

async function installFixture(session) {
  const { tabId, page } = await session.openFixture();
  const url = session.fixture.url('/parity');
  await session.mcp.call('browser_navigate', { tabId, url });
  await waitForPage({ page, waitFor: session.waitFor }, url);
  await page.evaluate(`(() => {
    const main = document.createElement('main');
    main.innerHTML = '<h2>Engine tree fixture</h2><button id="engine-button" aria-expanded="true">Engine action</button>'
      + '<label>Password <input type="password" value="fictional-password-value"></label>'
      + '<label>Card number <input autocomplete="cc-number" value="4111111111111111"></label>'
      + '<label>Contact <input value="Public contact"></label>'
      + '<div contenteditable aria-label="API key">fictional-sensitive-editor</div>'
      + '<div><p>Plain <b>engine</b> paragraph</p></div>';
    document.body.prepend(main);
    main.querySelector('button').onclick = event => { event.target.textContent = 'Engine action completed'; };
  })()`);
  return { tabId, page };
}

async function checkMainRead(mcp, tabId) {
  const first = await assertOutcome(
    mcp,
    {
      name: 'browser_read_page',
      args: { tabId, source: 'engine', includeBoxes: true },
    },
    (result) => {
      assert.equal(result.source, 'engine');
      assert.equal(result.frameId, 0);
      assert.equal(result.tree[0].role, 'RootWebArea');
      assert.equal(result.coordinateSpace, 'viewport-css');
      assert.match(result.refSupport, /Only nodes with a ref/);
      const nodes = flatten(result.tree);
      assert.equal(nodes.find(({ name }) => name === 'Engine tree fixture').level, 2);
      assert.equal(nodes.find(({ name, role }) => name === 'Contact' && role === 'textbox')?.value, 'Public contact');
      for (const label of ['Password', 'Card number']) {
        const field = nodes.find(({ name, role }) => name === label && role === 'textbox');
        assert.ok(field?.manual && field.ref, label);
        assert.equal(field.value, undefined, label);
      }
      assert.doesNotMatch(
        JSON.stringify(result),
        /fictional-password-value|4111111111111111|fictional-sensitive-editor/,
      );
    },
  );
  const action = flatten(first.tree).find(({ name, role }) => name === 'Engine action' && role === 'button');
  assert.equal(action.state.expanded, true);
  assert.ok(action.box.width > 0);
  assert.ok(action.ref);
  const scoped = await mcp.call('browser_read_page', { tabId, source: 'engine', ref: action.ref, depth: 1 });
  assert.equal(scoped.tree[0].ref, action.ref);
  assert.equal(scoped.tree[0].children, undefined);
  await mcp.call('browser_click', { tabId, ref: action.ref });
  const { element } = await mcp.call('browser_element', { tabId, ref: action.ref });
  assert.equal(element.label, 'Engine action completed');
  return { cursor: first.nextCursor, ref: action.ref };
}

async function checkFrameReads(mcp, tabId, cursor) {
  for (const label of ['Local frame action', 'Outside frame action']) {
    const { best } = await mcp.call('browser_find', { tabId, query: label });
    assert.ok(best.frameId > 0, label);
    const read = await mcp.call('browser_read_page', {
      tabId,
      source: 'engine',
      frameId: best.frameId,
      filter: 'interactive',
    });
    const control = flatten(read.tree).find(({ name }) => name === label);
    assert.ok(control?.ref, JSON.stringify(read));
    assert.equal((await mcp.call('browser_element', { tabId, ref: control.ref })).element.label, label);
  }
  const continued = await mcp.call('browser_read_page', { tabId, cursor });
  assert.equal(continued.source, 'engine');
  assert.ok(continued.frameId > 0);
}

async function checkRefresh(mcp, { tabId, page }) {
  const args = { tabId, source: 'engine', frameId: 0, filter: 'interactive' };
  const first = await mcp.call('browser_read_page', args);
  await page.evaluate(`document.querySelector('main input[value="Public contact"]').value = 'Changed contact'`);
  const delta = await mcp.call('browser_read_page', { tabId, since: first.readId });
  assert.equal(delta.source, 'engine');
  assert.equal(delta.tree, undefined);
  assert.match(JSON.stringify(delta.changes), /Changed contact/);
  assert.doesNotMatch(JSON.stringify(delta), /fictional-password-value|4111111111111111|fictional-sensitive-editor/);
}

async function checkQuietRows(mcp, { tabId, page }) {
  const args = { tabId, source: 'engine', frameId: 0 };
  const first = await mcp.call('browser_read_page', args);
  assertNoEmptyRows(first.tree);
  const names = flatten(first.tree).map(({ name }) => name);
  for (const text of ['Plain', 'engine', 'paragraph']) assert.ok(names.includes(text), text);
  // Text before the other text rows must not make any of them look changed.
  await page.evaluate(
    `document.querySelector('main').insertAdjacentHTML('afterbegin', '<button>Added first</button>')`,
  );
  const delta = await mcp.call('browser_read_page', { tabId, since: first.readId });
  assert.match(JSON.stringify(delta.changes), /Added first/);
  const current = rows(first.tree);
  for (const { index, deleteCount, nodes } of delta.changes) {
    const removed = current.splice(index, deleteCount, ...nodes).map((row) => JSON.stringify(row));
    const repeated = nodes.filter((row) => removed.includes(JSON.stringify(row)));
    assert.deepEqual(repeated, [], 'An unchanged row was reported as changed.');
  }
  assert.deepEqual(current, rows((await mcp.call('browser_read_page', args)).tree));
}

async function run(session) {
  const { mcp, browser } = session;
  const tab = await installFixture(session);
  const { tabId } = tab;
  if (browser === 'firefox') {
    const error = await mcp.callRaw('browser_read_page', { tabId, source: 'engine' });
    assert.equal(error.isError, true);
    assert.equal(error.structuredContent.code, 'UNSUPPORTED_CAPABILITY');
    assert.match(error.content[0].text, /engine accessibility tree is unavailable/i);
    await assertOutcome(mcp, { name: 'browser_read_page', args: { tabId, source: 'dom' } }, ({ tree }) => {
      assert.ok(flatten(tree).some(({ name }) => name === 'Engine tree fixture'));
    });
    return;
  }
  const { cursor, ref } = await checkMainRead(mcp, tabId);
  await checkFrameReads(mcp, tabId, cursor);
  await checkRefresh(mcp, tab);
  await checkQuietRows(mcp, tab);
  await mcp.call('browser_navigate', { tabId, url: session.fixture.url('/next') });
  const error = await mcp.callRaw('browser_element', { tabId, ref });
  assert.equal(error.isError, true);
}

export const engineAccessibilityTree = {
  id: 'engine-accessibility-tree',
  title: 'Read the browser accessibility tree with usable document refs',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
