import assert from 'node:assert/strict';
import test from 'node:test';
import { projectEngineTree } from '../../../../src/core/page/engine-tree.js';

const entry = (role, depth, { index, ignored = false } = {}) => ({ depth, index, ignored, node: { role } });

test('the engine’s ignored wrappers pass through descendants, except inside protected nodes', () => {
  const entries = [
    entry('RootWebArea', 0, { index: 0 }),
    entry('none', 1, { index: 1, ignored: true }),
    { ...entry('link', 2, { index: 2 }), node: { role: 'link', state: { focused: true }, level: 3 } },
    entry('textbox', 2, { index: 3 }),
    entry('StaticText', 3, { index: 4 }),
    entry('image', 2),
  ];
  const facts = [
    { name: 'Fixture' },
    {},
    { name: 'Action', value: 'Checked text', href: 'https://fixture.test/', actionable: true },
    { manual: true, actionable: true, name: 'Password' },
    { name: 'Protected text' },
    {},
  ];
  assert.deepEqual(projectEngineTree(entries, facts, { filter: 'all' }), [
    { index: 0, depth: 0, actionable: undefined, node: { role: 'RootWebArea', name: 'Fixture' } },
    {
      index: 2,
      depth: 1,
      actionable: true,
      node: {
        role: 'link',
        name: 'Action',
        value: 'Checked text',
        state: { focused: true },
        level: 3,
        href: 'https://fixture.test/',
      },
    },
    { index: 3, depth: 1, actionable: true, node: { role: 'textbox', name: 'Password', manual: true } },
    { index: undefined, depth: 1, actionable: undefined, node: { role: 'image' } },
  ]);
  assert.deepEqual(
    projectEngineTree(entries, facts, { filter: 'interactive' }).map(({ depth, index }) => ({ depth, index })),
    [
      { depth: 0, index: 2 },
      { depth: 0, index: 3 },
    ],
  );
  assert.deepEqual(
    projectEngineTree(entries, facts, { filter: 'all', depth: 1 }).map(({ index }) => index),
    [0],
  );
});

test('a protected node without a verified name says that it is sensitive', () => {
  const [{ node }] = projectEngineTree([entry('StaticText', 0, { index: 0 })], [{ manual: true }], { filter: 'all' });
  assert.deepEqual(node, { role: 'StaticText', name: 'Sensitive field', manual: true });
});

test('a reference scopes the engine read and names an AX node before projection', () => {
  const entries = [
    entry('RootWebArea', 0, { index: 0 }),
    entry('none', 1, { index: 1, ignored: true }),
    entry('heading', 2, { index: 2 }),
    entry('StaticText', 3, { index: 3 }),
    entry('button', 1, { index: 4 }),
  ];
  const facts = entries.map(({ node }) => (node.role === 'StaticText' ? { name: 'Section title' } : {}));
  assert.deepEqual(
    projectEngineTree(entries, facts, { index: 1, filter: 'all' }).map(({ index, depth }) => ({ index, depth })),
    [
      { index: 2, depth: 0 },
      { index: 3, depth: 1 },
    ],
  );
  assert.throws(
    () => projectEngineTree(entries, facts, { index: 5, filter: 'all' }),
    /no browser-engine accessibility node/,
  );
});

const row = (depth, role, { index, ignored = false, ...details } = {}) => ({
  depth,
  index,
  ignored,
  node: { role, ...details },
});
// The details beside the role, state and level stand for what the DOM reader verified.
const project = (rows, options = { filter: 'all' }) =>
  projectEngineTree(
    rows.map(({ node: { role, state, level }, ...rest }) => ({ ...rest, node: { role, state, level } })),
    rows.map(({ node }) => node),
    options,
  ).map(({ depth, node }) => ({ depth, ...node }));

test('rows that say nothing are left out and their children move up to the parent', () => {
  const rows = [
    row(0, 'RootWebArea', { name: 'Fixture' }),
    row(1, 'generic'),
    row(2, 'none'),
    row(3, 'button', { name: 'Open', actionable: true }),
    row(4, 'generic'),
    row(5, 'StaticText', { name: 'Open' }),
    row(6, 'InlineTextBox'),
    row(2, 'paragraph'),
    row(3, 'StaticText', { name: 'Body text' }),
    row(4, 'InlineTextBox'),
    row(3, 'LineBreak'),
    row(3, 'StaticText'),
    row(2, 'rowgroup'),
    row(2, 'presentation'),
    row(2, 'region'),
  ];
  assert.deepEqual(project(rows), [
    { depth: 0, role: 'RootWebArea', name: 'Fixture' },
    { depth: 1, role: 'button', name: 'Open' },
    { depth: 1, role: 'paragraph' },
    { depth: 2, role: 'StaticText', name: 'Body text' },
  ]);
  // A left-out row does not count toward the depth limit.
  assert.deepEqual(
    project(rows, { filter: 'all', depth: 2 }).map(({ role }) => role),
    ['RootWebArea', 'button', 'paragraph'],
  );
});

test('text is kept unless its parent has the same name, and the root title is not a parent name', () => {
  const rows = [
    row(0, 'RootWebArea', { name: 'Fixture' }),
    row(1, 'StaticText', { name: 'Fixture' }),
    row(1, 'heading', { name: 'Title here' }),
    row(2, 'StaticText', { name: 'Title' }),
    row(1, 'listitem'),
    row(2, 'generic'),
    row(3, 'StaticText', { name: 'Item' }),
  ];
  assert.deepEqual(
    project(rows).map(({ depth, role, name }) => [depth, role, name]),
    [
      [0, 'RootWebArea', 'Fixture'],
      [1, 'StaticText', 'Fixture'],
      [1, 'heading', 'Title here'],
      [2, 'StaticText', 'Title'],
      [1, 'listitem', undefined],
      [2, 'StaticText', 'Item'],
    ],
  );
});

test('a wrapper or text row with any other information stays', () => {
  const details = [
    { name: 'Label' },
    { value: 'Value' },
    { state: { focused: true } },
    { level: 2 },
    { href: 'https://fixture.test/' },
    { manual: true },
    { actionable: true },
  ];
  for (const extra of details) {
    const rows = [row(0, 'main'), row(1, 'generic', extra)];
    assert.equal(project(rows).length, 2, JSON.stringify(extra));
  }
  const repeated = [
    row(0, 'button', { name: 'Open' }),
    row(1, 'StaticText', { name: 'Open', state: { focused: true } }),
  ];
  assert.equal(project(repeated).length, 2);
});
