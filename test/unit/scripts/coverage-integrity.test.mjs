import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';
import { coverageExclusions, releaseSources, runtimeFiles } from '../../../scripts/coverage/inventory.mjs';
import { parseBaseline } from '../../../scripts/coverage/ratchet.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const linter = new Linter();
const directive = /^([\s*]*)(?:(?:istanbul|c8|v8)\s+ignore|node:coverage\s+(?:ignore|disable|enable))\b/gmu;

function filesIn(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : filesIn(file);
    return entry.isFile() ? [file] : [];
  });
}

function commentDirectives({ value, loc }) {
  const matches = [...value.matchAll(directive)];
  return matches.map((match, index) => {
    const start = match.index + match[1].length;
    const precedingLines = value.slice(0, start).split(/\r\n|[\n\r\u2028\u2029]/u).length - 1;
    const details = value.slice(match.index + match[0].length, matches[index + 1]?.index);
    return { line: loc.start.line + precedingLines, hasReason: / -- [ \t]*\S/u.test(details) };
  });
}

function ignoreDirectives(source, file) {
  const errors = linter.verify(source, {}, { allowInlineConfig: false });
  assert.deepEqual(errors, [], `Could not parse ${file} for coverage-ignore directives.`);
  return linter.getSourceCode().getAllComments().flatMap(commentDirectives);
}

test('coverage-ignore directives require reasons and their count must match the baseline', () => {
  const baseline = parseBaseline(readFileSync(join(root, 'scripts/coverage/baseline.json'), 'utf8'));
  const files = ['src', 'apps', 'scripts'].flatMap((directory) => filesIn(join(root, directory)));
  const directives = files
    .filter((file) => /\.[cm]?js$/.test(file))
    .flatMap((file) => {
      const name = relative(root, file);
      return ignoreDirectives(readFileSync(file, 'utf8'), name).map(({ line, hasReason }) => ({
        location: `${name}:${line}`,
        hasReason,
      }));
    });

  const missingReasons = directives.filter(({ hasReason }) => !hasReason).map(({ location }) => location);
  assert.deepEqual(missingReasons, [], 'Each listed coverage-ignore directive needs a reason after " -- ".');
  assert.equal(
    directives.length,
    baseline['ignore-directives'],
    `The coverage-ignore directive count must match the baseline (${directives.length} found, ${baseline['ignore-directives']} recorded).`,
  );
});

test('the directive scanner reports exact comment lines and checks the reason in the same comment', () => {
  const source = [
    'const label = "/* istanbul ignore file */";',
    '// c8 ignore next 3 -- exercised in the release smoke',
    '/*',
    ' * v8 ignore start',
    ' */',
    '/* istanbul ignore next -- */',
    '// -- a reason in a different comment',
    '/* istanbul',
    ' ignore next',
    ' * -- exercised by the browser smoke',
    ' */',
  ].join('\r\n');

  assert.deepEqual(
    ignoreDirectives(source, 'fixture.js'),
    [
      { line: 2, hasReason: true },
      { line: 4, hasReason: false },
      { line: 6, hasReason: false },
      { line: 8, hasReason: true },
    ],
    'strings are ignored and a reason must be nonempty and in the directive comment',
  );
});

test('the directive scanner counts Node coverage directives in comments', () => {
  const source = [
    'const label = "/* node:coverage ignore next */";',
    '/* node:coverage ignore next 2 -- exercised by the browser smoke */',
    '/* node:coverage disable */',
    '/*',
    ' * node:coverage enable -- resume after the smoke-only setup',
    ' */',
    '// node:coverage ignore next',
    '/* node:coverage enabled */',
  ].join('\n');

  assert.deepEqual(
    ignoreDirectives(source, 'fixture.js'),
    [
      { line: 2, hasReason: true },
      { line: 3, hasReason: false },
      { line: 5, hasReason: true },
      { line: 7, hasReason: false },
    ],
    'Node ignore, disable and enable directives count, with reasons required in their own comments',
  );
});

test('the runtime coverage inventory includes every JavaScript source file', () => {
  const measured = new Set(runtimeFiles(root));
  const omitted = ['src', 'apps']
    .flatMap((directory) => filesIn(join(root, directory)))
    .filter((file) => /\.m?js$/.test(file) && !measured.has(file))
    .map((file) => relative(root, file));
  assert.deepEqual(omitted, [], 'runtimeFiles must include every .js and .mjs file under src/ and apps/.');
});

test('coverage measures all repository modules in scripts apart from the three harness files', () => {
  const exclusions = ['scripts/coverage/coverage.mjs', 'scripts/coverage/loader.mjs', 'scripts/coverage/register.mjs'];
  assert.deepEqual(coverageExclusions, exclusions, 'only the instrumentation harness is exempt from script coverage');
  assert.deepEqual(
    releaseSources.toSorted(),
    ['scripts/build-files.mjs', 'scripts/build-imports.mjs', 'scripts/build-manifest.mjs', 'scripts/release.mjs'],
    'the four release sources retain their separate report',
  );
  const excluded = exclusions.map((file) => join(root, file));
  const scripts = join(root, 'scripts');
  const expected = filesIn(scripts).filter(
    (file) => ['.mjs', '.js', '.cjs'].includes(extname(file)) && !excluded.includes(file),
  );
  const runtime = runtimeFiles(root).filter((file) => file.startsWith(scripts + sep));
  assert.deepEqual(runtime, runtime.toSorted(), 'the runtime script inventory is sorted');
  const measured = [...runtime, ...releaseSources.map((file) => join(root, file))];
  assert.deepEqual(
    measured.sort(),
    expected.sort(),
    'the runtime and release reports measure every other script exactly once',
  );
});

test('the runtime coverage inventory discovers app files and skips installed dependencies', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ainsep-coverage-inventory-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const files = [
    'src/run.js',
    'src/run.test.mjs',
    'apps/second/nested/tool.js',
    'apps/first/helper.spec.mjs',
    'apps/first/node_modules/local.js',
    'apps/node_modules/shared.mjs',
    'apps/README.md',
    'scripts/nested/tool.cjs',
    'scripts/nested/tool.mjs',
    'scripts/nested/tool.js',
    'scripts/release.mjs',
    'scripts/coverage/register.mjs',
  ];
  for (const name of files) {
    const file = join(directory, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  symlinkSync('README.md', join(directory, 'apps', 'linked.js'));

  assert.deepEqual(
    runtimeFiles(directory),
    [
      'apps/first/helper.spec.mjs',
      'apps/second/nested/tool.js',
      'scripts/nested/tool.cjs',
      'scripts/nested/tool.js',
      'scripts/nested/tool.mjs',
      'src/run.js',
    ].map((file) => join(directory, file)),
    'the sorted inventory includes nested app and script modules and skips dependencies, symlinks and release sources',
  );
});

test('every release coverage inventory entry is an existing file', () => {
  for (const file of releaseSources) {
    assert.ok(statSync(join(root, file), { throwIfNoEntry: false })?.isFile(), `${file} must be an existing file.`);
  }
});
