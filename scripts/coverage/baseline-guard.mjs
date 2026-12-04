import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { runAsEntryPoint } from '../cli-entry.mjs';

function loweredFloors(name, base, current) {
  return Object.entries(base).flatMap(([metric, before]) => {
    const after = current?.[metric];
    if (typeof after !== 'number') return [`${name}: ${metric} floor of ${before}% was removed.`];
    if (after < before) return [`${name}: ${metric} floor fell from ${before}% to ${after}%.`];
    return [];
  });
}

export function baselineGuardFailures(base, current) {
  const failures = [];
  if (Object.hasOwn(current, 'per-file')) {
    failures.push('per-file floors are no longer allowed; every file must reach 100%');
  }

  // A base branch from before the 100% requirement may still have a per-file map.
  for (const [name, floors] of Object.entries(base)) {
    if (name === 'per-file' || name === 'ignore-directives') continue;
    failures.push(...loweredFloors(name, floors, current[name]));
  }

  const before = base['ignore-directives'] ?? 0;
  const after = current['ignore-directives'] ?? 0;
  if (after > before) failures.push(`ignore-directives: count increased from ${before} to ${after}.`);
  return failures;
}

export function main([ref = 'origin/main'], options) {
  const io = { execFileSync, readFileSync, process, error: console.error, ...options };
  const source = io.execFileSync('git', ['show', '--end-of-options', `${ref}:scripts/coverage/baseline.json`], {
    cwd: new URL('../../', import.meta.url),
    encoding: 'utf8',
  });
  const current = JSON.parse(io.readFileSync(new URL('./baseline.json', import.meta.url), 'utf8'));
  const failures = baselineGuardFailures(JSON.parse(source), current);
  if (failures.length === 0) return;

  io.error(`Coverage baseline regressed relative to ${ref}.\n${failures.join('\n')}`);
  io.process.exitCode = 1;
}

runAsEntryPoint(import.meta.url, main);
