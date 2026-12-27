import assert from 'node:assert/strict';
import test from 'node:test';
import { main } from '../../../scripts/why-comments.mjs';

const sourcePath = 'src/example.js';
const mergeBase = '1234567890abcdef';

function run(patch, sources = {}, args = ['origin/topic']) {
  const calls = [];
  const output = [];
  const errors = [];
  const process = {};
  main(args, {
    process,
    log: (message) => output.push(message),
    error: (message) => errors.push(message),
    execFileSync(command, args, options) {
      assert.equal(command, 'git', 'the CLI reads committed source through Git');
      assert.equal(options.cwd.href, new URL('../../../', import.meta.url).href, 'Git runs at the checkout root');
      assert.equal(options.encoding, 'utf8', 'Git output is read as text');
      calls.push(args);
      if (args[0] === 'merge-base') return `${mergeBase}\n`;
      if (args[0] === 'diff') return patch;
      const object = args[2];
      assert.ok(Object.hasOwn(sources, object), `mock HEAD contains ${object}`);
      return sources[object];
    },
  });
  return { calls, errors, output, exitCode: process.exitCode };
}

function filePatch(path, hunks, header = `b/${path}`) {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ ${header}`, ...hunks].join('\n');
}

function checkSource(source, additions = source.map((_, index) => index + 1)) {
  const hunks = additions.flatMap((number) => [`@@ -0,0 +${number} @@`, `+${source[number - 1]}`]);
  return run(filePatch(sourcePath, hunks), { [`HEAD:${sourcePath}`]: source.join('\n') });
}

function finding(line, kind, path = sourcePath) {
  return `${path}:${line}: ${kind} needs a why-comment (say why, not what)`;
}

test('the CLI reads added source from HEAD at the Git merge base comparison', () => {
  const js = 'src/with spaces.js';
  const mjs = 'apps/café"file.mjs';
  const patch = [
    filePatch(
      js,
      ['@@ -3,3 +3,3 @@', ' unchanged();', '-old', '-lines', '+const pattern = /match/;', '+read();'],
      `b/${js}\t`,
    ),
    filePatch(js, ['@@ -8 +7,0 @@', '-removed();']),
    filePatch('src/removed.js', ['@@ -1 +0,0 @@', '-removed();'], '/dev/null'),
    filePatch('src/panel.html', ['@@ -0,0 +1 @@', '+<p>59</p>']),
    filePatch('src/panel.json', ['@@ -0,0 +1 @@', '+59']),
    filePatch('apps/example.test.mjs', ['@@ -0,0 +1 @@', '+read(59);']),
    filePatch('src/example.spec.js', ['@@ -0,0 +1 @@', '+read(59);']),
    filePatch('apps/tests/example.js', ['@@ -0,0 +1 @@', '+read(59);']),
    'diff --git a/src/old.js b/src/renamed.js\nsimilarity index 100%',
    filePatch(
      mjs,
      ['@@ -0,0 +1 @@', '+read(75);', '\\ No newline at end of file'],
      '"b/apps/caf\\303\\251\\"file.mjs"',
    ),
  ].join('\n');
  const result = run(patch, {
    [`HEAD:${js}`]: 'read(75);\r\n\r\nunchanged();\r\nconst pattern = /match/;\r\nread();',
    [`HEAD:${mjs}`]: 'read(75);',
  });

  assert.deepEqual(
    result.calls,
    [
      ['merge-base', '--end-of-options', 'origin/topic', 'HEAD'],
      [
        'diff',
        '--no-ext-diff',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--unified=0',
        '--no-color',
        `${mergeBase}...HEAD`,
        '--',
        'src',
        'apps',
      ],
      ['show', '--end-of-options', `HEAD:${js}`],
      ['show', '--end-of-options', `HEAD:${mjs}`],
    ],
    'only JavaScript source with additions is read, using full decoded paths and protected ref arguments',
  );
  assert.deepEqual(
    result.output,
    [finding(4, 'regular expression', js), finding(1, 'magic number', mjs), 'Why-comments: 2 finding(s).'],
    'diagnostics identify each added line and omit unchanged debt',
  );
  assert.deepEqual(result.errors, [], 'findings use the same output stream as their summary');
  assert.equal(result.exitCode, 1, 'a finding fails the gate');
});

test('the CLI prints usage for missing or extra arguments and passes an empty diff', () => {
  for (const args of [[], ['origin/main', 'extra']]) {
    const result = run('', {}, args);
    assert.deepEqual(result.calls, [], 'usage errors are detected before invoking Git');
    assert.deepEqual(
      result.errors,
      ['Usage: node scripts/why-comments.mjs <base-ref>'],
      'the CLI prints its invocation',
    );
    assert.equal(result.exitCode, 1, 'invalid arguments fail the CLI');
  }
  const result = run('');
  assert.deepEqual(result.output, ['Why-comments: 0 finding(s).'], 'a clean diff reports a zero summary');
  assert.equal(result.exitCode, 0, 'a clean diff passes the gate');
});

test('the lexer recognizes regexes and ignores digits and comment syntax inside quoted text', () => {
  const result = checkSource([
    '/first/.test(input);',
    'const pattern = /[/*]\\/[39]+/gi;',
    'const constructed = new RegExp("pattern");',
    'const named = new RegExpBuilder(0);',
    'call(RegExp);',
    'const thousand34 = number / 2 / other;',
    'const divide = numerator',
    '  / 2;',
    'const quoted = "a\\" // 47 new RegExp(";',
    "const single = '\\' /* /regex/ sleep(450)';",
    'const template = `\\` ${setTimeout(handler, 54)} // 71`;',
    'const über59 = true;',
    'const fromString = "//" + 23;',
    'setTimeout(() => /pattern/.test(input), 75);',
    'const \\u{104}lient = true;',
    'const constructor = new RegExp;',
    'if (check(input)) /pattern/.test(input);',
    'const ratio = getTotal() / 2 / divisor;',
    'const ratioAgain = getTotal(',
    '  value) / 2;',
  ]);

  assert.deepEqual(
    result.output,
    [
      finding(1, 'regular expression'),
      finding(2, 'regular expression'),
      finding(3, 'regular expression'),
      finding(13, 'magic number'),
      finding(14, 'regular expression'),
      finding(17, 'regular expression'),
      'Why-comments: 6 finding(s).',
    ],
    'the gate distinguishes regexes from division and reports one finding on a line with multiple kinds',
  );
});

test('only descriptive top-level constants, common values, and literal array indexes are exempt', () => {
  const result = checkSource([
    'const TIMEOUT_MS = 20;',
    'export const retryDelay = -30',
    'const warmupMs = +0x20;',
    'const interval = 12;',
    'const SIZE = 3;',
    'const fallbackSize = 4 + 5;',
    'const backupSize = getLimit();',
    'const [item] = [6];',
    'const selected = entries[-40] ?? entries?.[24];',
    'const divided = total - 100;',
    'const scaled = .5 + 1e3 + 0o70 + 0b110 + 0x10 + 5_000n;',
    'const allowed = [-1, +2, 100n, 0x64, 1.0, 0];',
    'const negative = -100;',
    'const withIndexExpression = entries[offset + 42];',
    'function retry() {',
    '  const retryDelay = 300;',
    '}',
    'const lookup = entries[80 + offset];',
  ]);

  assert.deepEqual(
    result.output,
    [...[4, 5, 6, 8, 11, 13, 14, 16, 18].map((line) => finding(line, 'magic number')), 'Why-comments: 9 finding(s).'],
    'numeric expressions, array elements and local constants still need a comment',
  );
});

test('timing calls require a comment even for otherwise exempt numeric literals', () => {
  const result = checkSource([
    'setTimeout(() => finish(0, 1), 0);',
    'clock.setInterval(handler, 1, data);',
    'delay(+2, signal);',
    'sleep(-1);',
    'AbortSignal.timeout(100);',
    'clock.timeout(100);',
    'timeout(100);',
    'setTimeout(handler, offset, 1);',
    'setTimeout(handler);',
    'sleep(offset + 1);',
    'sleep(+offset);',
    'sleep(~2);',
    'setTimeout(',
  ]);

  assert.deepEqual(
    result.output,
    [...[1, 2, 3, 4, 5].map((line) => finding(line, 'literal delay')), 'Why-comments: 5 finding(s).'],
    'timer matching uses the delay argument and tolerates an incomplete call',
  );
});

test('multiline timing calls point to an added delay or to the added call if its delay was unchanged', () => {
  const result = checkSource(
    ['setTimeout(', '  () => { finish(0, 1); },', '  1,', ');', 'sleep(', '  100', ');'],
    [3, 5],
  );
  assert.deepEqual(
    result.output,
    [finding(3, 'literal delay'), finding(5, 'literal delay'), 'Why-comments: 2 finding(s).'],
    'each multiline diagnostic points to an added line',
  );
});

test('why-comments can be trailing or up to three lines above, including on unchanged lines', () => {
  const result = checkSource(
    [
      '// Browser-generated labels include this prefix.',
      '',
      'prepare();',
      'const pattern = /prefix/;',
      'const tooFar = /another/;',
      'let limit = 99; // The API reserves its final slot.',
      'let minimum = 15; /* This leaves room for a header. */  ',
      '/* This draft is here for comparison.',
      ' * setTimeout(handler, 400);',
      ' const ignored = 45;',
      ' */',
      'let size = 50;',
      'prepare();',
      'prepare();',
      'const far = /q/;',
      'const leading = /* inline before the value */ 41;',
    ],
    [4, 5, 6, 7, 9, 10, 12, 15, 16],
  );

  assert.deepEqual(
    result.output,
    [
      finding(5, 'regular expression'),
      finding(15, 'regular expression'),
      finding(16, 'magic number'),
      'Why-comments: 3 finding(s).',
    ],
    'the gate uses committed comment context and accepts comments only on the same line after code or directly above',
  );
});

test('leading block comments explain code on the same line', () => {
  assert.deepEqual(checkSource(['/* Server permits this window. */ sleep(42);']).output, [
    'Why-comments: 0 finding(s).',
  ]);
});

test('a returned array is a literal and a computed access is an index', () => {
  const result = checkSource(['function values() { return [42]; }', 'const value = values()[42];']);
  assert.deepEqual(result.output, [finding(1, 'magic number'), 'Why-comments: 1 finding(s).']);
});

test('plain regex calls and injected or optional timers need explanations', () => {
  const result = checkSource([
    'RegExp(pattern);',
    'setTimeout?.(callback, 0);',
    'clock.setTimer(callback, 1);',
    'const timer = setTimeout;',
  ]);
  assert.deepEqual(result.output, [
    finding(1, 'regular expression'),
    finding(2, 'literal delay'),
    finding(3, 'literal delay'),
    'Why-comments: 3 finding(s).',
  ]);
});
