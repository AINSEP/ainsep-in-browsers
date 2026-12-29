import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

// This is the standalone, Node-only bootstrap. It must not import any release code.
const releaseRoot = 'https://github.com/AINSEP/ainsep-in-browsers/releases';
const archiveName = 'ainsep-shared-installer.tar.gz';
const installerEntry = 'src/companion/ainsep.mjs';
const run = promisify(execFile);

// The release builder emits ustar archives with regular files and no extended headers.
const tarBlock = 512;
const tarPathBytes = 100;
const tarSizeStart = 124;
const tarSizeEnd = 136;
const tarTypeOffset = 156;
const tarMagicStart = 257;
const tarMagicEnd = 262;

function releaseArchive(version) {
  if (version === undefined) return `${releaseRoot}/latest/download/${archiveName}`;
  // Release tags have the same numeric components as the browser manifests.
  if (!/^\d+(?:\.\d+){1,3}$/.test(version)) throw new Error('Pass a numeric AINSEP release version.');
  return `${releaseRoot}/download/v${version}/${archiveName}`;
}

function readOptions(args) {
  const delimiter = args.indexOf('--');
  const options = /** @type {const} */ ({
    archive: { type: 'string' },
    version: { type: 'string' },
    sha256: { type: 'string' },
  });
  const { values } = parseArgs({ options, args: delimiter < 0 ? args : args.slice(0, delimiter) });
  if (values.archive === '') throw new Error('Pass a local archive path or HTTPS URL.');
  if (values.archive && values.version !== undefined) throw new Error('Choose either --archive or --version.');
  return {
    archive: values.archive ?? releaseArchive(values.version),
    digest: values.sha256,
    forwarded: delimiter < 0 ? [] : args.slice(delimiter + 1),
  };
}

function archiveUrl(reference) {
  // Requiring :// distinguishes URLs from drive-letter paths on Windows.
  return /^[a-z][a-z\d+.-]*:\/\//i.test(reference) ? new URL(reference) : undefined;
}

function checksumReference(reference) {
  const url = archiveUrl(reference);
  if (!url) return `${reference}.sha256`;
  url.pathname += '.sha256';
  return url.href;
}

async function download(url, fetcher) {
  // GitHub redirects release assets to its CDN. Keep the whole chain on HTTPS.
  const maxRedirects = 5;
  const downloadTimeoutMs = 60_000;
  const signal = AbortSignal.timeout(downloadTimeoutMs);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (url.protocol !== 'https:') throw new Error('AINSEP release downloads require HTTPS.');
    const response = await fetcher(url, { redirect: 'manual', signal });
    if (response.ok) return Buffer.from(await response.arrayBuffer());
    const location = response.headers.get('location');
    // Only HTTP 3xx responses redirect a release download.
    if (response.status < 300 || response.status >= 400 || !location) {
      // Release the response connection while preserving the original HTTP error.
      await response.body?.cancel().catch(() => {});
      throw new Error(`Could not download ${url.pathname} (HTTP ${response.status}).`);
    }
    await response.body?.cancel();
    url = new URL(location, url);
  }
  throw new Error('Too many AINSEP release redirects.');
}

async function readAsset(reference, { fs, fetcher }) {
  const url = archiveUrl(reference);
  if (!url) return fs.readFile(reference);
  if (url.protocol === 'file:') return fs.readFile(fileURLToPath(url));
  return download(url, fetcher);
}

async function verifiedArchive({ archive, digest }, ports) {
  // sha256sum separates the digest from the file name with whitespace.
  const checksum =
    digest ?? (await readAsset(checksumReference(archive), ports)).toString('utf8').trim().split(/\s+/)[0];
  // A SHA-256 manifest starts with exactly one 256-bit hexadecimal digest.
  if (!/^[a-f\d]{64}$/i.test(checksum)) throw new Error('Invalid SHA-256 checksum for the AINSEP archive.');
  const bytes = await readAsset(archive, ports);
  if (createHash('sha256').update(bytes).digest('hex') !== checksum.toLowerCase()) {
    throw new Error('AINSEP archive SHA-256 mismatch. Nothing was installed.');
  }
  return bytes;
}

function tarString(header, start, end) {
  return header.toString('utf8', start, end).split('\0')[0];
}

function member(header) {
  if (tarString(header, tarMagicStart, tarMagicEnd) !== 'ustar' || header[tarTypeOffset] !== '0'.charCodeAt(0)) {
    throw new Error('Expected a regular ustar file in the AINSEP archive.');
  }
  const size = tarString(header, tarSizeStart, tarSizeEnd).trim();
  // ustar stores byte lengths as ASCII octal, not decimal.
  if (!/^[0-7]+$/.test(size)) throw new Error('Invalid AINSEP archive file size.');
  return { name: tarString(header, 0, tarPathBytes), size: Number.parseInt(size, 8) }; // Tar header offsets use octal.
}

function runtimeMember(name) {
  if (['extensions/chrome.zip', 'extensions/firefox.xpi'].includes(name)) return false;
  if (['package.json', 'src/package.json'].includes(name)) return true;
  // Write only runtime sources at relative paths with no traversal, links, or special filenames.
  if (/^src\/(?:companion|protocol)\/(?:[a-z\d_-]+\/)*[a-z\d_-]+\.(?:m?js|json)$/.test(name)) return true;
  throw new Error(`Unexpected file in the AINSEP archive: ${name}.`);
}

async function extractRuntime(bytes, directory, fs) {
  const tar = gunzipSync(bytes);
  for (let start = 0; start + tarBlock <= tar.length;) {
    const header = tar.subarray(start, start + tarBlock);
    if (header.every((byte) => byte === 0)) return;
    const { name, size } = member(header);
    const data = start + tarBlock;
    start = data + Math.ceil(size / tarBlock) * tarBlock;
    if (start > tar.length) break;
    if (!runtimeMember(name)) continue;
    const file = path.join(directory, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, tar.subarray(data, data + size), { flag: 'wx' });
  }
  throw new Error('Truncated AINSEP archive.');
}

/** @param {string[]} args */
export async function selfInstall(args, { fs = nodeFs, fetcher = fetch, execute = run } = {}) {
  const options = readOptions(args);
  const bytes = await verifiedArchive(options, { fs, fetcher });
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'ainsep-download-'));
  try {
    await extractRuntime(bytes, directory, fs);
    const entry = path.join(directory, installerEntry);
    await fs.access(entry);
    // Run only after verification, without a shell or reliance on the host's working directory.
    const { stdout } = await execute(process.execPath, [entry, 'install', ...options.forwarded, '--silent', '--json']);
    return stdout;
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.stdout.write(await selfInstall(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
