import { createSidebarTranslator } from './sidebar-language.js';

// The background exposes English outcomes to agents without loading the current sidebar language.
const { text: english } = createSidebarTranslator('en', {
  phraseFound: 'Phrase found.',
  phraseNotFound: 'Phrase not found.',
  checkStopped: 'Check stopped. {message}',
  workflowCompletedSteps: { one: 'Completed {count} step.', other: 'Completed {count} steps.' },
  workflowStoppedSteps: {
    one: 'Stopped after {count} step. {message}',
    other: 'Stopped after {count} steps. {message}',
  },
});

export function checkMessage(matched) {
  return { key: matched ? 'phraseFound' : 'phraseNotFound' };
}

export function englishWorkflowOutcome(outcome) {
  if (!outcome?.copy) return outcome;
  const { copy, ...result } = outcome;
  return { ...result, status: english(copy.key, copy.values) };
}
