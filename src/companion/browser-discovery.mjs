import { lstat, readdir } from 'node:fs/promises';
import net from 'node:net';
import { validateProfileAlias } from '../protocol/profile.js';
import { bridgeVersion } from '../protocol/tools.js';
import { socketPath } from './registration/socket-path.mjs';
import { browserTargetNames, socketName } from './registration/targets.mjs';
import { describeMismatch, noteSuffix, readVersionNote } from './version-mismatch.mjs';
import { encodeMessage, readMessages } from './wire.mjs';

function matchTarget(filename, browser) {
  const prefix = socketName(browser, '').slice(0, -'.sock'.length);
  if (filename === `${prefix}.sock`) return { browser, profile: '' };
  if (!filename.startsWith(`${prefix}-`) || !filename.endsWith('.sock')) return;
  const profile = filename.slice(prefix.length + 1, -'.sock'.length);
  if (!profile) return;
  try {
    return { browser, profile: validateProfileAlias(profile) };
  } catch {
    return undefined;
  }
}

// Resolves the bridge version of a ready companion, whether or not this server shares it.
function probe(socket) {
  return new Promise((resolve) => {
    const connection = net.createConnection(socket);
    // A stuck local socket should not stall discovery for the entire session.
    connection.setTimeout(1000, () => connection.destroy());
    connection.once('close', () => resolve(undefined));
    readMessages(connection, {
      onError: () => connection.destroy(),
      onMessage(message) {
        const ready = message?.type === 'presence' && message.ready === true && Number.isInteger(message.version);
        resolve(ready ? message.version : undefined);
        connection.destroy();
      },
    });
    connection.once('connect', () => connection.write(encodeMessage({ type: 'probe' })));
  });
}

async function presentVersion(socket) {
  try {
    const info = await lstat(socket);
    // Socket discovery uses the same owner-only boundary as the native companion.
    if (!info.isSocket() || info.uid !== process.getuid() || info.mode & 0o077) return;
    return await probe(socket);
  } catch {
    return;
  }
}

async function inspect(directory, { browser, profile }) {
  let socket;
  try {
    socket = socketPath(profile, directory, browser);
  } catch {
    return {};
  }
  const version = await presentVersion(socket);
  return version === undefined ? { note: await readVersionNote(socket) } : { version };
}

async function targets(directory) {
  let files;
  try {
    const info = await lstat(directory);
    // Avoid following symlinks into directories outside the companion's private namespace.
    if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
      throw new Error('Ainsep socket directory must be owned by you and private.');
    files = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  // A version note stands in for the socket of a host that has exited.
  const sockets = files.map((file) => (file.endsWith(noteSuffix) ? file.slice(0, -noteSuffix.length) : file));
  return [...new Set(sockets)]
    .sort()
    .flatMap((file) => browserTargetNames.map((browser) => matchTarget(file, browser)).filter(Boolean));
}

export async function discoverBrowsers(directory) {
  const entries = await targets(directory);
  const seen = await Promise.all(entries.map((entry) => inspect(directory, entry)));
  return {
    browsers: entries.filter((_entry, index) => seen[index].version === bridgeVersion),
    mismatched: entries.flatMap((entry, index) => describeMismatch(entry, seen[index])),
  };
}

/** Text to add to an error about a browser that could not be reached, naming that browser's mismatch if it has one. */
export function mismatchText(mismatched, { browser, profile }) {
  const own = mismatched.filter((item) => item.browser === browser && item.profile === profile);
  return (own.length ? own : mismatched).map((item) => ` ${item.message}`).join('');
}

export async function mismatchAdvice(directory, target) {
  // Most errors come from a browser on this server's version, so look at its socket alone first.
  if ((await inspect(directory, target)).version === bridgeVersion) return '';
  // The advice is optional, so a directory that cannot be read leaves the original error as it is.
  const { mismatched } = await discoverBrowsers(directory).catch(() => ({ mismatched: [] }));
  return mismatchText(mismatched, target);
}
