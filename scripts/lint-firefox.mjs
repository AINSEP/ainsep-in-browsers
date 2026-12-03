// Runs web-ext lint on the Firefox add-on exactly as the release packages it.
// Run `npm run build` first; this script lints dist/release/<release>-firefox.xpi.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const xpi = join(root, 'dist/release', `ainsep-in-browsers-${version}-firefox.xpi`);
const webExt = join(root, 'node_modules/.bin/web-ext');
const staged = process.argv[2];
const source = staged ? resolve(staged) : await mkdtemp(join(tmpdir(), 'ainsep-web-ext-lint-'));

function run(command, args) {
  const child = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, NO_UPDATE_NOTIFIER: '1' },
  });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

try {
  if (!staged && run('unzip', ['-q', xpi, '-d', source]) !== 0)
    throw new Error(`Build ${xpi} with npm run build first.`);
  // Errors fail the run. Warnings list Chrome-only APIs that shared code still references.
  process.exitCode = run(webExt, ['lint', '--source-dir', source, '--no-input', '--self-hosted']);
} finally {
  if (!staged) await rm(source, { recursive: true, force: true });
}
