import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { platformTools } from '../../../src/protocol/capabilities.js';

const read = (path) => readFile(new URL(`../../../${path}`, import.meta.url), 'utf8');
const names = (platform) => platformTools(platform).map(({ name }) => name);

test('the parity audit and extension README reflect the tools that platformTools() advertises', async () => {
  const [parity, extensionReadme, manifest] = await Promise.all([
    read('docs/parity.md'),
    read('docs/extension.md'),
    read('package.json').then(JSON.parse),
  ]);
  const chrome = names('chrome');
  const firefox = names('firefox');

  const gap = parity.match(
    /Firefox advertises (\d+) of the ([\d.]+) Chrome build's (\d+) MCP tools\. The absent tools are ([^.]+)\./,
  );
  assert.ok(gap, 'docs/parity.md states the Firefox tool gap');
  assert.deepEqual([Number(gap[1]), gap[2], Number(gap[3])], [firefox.length, manifest.version, chrome.length]);
  const absent = [...gap[4].matchAll(/`(browser_\w+)`/g)].map(([, name]) => name);
  assert.deepEqual(
    absent,
    chrome.filter((name) => !firefox.includes(name)),
  );

  const table = [...extensionReadme.matchAll(/^\| `(browser_\w+)` \|/gm)].map(([, name]) => name);
  assert.deepEqual([...table].sort(), [...chrome].sort());
});

test('the 0.6.0 Chrome live run observed 32 tools', async () => {
  const [parity, readme] = await Promise.all([read('docs/parity.md'), read('README.md')]);
  assert.match(parity, /The unpacked 0\.6\.0 build [^.]+ offered 32 MCP tools\./);
  assert.match(readme, /The unpacked 0\.6\.0 Chrome build [^.]+\. A local MCP client discovered 32 tools,/);
});

test('the parity audit describes every screenshot pointer gesture and the Firefox download tool', async () => {
  const parity = await read('docs/parity.md');
  const pointer = platformTools('chrome').find(({ name }) => name === 'browser_pointer');
  assert.deepEqual(pointer.inputSchema.properties.gesture.enum, ['click', 'double', 'right', 'hover', 'drag']);
  assert.match(parity, /screenshot-bound coordinate click, double-click, right-click, hover and drag/);
  assert.ok(names('firefox').includes('browser_download'));
  assert.match(parity, /Firefox does provide `browser_download`/);
});
