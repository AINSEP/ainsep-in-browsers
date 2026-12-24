import { compileFunction } from 'node:vm';

/**
 * Prepares a page check that both browser drivers run the same way.
 *
 * Chrome ran a check as a script, and Firefox ran it inside a function so that it could return JSON. Statements
 * therefore worked in Chrome and failed in Firefox with a bare syntax error. Both drivers now send what this returns.
 *
 * @param {string} source One JavaScript expression.
 * @returns {string} The expression in parentheses.
 */
export function pageExpression(source) {
  // The line break ends a trailing line comment before the closing parenthesis.
  const expression = `(${source}\n)`;
  try {
    // This compiles the check without running it.
    compileFunction(`return ${expression};`);
  } catch (cause) {
    const start = source.trim().slice(0, 120); // Enough to find the check in its scenario.
    throw new Error(
      `A page check must be one expression. Wrap statements in (() => { ... })() and remove a final semicolon. ${cause.message} in: ${start}`,
      { cause },
    );
  }
  return expression;
}
