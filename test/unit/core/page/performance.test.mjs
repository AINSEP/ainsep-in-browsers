import assert from 'node:assert/strict';
import test from 'node:test';
import { observePerformance } from '../../../../src/core/page/performance.js';

test('the injected performance collector reports buffered metrics, forwards pagehide and releases observers', (t) => {
  const origin = 'https://fixture.test';
  const observers = [];
  const events = new EventTarget();
  const sent = [];
  const slot = Symbol.for('ainsep.performance');
  class Observer {
    static supportedEntryTypes = ['layout-shift', 'event', 'other'];
    constructor(deliver) {
      this.deliver = deliver;
      observers.push(this);
    }
    observe(options) {
      this.options = options;
    }
    takeRecords() {
      return this.records ?? [];
    }
    disconnect() {
      this.closed = true;
    }
  }
  const values = {
    PerformanceObserver: Observer,
    performance: {
      timeOrigin: 100,
      interactionCount: 1,
      getEntriesByType: (type) => (type === 'resource' ? [{ entryType: type, initiatorType: 'fetch' }] : []),
    },
    location: { origin },
    document: { visibilityState: 'visible', readyState: 'loading' },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    browser: {
      runtime: {
        sendMessage: async (event) => {
          sent.push(event);
        },
      },
    },
  };
  values.chrome = values.browser;
  for (const [key, value] of Object.entries(values)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  t.after(() => {
    delete globalThis[slot];
  });
  const traceId = 'trace';
  assert.ok(observePerformance({ origin: 'https://elsewhere.test' }).error);
  observePerformance({ origin, action: 'read' });
  assert.ok(observers.every(({ closed }) => closed));
  assert.equal(globalThis[slot], undefined);
  observers.length = 0;
  const open = observePerformance({ origin, action: 'start', traceId });
  assert.deepEqual(open.supported, ['layout-shift', 'event']);
  assert.equal(observers[1].options.durationThreshold, 16);
  observers[0].deliver({ getEntries: () => [{ entryType: 'layout-shift', value: 0.1 }] });
  const snapshot = observePerformance({ origin, action: 'read' });
  assert.equal(snapshot.entries[0].value, 0.1);
  assert.equal(snapshot.initialCoverage, 'buffered');
  observers[0].deliver({
    getEntries: () => Array.from({ length: 10_001 }, () => ({ entryType: 'layout-shift', value: 0.2 })),
  });
  const bounded = observePerformance({ origin, action: 'read' });
  assert.equal(bounded.droppedEntries, 2);
  assert.equal(
    bounded.entries.length,
    10_001,
    'the retained observers and the browser resource inventory are separate',
  );
  events.dispatchEvent(new Event('pagehide'));
  assert.equal(sent[0].data.final, true);
  assert.equal(sent[0].traceId, traceId);
  observePerformance({ origin, action: 'stop', traceId });
  assert.ok(observers.every(({ closed }) => closed));
  assert.equal(globalThis[slot], undefined);
  values.document.readyState = 'complete';
  values.chrome.runtime.sendMessage = async () => {
    throw new Error('The document already closed');
  };
  Object.defineProperty(globalThis, 'browser', { value: undefined, configurable: true });
  const late = observePerformance({ origin, action: 'start', traceId });
  assert.equal(late.initialCoverage, 'partial');
  events.dispatchEvent(new Event('pagehide'));
  observePerformance({ origin, action: 'stop', traceId });
});
