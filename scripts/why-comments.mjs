import { execFileSync } from 'node:child_process';
import { runAsEntryPoint } from './cli-entry.mjs';

const checkout = new URL('../', import.meta.url);
const commentLookback = 3;
const commonNumbers = new Set([0, 1, -1, 2, 100]);
const controlHeaders = new Set(['if', 'while', 'for', 'with']);
const delayArguments = new Map([
  ['setTimeout', 1],
  ['setTimer', 1],
  ['setInterval', 1],
  ['delay', 0],
  ['sleep', 0],
]);
const bracketDepth = new Map([
  ['(', 1],
  ['[', 1],
  ['{', 1],
  [')', -1],
  [']', -1],
  ['}', -1],
]);

// Track block comments across lines so unchanged comments still apply to additions. The rest is a
// lexer heuristic because the gate runs without a parser. Slash uses the preceding token to infer
// whether an expression starts here. Template literals are lexed line by line, so regex-like or
// number-like text inside a multiline template can be mistaken for code. Nested interpolation can
// also confuse the scanner's backtick matching.
const quoted = /'(?:\\.|[^'\\])*'?|"(?:\\.|[^"\\])*"?|`(?:\\.|[^`\\])*`?/uy;
const regularExpression = /\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/[dgimsuvy]*/uy;
// Unicode escapes can belong to an identifier, so their digits must stay inside the word token.
const identifier =
  /(?:[$_\p{ID_Start}]|\\u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\}))(?:[$\u200c\u200d\p{ID_Continue}]|\\u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\}))*/uy;
// Keep each numeric literal intact so different bases and separators can be compared by value.
const numeric =
  /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?)n?/uy;
// Keep optional access and increment operators whole to distinguish them from a numeric sign.
const punctuation = /\s+|\?\.|\+\+|--|./uy;
const expressionPrefix =
  /^(?:[([{;,=:?~!&|+*/%<>^-]|return|throw|case|else|do|delete|void|typeof|yield|await|in|of|instanceof)$/u;
// A descriptive constant name contains a camelCase transition or an uppercase word separator.
const constantName = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z][A-Z0-9]*)+|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)$/u;

const gitEscapes = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '"': '"', '\\': '\\' };

function diffPath(header) {
  const name = header.split('\t')[0];
  if (name.startsWith('b/')) return name.slice(2);
  if (!name.startsWith('"b/')) return '';
  // Git quotes paths with special characters and may encode UTF-8 bytes as octal escapes.
  return name.slice(3, -1).replace(/(?:\\[0-7]{3})+|\\./gu, (escaped) => {
    if (escaped.length === 2) return gitEscapes[escaped[1]];
    const bytes = escaped
      .slice(1)
      .split('\\')
      .map((octal) => Number.parseInt(octal, 8));
    return Buffer.from(bytes).toString('utf8');
  });
}

function addedLines(patch) {
  const lines = new Set();
  let line;
  for (const entry of patch.split('\n')) {
    // Unified diff hunks give the starting line for both files. Reports use the new file's coordinates.
    const hunk = /^@@ -\S+ \+(\d+)/u.exec(entry);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (line === undefined) continue;
    if (entry.startsWith('+')) lines.add(line++);
    else if (entry.startsWith(' ')) line++;
  }
  return lines;
}

function addedJavaScript(diff) {
  const files = [];
  // The postimage header supplies the current path even when Git detects a rename.
  for (const patch of diff.split(/^diff --git /mu)) {
    const header = /^\+\+\+ (.+)$/mu.exec(patch);
    if (!header) continue;
    const path = diffPath(header[1]);
    if (!/^(?:src|apps)\/.*\.m?js$/su.test(path)) continue;
    if (/\.(?:test|spec)\.m?js$|\/(?:test|tests|__tests__)\//u.test(path)) continue;
    const lines = addedLines(patch);
    if (lines.size > 0) files.push({ path, lines });
  }
  return files;
}

function endOfComment(line, offset, state) {
  if (state.block || line.startsWith('/*', offset)) {
    const start = state.block ? offset : offset + 2;
    const end = line.indexOf('*/', start);
    state.block = end < 0;
    return state.block ? line.length : end + 2;
  }
  return line.startsWith('//', offset) ? line.length : offset;
}

function matchAt(pattern, line, offset) {
  pattern.lastIndex = offset;
  return pattern.exec(line)?.[0];
}

function startsExpression(previous) {
  return previous === undefined || expressionPrefix.test(previous.text);
}

function afterControlHeader(tokens) {
  if (tokens.at(-1)?.text !== ')') return false;
  // After a control header, a slash may start a statement with a regex literal.
  let depth = 0;
  for (let index = tokens.length - 1; index >= 0; index--) {
    depth += bracketDepth.get(tokens[index].text) ?? 0;
    if (depth === 0) return controlHeaders.has(tokens[index - 1]?.text);
  }
  return false;
}

function readToken(line, offset, tokens) {
  const string = matchAt(quoted, line, offset);
  if (string) return { text: string, kind: 'string' };
  if (line[offset] === '/' && (startsExpression(tokens.at(-1)) || afterControlHeader(tokens))) {
    const regex = matchAt(regularExpression, line, offset);
    if (regex) return { text: regex, kind: 'regex' };
  }
  const word = matchAt(identifier, line, offset);
  if (word) return { text: word, kind: 'code' };
  const number = matchAt(numeric, line, offset);
  if (number) return { text: number, kind: 'number' };
  const text = matchAt(punctuation, line, offset);
  return { text, kind: /^\s/u.test(text) ? 'space' : 'code' };
}

function scanLine(line, number, state) {
  const tokens = [];
  let hasComment = false;
  let leadingComment = false;
  let offset = 0;
  while (offset < line.length) {
    const afterComment = endOfComment(line, offset, state);
    if (afterComment > offset) {
      if (!tokens.length && !state.block) leadingComment = true;
      hasComment = true;
      offset = afterComment;
      continue;
    }
    const token = readToken(line, offset, tokens);
    offset += token.text.length;
    if (token.kind === 'space') continue;
    hasComment = false;
    tokens.push({ ...token, line: number });
  }
  // Require a comment line above the finding so a trailing comment stays attached to its own code.
  const commentLine = tokens.length === 0 && hasComment;
  return { tokens, commentLine, sameLineComment: hasComment || leadingComment };
}

function numberValue(token) {
  // Strip separators and the BigInt suffix to compare syntax variants of the exempt values.
  return Number(token.text.replaceAll('_', '').replace(/n$/u, ''));
}

function literalNumber(tokens) {
  const [first, second] = tokens;
  if (tokens.length === 1 && first.kind === 'number') return numberValue(first);
  if (tokens.length !== 2 || second.kind !== 'number') return;
  if (first.text === '-') return -numberValue(second);
  if (first.text === '+') return numberValue(second);
}

function namedNumber(tokens) {
  const declaration = tokens[0]?.text === 'export' ? tokens.slice(1) : tokens;
  const [keyword, name, assignment] = declaration.map(({ text }) => text);
  if (keyword !== 'const' || assignment !== '=' || !constantName.test(name)) return false;
  const end = declaration.at(-1).text === ';' ? -1 : declaration.length;
  return literalNumber(declaration.slice(3, end)) !== undefined;
}

function scanSource(source) {
  const state = { block: false };
  let depth = 0;
  // Splitting both newline styles keeps token coordinates aligned with Git on either platform.
  const lines = source.split(/\r?\n/u).map((line, index) => {
    const scanned = scanLine(line, index + 1, state);
    const named = depth === 0 && namedNumber(scanned.tokens);
    for (const token of scanned.tokens) depth += bracketDepth.get(token.text) ?? 0;
    return { ...scanned, named };
  });
  return { lines, tokens: lines.flatMap(({ tokens }) => tokens) };
}

function startsRegExp(tokens, index) {
  const token = tokens[index];
  if (token.kind === 'regex') return true;
  return token.text === 'RegExp' && tokens[index + 1]?.text === '(';
}

function delayArgumentIndex(tokens, index) {
  const name = tokens[index].text;
  if (name === 'timeout' && tokens[index - 1]?.text === '.' && tokens[index - 2]?.text === 'AbortSignal') return 0;
  return delayArguments.get(name);
}

function callArgument(tokens, start, remaining) {
  let depth = 0;
  let argumentStart = start;
  for (let index = start; index < tokens.length; index++) {
    const text = tokens[index].text;
    if (depth === 0 && (text === ',' || text === ')')) {
      if (remaining === 0) return tokens.slice(argumentStart, index);
      if (text === ')') return [];
      argumentStart = index + 1;
      remaining--;
    }
    depth += bracketDepth.get(text) ?? 0;
  }
  return [];
}

function timingLine(tokens, index, additions) {
  const delayIndex = delayArgumentIndex(tokens, index);
  if (delayIndex === undefined) return;
  const open = tokens[index + 1]?.text === '?.' ? index + 2 : index + 1;
  if (tokens[open]?.text !== '(') return;
  const delay = callArgument(tokens, open + 1, delayIndex);
  if (literalNumber(delay) === undefined) return;
  // Point to the delay when it changed, even if the call starts on an unchanged line.
  const literalLine = delay.at(-1).line;
  return additions.has(literalLine) ? literalLine : tokens[index].line;
}

function signIndex(tokens, index) {
  const sign = tokens[index - 1]?.text;
  if ((sign === '-' || sign === '+') && startsExpression(tokens[index - 2])) return index - 1;
  return index;
}

function arrayIndex(tokens, start, end) {
  if (tokens[start - 1]?.text !== '[' || tokens[end + 1]?.text !== ']') return false;
  const receiver = tokens[start - 2];
  return receiver?.text === '?.' || !startsExpression(receiver);
}

function magicNumber(tokens, index) {
  if (tokens[index].kind !== 'number') return false;
  const start = signIndex(tokens, index);
  if (arrayIndex(tokens, start, index)) return false;
  return !commonNumbers.has(literalNumber(tokens.slice(start, index + 1)));
}

function recordKind(kinds, line, kind) {
  // Keep one diagnostic per line and prefer the specific reason when a timer also has a magic number.
  const priorities = ['magic number', 'literal delay', 'regular expression'];
  if (priorities.indexOf(kind) > priorities.indexOf(kinds.get(line))) kinds.set(line, kind);
}

function findingKinds(source, additions) {
  const kinds = new Map();
  const { lines, tokens } = source;
  for (const [index, { line }] of tokens.entries()) {
    const timer = timingLine(tokens, index, additions);
    if (additions.has(timer)) recordKind(kinds, timer, 'literal delay');
    if (!additions.has(line)) continue;
    if (startsRegExp(tokens, index)) recordKind(kinds, line, 'regular expression');
    if (!lines[line - 1].named && magicNumber(tokens, index)) recordKind(kinds, line, 'magic number');
  }
  return kinds;
}

function hasWhyComment(lines, number) {
  const index = number - 1;
  return (
    lines[index].sameLineComment ||
    lines.slice(Math.max(0, index - commentLookback), index).some(({ commentLine }) => commentLine)
  );
}

function findingsForFile(file, source) {
  const scanned = scanSource(source);
  const kinds = findingKinds(scanned, file.lines);
  const findings = [];
  for (const line of file.lines) {
    const kind = kinds.get(line);
    if (kind && !hasWhyComment(scanned.lines, line)) {
      findings.push(`${file.path}:${line}: ${kind} needs a why-comment (say why, not what)`);
    }
  }
  return findings;
}

export function main(args, options) {
  const io = { execFileSync, process, log: console.log, error: console.error, ...options };
  if (args.length !== 1) {
    io.error('Usage: node scripts/why-comments.mjs <base-ref>');
    io.process.exitCode = 1;
    return;
  }
  // A large PR can exceed execFileSync's default buffer even with zero context lines.
  const git = (args) => io.execFileSync('git', args, { cwd: checkout, encoding: 'utf8', maxBuffer: 32 * 1024 ** 2 });
  const base = git(['merge-base', '--end-of-options', args[0], 'HEAD']).trim();
  const patch = git([
    'diff',
    '--no-ext-diff',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--unified=0',
    '--no-color',
    `${base}...HEAD`,
    '--',
    'src',
    'apps',
  ]);
  const findings = addedJavaScript(patch).flatMap((file) =>
    findingsForFile(file, git(['show', '--end-of-options', `HEAD:${file.path}`])),
  );
  for (const finding of findings) io.log(finding);
  io.log(`Why-comments: ${findings.length} finding(s).`);
  io.process.exitCode = findings.length > 0 ? 1 : 0;
}

runAsEntryPoint(import.meta.url, main);
