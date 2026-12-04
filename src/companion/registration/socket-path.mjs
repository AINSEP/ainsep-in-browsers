import path from 'node:path';
import { validateProfileAlias } from '../../protocol/profile.js';
import { socketName } from './targets.mjs';

// Unix socket paths must fit inside sockaddr_un, including on macOS.
const maxSocketPathBytes = 103;

// `browser` is an install target (see targets.mjs), so each browser build and alias gets its own socket.
export function socketPath(profile, directory = `/tmp/ainsep-${process.getuid?.()}`, browser = 'chrome') {
  const alias = validateProfileAlias(profile);
  const name = socketName(browser, alias);
  if (!path.isAbsolute(directory) || process.getuid === undefined)
    throw new Error('Ainsep requires a local Unix socket directory.');
  const socket = path.join(directory, name);
  if (Buffer.byteLength(socket) > maxSocketPathBytes)
    throw new Error('The Ainsep socket path is too long. Set AINSEP_SOCKET_DIR to a shorter absolute path.');
  return socket;
}
