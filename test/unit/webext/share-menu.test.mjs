import assert from 'node:assert/strict';
import test from 'node:test';
import { createShareMenu } from '../../../src/webext/share-menu.js';
import english from '../../../src/core/locales/en.json' with { type: 'json' };

const tab = { id: 3 };
const shareId = 'ainsep-send-to-agent';
const first = { id: 'agent:1', label: 'R&D %s' };
const second = { id: 'agent:2', label: 'Reports' };
const pageContexts = ['page', 'frame', 'selection', 'link', 'editable', 'image', 'video', 'audio'];

test('browser menus escape native formatting and send only the selected recipient and source frame', async (t) => {
  const create = t.mock.fn((_entry, completed) => completed());
  const removeAll = t.mock.fn(async () => {});
  const addListener = t.mock.fn();
  const received = t.mock.fn();
  const watch = t.mock.fn();
  const menu = createShareMenu(
    { runtime: {}, contextMenus: { create, removeAll, onClicked: { addListener } } },
    {
      get: async () => ({}),
      watch,
    },
  );
  menu.attach(received);
  await menu.update([]);
  const [click] = addListener.mock.calls[0].arguments;
  click({ menuItemId: 'unrelated' }, tab);
  click({ menuItemId: 8 }, tab);
  click({ menuItemId: shareId });
  assert.equal(received.mock.callCount(), 0);
  click({ menuItemId: shareId, pageUrl: 'https://fixture.test/' }, tab);
  assert.deepEqual(received.mock.calls[0].arguments[0], {
    owner: undefined,
    tab,
    frameId: 0,
    mode: 'context',
    href: 'https://fixture.test/',
  });
  await menu.update([first]);
  click({ menuItemId: shareId, selectionText: 'raw', frameId: 7, frameUrl: 'https://fixture.test/frame' }, tab);
  assert.deepEqual(received.mock.calls[1].arguments[0], {
    owner: first.id,
    tab,
    frameId: 7,
    mode: 'selection',
    href: 'https://fixture.test/frame',
  });
  await menu.update([first, second]);
  assert.deepEqual(
    create.mock.calls.slice(-4).map(({ arguments: [entry] }) => entry),
    [
      { id: first.id, parentId: shareId, title: 'R&&D %\u200bs', contexts: pageContexts },
      {
        id: `ainsep-send-page-picture:${first.id}`,
        parentId: 'ainsep-send-page-picture',
        title: 'R&&D %\u200bs',
        contexts: pageContexts,
      },
      { id: second.id, parentId: shareId, title: second.label, contexts: pageContexts },
      {
        id: `ainsep-send-page-picture:${second.id}`,
        parentId: 'ainsep-send-page-picture',
        title: second.label,
        contexts: pageContexts,
      },
    ],
  );
  click({ menuItemId: second.id }, tab);
  assert.equal(received.mock.calls[2].arguments[0].owner, second.id);
  click({ menuItemId: shareId }, tab);
  assert.equal(received.mock.calls[3].arguments[0].owner, undefined);
  click({ menuItemId: `ainsep-send-page-picture:${second.id}`, selectionText: 'ignore this' }, tab);
  assert.deepEqual(received.mock.calls[4].arguments[0], { owner: second.id, tab, mode: 'picture' });
  const [languageChanged] = watch.mock.calls[0].arguments;
  languageChanged({ ainsepLanguage: { newValue: 'en' } });
  await menu.update([first, second]);
  assert.equal(removeAll.mock.callCount(), 4);
});

test('menus tolerate missing vendor APIs and retry a refused rebuild', async (t) => {
  const absent = createShareMenu({}, { get: async () => ({}) });
  absent.attach(() => {});
  await absent.update([]);
  const removeAll = t.mock.fn(async () => {});
  removeAll.mock.mockImplementationOnce(async () => {
    throw new Error('Menus closed');
  });
  const created = [];
  const menu = createShareMenu(
    {
      runtime: {},
      i18n: { getUILanguage: () => 'en' },
      contextMenus: { create: ({ id }) => created.push(id), removeAll },
    },
    { get: async () => ({}) },
  );
  await menu.update([first]);
  assert.deepEqual(created, [], 'a refused rebuild leaves no half-built menu');
  await menu.update([first]);
  assert.equal(removeAll.mock.callCount(), 2);
  assert.deepEqual(created, [shareId, 'ainsep-send-page-picture'], 'the retry repopulates both menus');
});

test('a refused rebuild does not invalidate a newer queued menu', async (t) => {
  const removeAll = t.mock.fn(async () => {});
  removeAll.mock.mockImplementationOnce(async () => {
    throw new Error('Old menus closed');
  });
  const created = [];
  const menu = createShareMenu(
    { runtime: {}, contextMenus: { create: ({ id }) => created.push(id), removeAll } },
    { get: async () => ({}) },
  );
  void menu.update([first]);
  await menu.update([first, second]);
  await menu.update([first, second]);
  assert.equal(removeAll.mock.callCount(), 2);
  assert.deepEqual(created, [
    shareId,
    'ainsep-send-page-picture',
    first.id,
    `ainsep-send-page-picture:${first.id}`,
    second.id,
    `ainsep-send-page-picture:${second.id}`,
  ]);
});

test('a menu language change reads localized titles from the package', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(english)));
  const create = t.mock.fn();
  const menu = createShareMenu(
    { runtime: {}, contextMenus: { create, removeAll: async () => {} } },
    {
      get: async () => ({ ainsepLanguage: 'en' }),
    },
  );
  await menu.update([first]);
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(
    create.mock.calls.map(({ arguments: [entry] }) => entry.title),
    ['Send to agent', 'Send page picture to agent'],
  );
});
