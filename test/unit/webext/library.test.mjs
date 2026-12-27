import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibrary } from '../../../src/webext/library.js';

test('browser history resolves equal timestamps before paging and deduplicates native records', async () => {
  const records = [
    { id: 'b', url: 'https://fixture.test/b?token=secret', title: 'Café', lastVisitTime: 100, visitCount: 3 },
    { id: 'c', url: 'https://fixture.test/c', title: 'Card 4111 1111 1111 1111', lastVisitTime: 100 },
    { id: 'a', url: 'https://fixture.test/a', lastVisitTime: 100 },
    { id: 'b', url: 'https://fixture.test/b', lastVisitTime: 99 },
    { id: 'old', url: 'https://fixture.test/old', lastVisitTime: 20 },
  ];
  const calls = [];
  const library = createLibrary({
    history: {
      search: async (input) => {
        calls.push(input);
        return records.slice(0, input.maxResults);
      },
    },
  });
  const first = await library.search({ action: 'search_history', query: 'Café', count: 1 });
  assert.deepEqual(first.entries, [{ title: '', url: 'https://fixture.test/a', lastVisitTime: 100 }]);
  assert.equal(first.nextOffset, 1);
  assert.equal(calls[0].startTime, 0);
  assert.equal(calls[0].text, 'Café');
  assert.ok(calls.length > 1);
  const second = await library.search({
    action: 'search_history',
    query: '',
    offset: 1,
    count: 3,
    startTime: 15,
    endTime: 105,
  });
  assert.equal(calls.at(-1).startTime, 15);
  assert.equal(calls.at(-1).endTime, 105);
  assert.equal(second.entries[0].url, 'https://fixture.test/b?token=[redacted]');
  assert.equal(second.entries[0].visitCount, 3);
  assert.equal(second.entries[1].title, 'Card [redacted]');
  assert.equal(second.nextOffset, undefined);
});

test('bookmarks browse folder children and sanitize library URLs and titles', async () => {
  const entries = [
    {
      id: '2',
      parentId: 'folder',
      title: 'Docs',
      url: 'https://addons.mozilla.org/fixture?token=secret',
      dateAdded: 40,
    },
    { id: '1', parentId: 'folder', title: 'Page setting', url: 'about:config', dateAdded: 40 },
    { id: '3', parentId: 'folder', title: 'Script shortcut', url: 'javascript:passcode=secret', dateAdded: 20 },
  ];
  const queried = [];
  const library = createLibrary({
    bookmarks: {
      getTree: async () => [{ id: 'folder', title: 'Folder', children: entries }],
      search: async (query) => {
        queried.push(query);
        return [{ id: 'folder' }, ...entries];
      },
      get: async () => [{ id: 'folder', title: 'Fixture folder' }],
    },
  });
  const first = await library.search({ action: 'search_bookmarks', query: '', count: 1 });
  assert.equal(first.entries[0].url, 'about:config');
  assert.equal(first.entries[0].folder, 'Fixture folder');
  assert.equal(first.nextOffset, 1);
  const next = await library.search({ action: 'search_bookmarks', query: 'É', offset: 1 });
  assert.deepEqual(queried, ['É']);
  assert.deepEqual(
    next.entries.map(({ url }) => url),
    ['https://addons.mozilla.org/fixture?token=[redacted]', 'javascript:'],
  );
  assert.ok(next.untrustedPageContent);
});

test('library search handles unavailable folder metadata and normalizes incomplete records', async () => {
  const api = {
    history: {
      search: async () => [
        { title: 'missing address' },
        { url: 'invalid address', title: 'Invalid address' },
        { url: 'https://fixture.test/complete', title: 'Visit', lastVisitTime: 2, visitCount: 3 },
      ],
    },
    bookmarks: {
      search: async () => [
        { id: 'first', parentId: 'folder', url: 'about:settings' },
        { id: 'second', url: 'http://fixture.test/' },
      ],
      get: async () => {
        throw new Error('Folder removed');
      },
    },
  };
  const library = createLibrary(api);
  const history = await library.search({ action: 'search_history', query: '' });
  assert.deepEqual(
    history.entries.map(({ url }) => url),
    ['https://fixture.test/complete', ''],
  );
  const bookmarks = await library.search({ action: 'search_bookmarks', query: 'find' });
  assert.deepEqual(
    bookmarks.entries.map(({ folder, title }) => ({ folder, title })),
    [
      { folder: undefined, title: '' },
      { folder: undefined, title: '' },
    ],
  );
  assert.deepEqual((await library.search({ action: 'search_bookmarks', query: 'find', offset: 2 })).entries, []);
  api.bookmarks.get = async () => [{ id: 'folder' }];
  assert.equal((await library.search({ action: 'search_bookmarks', query: 'find' })).entries[0].folder, undefined);
});
