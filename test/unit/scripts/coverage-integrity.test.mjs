import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';
import { releaseSources, runtimeFiles } from '../../../scripts/coverage/inventory.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const linter = new Linter();
const directive = /^([\s*]*)(?:istanbul|c8|v8)\s+ignore\b/gmu;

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

test('coverage-ignore directives require reasons and their count can only shrink', () => {
  const baseline = JSON.parse(readFileSync(join(root, 'scripts/coverage/baseline.json'), 'utf8'));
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
  assert.ok(
    directives.length <= baseline['ignore-directives'],
    `The coverage-ignore directive count can only shrink (${directives.length} found, ${baseline['ignore-directives']} allowed).`,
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

test('the runtime coverage inventory includes every JavaScript source file', () => {
  const measured = new Set(runtimeFiles(root));
  const omitted = filesIn(join(root, 'src'))
    .filter((file) => /\.m?js$/.test(file) && !measured.has(file))
    .map((file) => relative(root, file));
  assert.deepEqual(omitted, [], 'runtimeFiles must include every .js and .mjs file under src/.');
});

test('every release coverage inventory entry is an existing file', () => {
  for (const file of releaseSources) {
    assert.ok(statSync(join(root, file), { throwIfNoEntry: false })?.isFile(), `${file} must be an existing file.`);
  }
});
