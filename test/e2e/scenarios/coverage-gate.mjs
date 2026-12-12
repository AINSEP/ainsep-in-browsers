import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const exceptionsFile = 'test/e2e/scenarios/coverage-exceptions.json';

function names(values, label) {
  // Use MCP name characters only, so an exception cannot be a wildcard or browser/tool pair.
  assert.ok(
    Array.isArray(values) && values.every((name) => typeof name === 'string' && /^[A-Za-z0-9_.-]+$/u.test(name)),
    `Invalid tool names in ${label}.`,
  );
  const set = new Set(values);
  assert.equal(set.size, values.length, `Duplicate tool names in ${label}.`);
  return set;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function baseExceptions(base) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  if (!git('ls-tree', base, '--', exceptionsFile).trim()) return new Set();
  return names(JSON.parse(git('show', `${base}:${exceptionsFile}`)), 'base exceptions');
}

function readBrowser(directory, browser) {
  const inventory = readJson(join(directory, 'inventory.json'));
  assert.equal(inventory.browser, browser, `Wrong inventory browser for ${browser}.`);
  const advertised = names(inventory.tools, `${browser} inventory`);
  assert.ok(advertised.size, `Empty ${browser} inventory.`);
  const report = readJson(join(directory, 'report.json'));
  assert.ok(Array.isArray(report) && report.length, `Empty or invalid ${browser} scenario report.`);
  const covered = new Set();
  for (const row of report) {
    assert.equal(row.browser, browser, `Wrong browser for ${row.id}.`);
    assert.ok(['pass', 'fail', 'skip'].includes(row.status), `Invalid status for ${row.id}.`);
    if (row.status !== 'pass') continue;
    for (const name of names(row.evidence, `${row.id} evidence`)) {
      assert.ok(advertised.has(name), `${row.id} recorded ${name}, which ${browser} does not advertise.`);
      covered.add(name);
    }
  }
  return { advertised, covered, failed: report.some(({ status }) => status === 'fail') };
}

function joinCoverage(chrome, firefox, exceptions) {
  const browsers = { chrome, firefox };
  const advertised = chrome.advertised.union(firefox.advertised);
  const gaps = Object.fromEntries(
    Object.entries(browsers).map(([browser, { advertised, covered }]) => [browser, advertised.difference(covered)]),
  );
  const errors = [];
  for (const name of exceptions) {
    if (!advertised.has(name)) errors.push(`Stale exception: ${name} is not advertised by either browser.`);
    else if (!gaps.chrome.has(name) && !gaps.firefox.has(name)) errors.push(`Already-covered exception: ${name}.`);
  }
  for (const [browser, missing] of Object.entries(gaps)) {
    const uncovered = [...missing.difference(exceptions)].sort();
    if (uncovered.length) errors.push(`${browser} uncovered (${uncovered.length}): ${uncovered.join(', ')}`);
    if (browsers[browser].failed) errors.push(`${browser} has failed scenarios.`);
    console.log(`${browser}: ${browsers[browser].covered.size}/${browsers[browser].advertised.size} tools covered.`);
  }
  assert.equal(errors.length, 0, errors.join('\n'));
}

try {
  const [first, second] = process.argv.slice(2);
  assert.ok(first && second, 'Usage: coverage-gate.mjs <chrome-report-dir> <firefox-report-dir> | --base <base-sha>');
  const exceptions = names(readJson(exceptionsFile), 'exceptions');
  if (first === '--base') {
    const added = exceptions.difference(baseExceptions(second));
    assert.equal(added.size, 0, `Tool coverage exceptions may only shrink. Added: ${[...added].join(', ')}`);
  } else {
    joinCoverage(readBrowser(first, 'chrome'), readBrowser(second, 'firefox'), exceptions);
    for (const [browser, result] of Object.entries({
      chrome: process.env.CHROME_RESULT,
      firefox: process.env.FIREFOX_RESULT,
    })) {
      assert.ok(result === undefined || result === 'success', `${browser} scenario job did not succeed (${result}).`);
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
