import { randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

// Hosts use this schema independently of the browser bridge protocol.
const schema = 1;

/** @param {{ home?: string, platform?: NodeJS.Platform, localAppData?: string }} [options] */
export function companionDiscoveryPath({ home = homedir(), platform = process.platform, localAppData } = {}) {
  if (platform === 'win32') {
    return path.win32.join(localAppData || path.win32.join(home, 'AppData', 'Local'), 'ainsep', 'companion.json');
  }
  return path.join(home, '.local', 'share', 'ainsep', 'companion.json');
}

export async function readCompanionDiscovery(file, { fs = nodeFs } = {}) {
  const contents = await readIfPresent(file, fs);
  if (contents === undefined) return undefined;
  const discovery = JSON.parse(contents);
  // Do not overwrite a record written by a future installer with a different schema.
  if (discovery?.schema !== schema || !Array.isArray(discovery.browsers)) {
    throw new Error(`Unsupported AINSEP companion discovery file: ${file}.`);
  }
  return discovery;
}

export async function readIfPresent(file, fs) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

export async function writeFileSafely(file, content, { fs, mode }) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Stage next to the destination so rename is atomic and readers never see partial JSON.
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, 'wx', mode);
  try {
    try {
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

function sameEndpoint(entry, plan) {
  return entry.name === plan.browser && entry.alias === plan.alias;
}

export async function publishDiscovery(plan, metadata, fs) {
  const previous = await readCompanionDiscovery(plan.discovery, { fs });
  const browsers = previous?.browsers.filter((entry) => !sameEndpoint(entry, plan)) ?? [];
  browsers.push({ name: plan.browser, alias: plan.alias, manifest: plan.manifest });
  await writeDiscovery(plan.discovery, { schema, ...metadata, browsers }, fs);
}

export async function removeDiscoveryEntry(plan, fs) {
  const previous = await readCompanionDiscovery(plan.discovery, { fs });
  if (!previous) return;
  const browsers = previous.browsers.filter((entry) => !sameEndpoint(entry, plan) || entry.manifest !== plan.manifest);
  if (browsers.length === previous.browsers.length) return;
  if (browsers.length === 0) await fs.rm(plan.discovery, { force: true });
  else await writeDiscovery(plan.discovery, { ...previous, browsers }, fs);
}

function writeDiscovery(file, discovery, fs) {
  // Like native manifests, the record describes one user's private installation.
  return writeFileSafely(file, JSON.stringify(discovery, null, 2) + '\n', { fs, mode: 0o600 });
}
