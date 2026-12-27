import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { pageExpression } from '../../e2e/scenarios/page-check.mjs';

test('a page check runs as one expression', () => {
  for (const [source, expected] of [
    ['1 + 1', 2],
    ['void (globalThis.clicked = [])', undefined],
    ['(() => { const total = 2; return total + 1; })()', 3],
    ['{ ready: true }.ready', true],
    ['4 // the last line is a comment', 4],
  ])
    assert.equal(runInNewContext(pageExpression(source)), expected, source);
});

test('a page check with statements is rejected before it reaches a browser', () => {
  for (const source of ['window.clicked = []; undefined', 'document.title;', 'const a = 1', 'await ready', ''])
    assert.throws(() => pageExpression(source), /A page check must be one expression\./, source);
});
