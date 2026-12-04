// Runs web-ext lint on the Firefox add-on exactly as the release packages it.
// Run `npm run build` first; this script lints dist/release/<release>-firefox.xpi.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAsEntryPoint } from './cli-entry.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function run(command, args, io) {
  const child = io.spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...io.process.env, NO_UPDATE_NOTIFIER: '1' },
  });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

export async function main([staged], options) {
  const io = { spawnSync, mkdtemp, readFile, rm, tmpdir, process, ...options };
  const { version } = JSON.parse(await io.readFile(join(root, 'package.json'), 'utf8'));
  const xpi = join(root, 'dist/release', `ainsep-in-browsers-${version}-firefox.xpi`);
  const webExt = join(root, 'node_modules/.bin/web-ext');
  const source = staged ? resolve(staged) : await io.mkdtemp(join(io.tmpdir(), 'ainsep-web-ext-lint-'));
  try {
    if (!staged && run('unzip', ['-q', xpi, '-d', source], io) !== 0) {
      throw new Error(`Build ${xpi} with npm run build first.`);
    }
    // Errors fail the run. Warnings list Chrome-only APIs that shared code still references.
    io.process.exitCode = run(webExt, ['lint', '--source-dir', source, '--no-input', '--self-hosted'], io);
  } finally {
    if (!staged) await io.rm(source, { recursive: true, force: true });
  }
}

await runAsEntryPoint(import.meta.url, main);
