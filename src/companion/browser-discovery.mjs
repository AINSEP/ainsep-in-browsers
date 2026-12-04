import { lstat, readdir } from 'node:fs/promises';
import net from 'node:net';
import { validateProfileAlias } from '../protocol/profile.js';
import { bridgeVersion } from '../protocol/tools.js';
import { socketPath } from './registration/socket-path.mjs';
import { browserTargetNames, socketName } from './registration/targets.mjs';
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

function probe(socket) {
  return new Promise((resolve) => {
    const connection = net.createConnection(socket);
    // A stuck local socket should not stall discovery for the entire session.
    connection.setTimeout(1000, () => connection.destroy());
    connection.once('close', () => resolve(false));
    readMessages(connection, {
      onError: () => connection.destroy(),
      onMessage(message) {
        resolve(message?.type === 'presence' && message.version === bridgeVersion && message.ready === true);
        connection.destroy();
      },
    });
    connection.once('connect', () => connection.write(encodeMessage({ type: 'probe' })));
  });
}

async function connected(directory, entry) {
  try {
    const socket = socketPath(entry.profile, directory, entry.browser);
    const info = await lstat(socket);
    // Socket discovery uses the same owner-only boundary as the native companion.
    if (!info.isSocket() || info.uid !== process.getuid() || info.mode & 0o077) return false;
    return await probe(socket);
  } catch {
    return false;
  }
}

export async function connectedBrowsers(directory) {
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
  const entries = files
    .sort()
    .flatMap((file) => browserTargetNames.map((browser) => matchTarget(file, browser)).filter(Boolean));
  const results = await Promise.all(entries.map((entry) => connected(directory, entry)));
  return entries.filter((_entry, index) => results[index]);
}
