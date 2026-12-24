import { operateOnDocument } from './page.js';
import { pageMetricsEntry } from './page-metrics.js';

// Kinds with their own injected function. Everything else is still handled by operateOnDocument.
const entries = new Map([['page-metrics', pageMetricsEntry]]);

/** Returns the function to inject for an operation on one document. */
export function pageEntry(kind) {
  return entries.get(kind) ?? operateOnDocument;
}
