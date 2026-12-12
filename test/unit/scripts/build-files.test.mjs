import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { runtimePaths } from '../../../scripts/build-files.mjs';

function entry(name, type = 'file') {
  return {
    name,
    isFile: () => type === 'file',
    isDirectory: () => type === 'directory',
    isSymbolicLink: () => type === 'link',
  };
}

test('the runtime inventory follows only package directories and sorts each read', async (t) => {
  const root = '/checkout';
  const directories = new Map([
    [
      root,
      [
        entry('Z.js'),
        entry('a.js'),
        entry('.cache', 'directory'),
        entry('shared', 'directory'),
        entry('node_modules', 'directory'),
        entry('omitted', 'directory'),
        entry('notes.txt'),
      ],
    ],
    [join(root, 'shared'), [entry('helper.spec.js'), entry('script.js')]],
  ]);
  const readDirectory = t.mock.fn(async (path, options) => {
    assert.deepEqual(options, { withFileTypes: true });
    assert.ok(directories.has(path), `unexpected directory: ${path}`);
    return directories.get(path);
  });
  assert.deepEqual(await runtimePaths(root, new Set(['.js']), { readDirectory, omissions: new Set(['omitted']) }), [
    'Z.js',
    'a.js',
    join('shared', 'script.js'),
  ]);
  assert.deepEqual(
    readDirectory.mock.calls.map(({ arguments: [path] }) => path),
    [root, join(root, 'shared')],
  );
});

test('the runtime inventory rejects a link in a nested package directory', async () => {
  const readDirectory = async (path) =>
    path === '/checkout' ? [entry('shared', 'directory')] : [entry('link.js', 'link')];
  await assert.rejects(runtimePaths('/checkout', new Set(['.js']), { readDirectory }), {
    message: `Resolve the symbolic link before packaging ${join('shared', 'link.js')}.`,
  });
});
