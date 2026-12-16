import { operateOnDocument } from './page.js';
import { pageMetricsEntry } from './page-metrics.js';

// Each kind that has its own serialized entry is registered here once.
const entries = new Map([['page-metrics', pageMetricsEntry]]);

export function pageEntry(kind) {
  return entries.get(kind) ?? operateOnDocument;
}
