import assert from 'node:assert/strict';
import test from 'node:test';
import { operateOnDocument } from '../../../../src/core/page/page.js';
import { pageEntry } from '../../../../src/core/page/operations.js';
import { pageMetricsEntry } from '../../../../src/core/page/page-metrics.js';

test('a registered kind routes to its own injected entry', () => {
  assert.equal(pageEntry('page-metrics'), pageMetricsEntry);
});

test('every page kind resolves to an injected function', () => {
  for (const kind of ['page-metrics', 'snapshot', 'form-field', 'not-a-page-kind', undefined]) {
    assert.equal(typeof pageEntry(kind), 'function', `${kind} has an entry`);
  }
});

test('an unregistered kind falls back to the document entry', () => {
  for (const kind of ['snapshot', 'mask', 'not-a-page-kind', undefined]) {
    assert.equal(pageEntry(kind), operateOnDocument);
  }
});
