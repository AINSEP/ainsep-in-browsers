import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { platformTools } from '../../../src/protocol/capabilities.js';

const read = (path) => readFile(new URL(`../../../${path}`, import.meta.url), 'utf8');
const names = (platform) => platformTools(platform).map(({ name }) => name);

test('the parity audit and guides match the current tool catalog', async () => {
  const [parity, readme, extensionReadme, manifest] = await Promise.all([
    read('docs/parity.md'),
    read('README.md'),
    read('docs/extension.md'),
    read('package.json').then(JSON.parse),
  ]);
  const chrome = names('chrome');
  const firefox = names('firefox');

  const gap = parity.match(
    /Firefox advertises (\d+) of the ([\d.]+) Chrome build[’']s (\d+) MCP tools\. Chrome also advertises ([^.]+)\./,
  );
  assert.ok(gap, 'docs/parity.md states the Firefox tool gap');
  assert.deepEqual([Number(gap[1]), gap[2], Number(gap[3])], [firefox.length, manifest.version, chrome.length]);
  const absent = [...gap[4].matchAll(/`(browser_\w+)`/g)].map(([, name]) => name);
  assert.deepEqual(
    absent,
    chrome.filter((name) => !firefox.includes(name)),
  );

  assert.ok(readme.includes(`Chrome advertises ${chrome.length} MCP tools`));
  assert.ok(readme.includes(`Firefox advertises ${firefox.length} MCP tools`));

  const toolTable = extensionReadme.split('\n\n').find((block) => block.startsWith('| Tool '));
  assert.ok(toolTable, 'docs/extension.md contains the tool table');
  // Read the inline-code tool name in the first cell of each data row.
  const table = [...toolTable.matchAll(/^\| `(\w+)` +\|/gm)].map(([, name]) => name);
  assert.deepEqual([...table].sort(), [...chrome].sort());
});

test('the Chrome 158 live run retains its observed tool count', async () => {
  const documents = await Promise.all([read('README.md'), read('docs/parity.md')]);
  // Match the historical run's report, which records the count at the time of that run.
  for (const document of documents) assert.match(document, /Chrome 158 profile[^\n]*\bdiscovered 32 tools\b/u);
});

test('the parity audit describes every screenshot pointer gesture and the Firefox download tool', async () => {
  const parity = await read('docs/parity.md');
  const pointer = platformTools('chrome').find(({ name }) => name === 'browser_pointer');
  assert.deepEqual(pointer.inputSchema.properties.gesture.enum, [
    'click',
    'double',
    'right',
    'middle',
    'hover',
    'drag',
  ]);
  assert.match(parity, /screenshot-bound coordinate click, double-click, right-click, middle-click, hover and drag/);
  assert.ok(names('firefox').includes('browser_download'));
  assert.match(parity, /Firefox does provide `browser_download`/);
});
