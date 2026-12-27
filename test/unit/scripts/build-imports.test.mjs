import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyPackageImports } from '../../../scripts/build-imports.mjs';

const missing = './missing.js';

for (const [file, source] of [
  ['panel.html', '<template><img src="./missing.js"></template>'],
  ['panel.css', '@import "./missing.js";'],
  ['panel.html', `<iframe src="${missing}"></iframe>`],
  ['panel.html', `<video src="${missing}"></video>`],
  ['panel.html', `<video><source src="${missing}"></video>`],
  ['panel.html', `<object data="${missing}"></object>`],
  ['panel.css', `body { background: url("${missing}") }`],
  ['panel.js', `void import(${JSON.stringify(missing)});`],
]) {
  test(`package references include ${source}`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'adapter-build-imports-'));
    t.after(() => rm(directory, { force: true, recursive: true }));
    await writeFile(join(directory, file), source);
    await assert.rejects(verifyPackageImports(directory, [file]), {
      message: `${file} references ${missing}, which does not resolve inside the package.`,
    });
  });
}

test('package references resolve through injected IO in nested pages, styles and scripts', async (t) => {
  const entries = new Map([
    [
      'panel/index.html',
      `<iframe src=" frame.html?mode=test "></iframe>
      <video poster="../poster.png"><source src="https://example.test/video"></video>
      <object data="#inline"></object><iframe src=""></iframe>
      <style>body { background: url('../poster.png') }</style>
      <img style="--art: url(../poster.png)" src="../poster.png">`,
    ],
    ['panel/frame.html', '<script src="/main.js"></script>'],
    [
      'panel/view.css',
      `/* url(ignored.png) */ body {
      background: url(../poster.png), url(data:image/png;base64,AA==);
      content: 'url(ignored.png)';
    }`,
    ],
    ['main.js', 'export const local = true; const path = "./main.js"; void import(path); void import(`./main.js`);'],
    ['poster.png', null],
  ]);
  const readFile = t.mock.fn(async (path, encoding) => {
    assert.equal(encoding, 'utf8');
    const name = path.slice('/package/'.length);
    assert.equal(path, join('/package', name));
    assert.equal(typeof entries.get(name), 'string');
    return entries.get(name);
  });
  await verifyPackageImports('/package', [...entries.keys()], { readFile });
  assert.deepEqual(
    readFile.mock.calls.map(({ arguments: [path] }) => path),
    ['/package/panel/index.html', '/package/panel/frame.html', '/package/panel/view.css', '/package/main.js'],
  );
});

test('literal dynamic imports obey the same local-only rule as static modules', async () => {
  const readFile = async () => 'async function load() { return import("unbundled"); }';
  await assert.rejects(verifyPackageImports('/package', ['main.mjs'], { readFile }), {
    message: 'main.mjs references unbundled, which does not resolve inside the package.',
  });
});

test('bad escapes report the importer and CSS ignores non-import strings', async () => {
  await assert.rejects(
    verifyPackageImports('.', ['panel.css'], {
      readFile: async () => '@import url("broken%"); @media screen { body {content:"ok"} }',
    }),
    /panel.css references broken%/,
  );
});

test('named exports distinguish empty module specifiers from local exports', async () => {
  const readFile = async () => "const y = 1; export { y }; export { x } from '';";
  await assert.rejects(verifyPackageImports('/package', ['main.js'], { readFile }), {
    message: 'main.js references , which does not resolve inside the package.',
  });
});
