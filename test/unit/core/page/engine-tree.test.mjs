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
  const facts = entries.map(() => ({}));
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
