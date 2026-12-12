import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { Linter } from 'eslint';

const root = new URL('../../../', import.meta.url);
const extension = new URL('src/', root);
const protocol = new URL('protocol/', extension);
const linter = new Linter();

async function inspectModule(file) {
  const imports = [];
  const rule = {
    create: () => ({
      'ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression'({ source }) {
        if (typeof source?.value === 'string') imports.push(source.value);
      },
    }),
  };
  const errors = linter.verify(
    await readFile(file, 'utf8'),
    [{ plugins: { local: { rules: { imports: rule } } }, rules: { 'local/imports': 'error' } }],
    { allowInlineConfig: false },
  );
  assert.deepEqual(errors, [], file.href);
  const code = linter.getSourceCode();
  const globals = code.getScope(code.ast).through.map(({ identifier }) => identifier.name);
  return { imports, globals };
}

async function modules(directory, suffix, recursive = false) {
  const entries = await readdir(directory, { recursive, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix) && !/\.(?:test|spec)\./.test(entry.name))
    .map(({ parentPath, name }) => pathToFileURL(join(parentPath, name)));
}

function resolveLocal(specifier, file) {
  if (/^(?:\.{1,2}\/|\/|file:)/i.test(specifier)) return new URL(specifier, file).href;
  return '';
}

test('the protocol is independent and companion and script imports into the extension use only the protocol', async () => {
  const protocolModules = await modules(protocol, '.js', true);
  assert.ok(protocolModules.length > 0, 'discover at least one protocol module before checking its imports');
  for (const file of protocolModules) {
    const { imports, globals } = await inspectModule(file);
    for (const specifier of imports) {
      assert.ok(resolveLocal(specifier, file).startsWith(protocol.href), `${file.href} imports ${specifier}`);
    }
    assert.deepEqual(
      globals.filter((name) => ['browser', 'chrome', 'globalThis'].includes(name)),
      [],
      file.href,
    );
  }

  const companion = await modules(new URL('companion/', extension), '.mjs', true);
  const scripts = await modules(new URL('scripts/', root), '.mjs', true);
  assert.ok(companion.length > 0, 'discover the companion modules');
  assert.ok(scripts.length > 0, 'discover the script modules');
  for (const file of [...companion, ...scripts]) {
    const { imports } = await inspectModule(file);
    for (const specifier of imports) {
      const target = resolveLocal(specifier, file);
      if (target.startsWith(extension.href) && !target.startsWith(new URL('companion/', extension).href)) {
        assert.ok(target.startsWith(protocol.href), `${file.href} imports ${specifier}`);
      }
    }
  }
});
