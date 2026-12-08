import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../e2e/scenarios/coverage-gate.mjs', import.meta.url));
const exceptions = 'test/e2e/scenarios/coverage-exceptions.json';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'ainsep-gate-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (file, value) => {
    mkdirSync(join(cwd, dirname(file)), { recursive: true });
    writeFileSync(join(cwd, file), JSON.stringify(value));
  };
  const setExceptions = (names) => write(exceptions, names);
  const inventory = (browser, tools) => write(`${browser}/inventory.json`, { browser, tools });
  const report = (browser, rows) =>
    write(
      `${browser}/report.json`,
      rows.map((row) => ({ browser, id: 'fixture', ...row })),
    );
  const gate = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  setExceptions([]);
  inventory('chrome', ['shared_tool', 'chrome_tool']);
  inventory('firefox', ['shared_tool']);
  report('chrome', [{ status: 'pass', evidence: ['shared_tool', 'chrome_tool'] }]);
  report('firefox', [{ status: 'pass', evidence: ['shared_tool'] }]);
  return { gate, git, inventory, report, setExceptions };
}

test('the coverage gate joins browser-specific inventories and rejects a new uncovered tool', (t) => {
  const { gate, inventory } = fixture(t);
  assert.equal(gate('chrome', 'firefox').status, 0);
  inventory('firefox', ['shared_tool', 'new_tool']);
  const failed = gate('chrome', 'firefox');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /firefox uncovered .*new_tool/);
});

test('a skip or failure cannot cover an advertised tool', (t) => {
  const { gate, report } = fixture(t);
  report('chrome', [
    { status: 'pass', evidence: ['shared_tool'] },
    { status: 'skip', evidence: ['chrome_tool'] },
    { status: 'fail', evidence: ['chrome_tool'] },
  ]);
  const failed = gate('chrome', 'firefox');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /chrome uncovered .*chrome_tool/);
});

test('exceptions must still cover a gap in at least one browser and must appear in the union', (t) => {
  const { gate, report, setExceptions } = fixture(t);
  report('chrome', [{ status: 'pass', evidence: ['shared_tool'] }]);
  setExceptions(['chrome_tool']);
  assert.equal(gate('chrome', 'firefox').status, 0);
  setExceptions(['shared_tool', 'missing_tool']);
  const failed = gate('chrome', 'firefox');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Already-covered exception: shared_tool/);
  assert.match(failed.stderr, /Stale exception: missing_tool/);
});

test('the PR exception step only allows exact names from the base revision', (t) => {
  const { gate, git, setExceptions } = fixture(t);
  git('init', '--quiet');
  setExceptions(['old_tool']);
  git('add', exceptions);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'base exceptions');
  setExceptions([]);
  assert.equal(gate('--base', 'HEAD').status, 0);
  setExceptions(['new_tool']);
  const failed = gate('--base', 'HEAD');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /only shrink.*new_tool/);
});
