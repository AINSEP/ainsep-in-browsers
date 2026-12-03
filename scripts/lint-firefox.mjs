// Runs web-ext lint on the Firefox add-on exactly as the release packages it.
// Run `npm run build` first; this script lints dist/<release>-firefox.xpi.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const { version } = JSON.parse(await readFile(join(root, 'apps/chrome-extension/manifest.firefox.json'), 'utf8'));
const xpi = join(root, 'dist', `ainsep-on-browsers-${version}-firefox.xpi`);
const webExt = join(root, 'node_modules/.bin/web-ext');
const source = await mkdtemp(join(tmpdir(), 'ainsep-web-ext-lint-'));

function run(command, args) {
  const child = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

try {
  if (run('unzip', ['-q', xpi, '-d', source]) !== 0) throw new Error(`Build ${xpi} with npm run build first.`);
  // Errors fail the run. Warnings list Chrome-only APIs that shared code still references.
  process.exitCode = run(webExt, ['lint', '--source-dir', source, '--no-input', '--self-hosted']);
} finally {
  await rm(source, { recursive: true, force: true });
}
