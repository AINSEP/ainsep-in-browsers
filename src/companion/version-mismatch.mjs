import { rmSync, writeFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { bridgeVersion } from '../protocol/tools.js';

export const noteSuffix = '.mismatch';
// The extension retries at most every two minutes, so an older note is from a browser that has since closed.
const noteLifetimeMs = 5 * 60_000;

// An extension on another version never connects, so the host leaves this for MCP servers before it exits.
export function versionNote(socket) {
  const path = socket + noteSuffix;
  return {
    write(extension) {
      try {
        // Owner-only, like the socket beside it.
        writeFileSync(path, JSON.stringify({ extension, companion: bridgeVersion }), { mode: 0o600 });
      } catch {
        // The note only improves an agent's error message. The sidebar still shows the mismatch.
      }
    },
    clear() {
      try {
        rmSync(path, { force: true });
      } catch {
        // A note that cannot be removed expires.
      }
    },
  };
}

export async function readVersionNote(socket) {
  try {
    const path = socket + noteSuffix;
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== process.getuid() || Date.now() - info.mtimeMs > noteLifetimeMs) return;
    const { extension, companion } = JSON.parse(await readFile(path, 'utf8'));
    if (Number.isInteger(extension) && Number.isInteger(companion)) return { extension, companion };
  } catch {
    return;
  }
}

// The browser and its companion agree, but this MCP server does not.
function serverMismatch(version) {
  const fix =
    version > bridgeVersion
      ? 'Restart or reconnect the MCP client so it starts the current companion entry from companion.json.'
      : 'Update and reload the AINSEP extension in that browser. If its sidebar then reports a companion version mismatch, reinstall the companion from Settings.';
  return `is connected with bridge version ${version}, and this MCP server uses version ${bridgeVersion}. ${fix}`;
}

function extensionMismatch({ extension, companion }) {
  const fix =
    extension < companion
      ? 'Update and reload the extension in that browser.'
      : 'Reinstall the companion from the sidebar Settings, then restart or reconnect the MCP client.';
  return `has an AINSEP extension with bridge version ${extension} and an installed companion with version ${companion}, so they cannot connect. ${fix}`;
}

function problem({ version, note }) {
  if (version !== undefined) return version === bridgeVersion ? undefined : serverMismatch(version);
  return note && extensionMismatch(note);
}

/** What an agent is told about one browser that a version difference hides, if it is one. */
export function describeMismatch({ browser, profile }, seen) {
  const found = problem(seen);
  if (!found) return [];
  const name = profile ? `${browser} (profile “${profile}”)` : browser;
  return [{ browser, profile, message: `${name} ${found}` }];
}
