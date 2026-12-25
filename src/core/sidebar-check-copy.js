import { createSidebarTranslator } from './sidebar-language.js';

const pageCheckCharacterLimit = 80_000; // The page check scans at most this many characters.

// The background exposes English outcomes to agents without loading the current sidebar language.
const { text: english } = createSidebarTranslator('en', {
  phraseFound: 'Phrase found.',
  phraseNotFound: 'Phrase not found in the first {limit} page characters.',
  checkStopped: 'Check stopped. {message}',
  workflowCompletedSteps: { one: 'Completed {count} step.', other: 'Completed {count} steps.' },
  workflowStoppedSteps: {
    one: 'Stopped after {count} step. {message}',
    other: 'Stopped after {count} steps. {message}',
  },
});

export function checkMessage(matched) {
  return matched ? { key: 'phraseFound' } : { key: 'phraseNotFound', values: { limit: pageCheckCharacterLimit } };
}

export function englishWorkflowOutcome(outcome) {
  if (!outcome?.copy) return outcome;
  const { copy, ...result } = outcome;
  return { ...result, status: english(copy.key, copy.values) };
}
