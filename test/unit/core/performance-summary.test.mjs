import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutShiftScore, summarizeTimeline, summarizeVitals } from '../../../src/core/performance-summary.js';

test('layout shifts use the first accepted shift and strict one- and five-second window boundaries', () => {
  const input = [100, 500, 1400, 2250, 3100, 4000, 4800, 5100, 6100].map((startTime) => ({ startTime, value: 1 }));
  input.splice(2, 0, { startTime: 600, value: 50, hadRecentInput: true });
  assert.equal(layoutShiftScore(input), 7);
  assert.equal(layoutShiftScore([]), 0);
});

test('Core Web Vitals group interaction durations and explain omitted metrics', () => {
  const types = ['layout-shift', 'event', 'largest-contentful-paint'];
  const input = {
    final: false,
    initialCoverage: 'buffered',
    supported: types,
    interactionCount: 51,
    entries: [
      { entryType: 'event', startTime: 100, duration: 170, interactionId: 1 },
      { entryType: 'event', startTime: 101, duration: 80, interactionId: 1 },
      { entryType: 'event', startTime: 104, duration: 110, interactionId: 2 },
      { entryType: 'event', startTime: 105, duration: 600, interactionId: 0 },
      { entryType: 'first-input', startTime: 100 },
      { entryType: 'largest-contentful-paint', startTime: 50 },
      { entryType: 'largest-contentful-paint', startTime: 200 },
      { entryType: 'longtask', duration: 90 },
      { entryType: 'resource', duration: 30 },
    ],
  };
  const vitals = summarizeVitals(input);
  assert.deepEqual({ lcpMs: vitals.lcpMs, cls: vitals.cls, inpMs: vitals.inpMs }, { lcpMs: 50, cls: 0, inpMs: 110 });
  const unavailable = summarizeVitals({ entries: [], supported: ['event'] });
  assert.equal(unavailable.lcpMs, null);
  assert.equal(unavailable.inpMs, null);
  assert.match(unavailable.reasons.inpMs, /No timed interaction/);
  assert.match(unavailable.reasons.cls, /does not expose/);
  const summary = summarizeTimeline([input, { ...input, entries: [] }]);
  assert.equal(summary.documents, 2);
  assert.equal(summary.totalBlockingTimeMs, 40);
  assert.equal(summary.longestTaskMs, 90);
  assert.equal(summary.requests, 1);
});

test('performance summaries count lost observations across documents and explain a missing supported LCP', () => {
  const empty = { entries: [], supported: ['largest-contentful-paint'], droppedEntries: 2 };
  const partial = { ...empty, droppedEntries: 3, initialCoverage: 'partial' };
  assert.match(summarizeVitals(partial).reasons.lcpMs, /No paint candidate/);
  const summary = summarizeTimeline([empty, partial]);
  assert.equal(summary.droppedEntries, 5);
  assert.equal(summary.coverage, 'partial');
});
