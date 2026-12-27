import { execFile } from 'node:child_process';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { companionDeadlinePreload } from './companion-clock.mjs';
import { fakeKeychainPreload } from './fake-keychain.mjs';

const runFile = promisify(execFile);

export async function unpackPortable(archive, directory, options) {
  // Extraction happens once before any sessions start.
  await runFile('unzip', ['-q', archive, '-d', directory], { ...options, timeout: 30_000 });
  const companion = join(directory, 'src', 'companion');
  const [install, wire, { platformTools }] = await Promise.all([
    import(pathToFileURL(join(companion, 'install.mjs'))),
    import(pathToFileURL(join(companion, 'wire.mjs'))),
    import(pathToFileURL(join(directory, 'src', 'protocol', 'capabilities.js'))),
  ]);
  return { directory, entry: join(companion, 'ainsep.mjs'), install, wire, platformTools };
}

export async function copyExtension(packageFiles, browser, extension) {
  await cp(join(packageFiles.directory, 'apps', `${browser}-extension`), extension, { recursive: true });
  const file = join(extension, 'manifest.json');
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function configureNativeLauncher(
  launcher,
  entry,
  { socketDir, nativeLog, nativePidFile, shortCompanionDeadline, fakeKeychain, scratch },
) {
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const setup = ['#!/bin/sh', `export AINSEP_SOCKET_DIR=${quote(socketDir)}`, `exec 2>>${quote(nativeLog)}`];
  if (nativePidFile) setup.push(`printf '%s\\n' "$$" > ${quote(nativePidFile)}`);
  if (shortCompanionDeadline) addPreload(setup, companionDeadlinePreload(entry));
  if (fakeKeychain) addPreload(setup, fakeKeychainPreload(entry, scratch));
  // Instrument the launcher actually installed, whose entry is no longer inside the extracted archive.
  const script = await readFile(launcher, 'utf8');
  if (!script.startsWith('#!/bin/sh\n')) throw new Error('Unexpected native launcher header.');
  await writeFile(
    launcher,
    script.replace('#!/bin/sh\n', () => setup.join('\n') + '\n'),
  );
}

function addPreload(setup, preload) {
  setup.push(`export NODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }--import=${preload}"`);
}
