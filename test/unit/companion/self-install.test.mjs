import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { selfInstall } from '../../../src/companion/self-install.mjs';

const bootstrap = fileURLToPath(new URL('../../../src/companion/self-install.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../../../src/companion/ainsep.mjs', import.meta.url));
const installer = 'src/companion/ainsep.mjs';
const archiveAsset = 'ainsep-shared-installer.tar.gz';

function fileRecord(name, value, { type = '0', magic = 'ustar', size = Buffer.byteLength(value).toString(8) } = {}) {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write(size, 124);
  header.write(type, 156);
  header.write(magic, 257);
  const body = Buffer.alloc(Math.ceil(Buffer.byteLength(value) / 512) * 512);
  body.write(value);
  return Buffer.concat([header, body]);
}

function archive(records, end = Buffer.alloc(512)) {
  return gzipSync(Buffer.concat([...records, end]));
}

function sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function fixture(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'ainsep-offline-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'offline backup.tar.gz');
  const put = async (bytes, digest = sha(bytes)) => {
    await fs.writeFile(file, bytes);
    await fs.writeFile(file + '.sha256', digest + '  offline backup.tar.gz\n');
  };
  const invoke = (...args) => selfInstall(['--archive', file, ...args]);
  return { file, put, invoke };
}

test('the standalone and companion entries both verify a local archive before running its CLI', async (t) => {
  const { file, put } = await fixture(t);
  const expected = { status: 'installed', args: ['install', '--browser', 'firefox', '--silent', '--json'] };
  const bytes = archive([
    fileRecord(installer, "console.log(JSON.stringify({ status: 'installed', args: process.argv.slice(2) }));"),
    fileRecord('package.json', '{}'),
    fileRecord('src/package.json', '{"type":"module"}'),
    fileRecord('src/protocol/tools.js', 'export {};'),
    fileRecord('extensions/chrome.zip', 'chrome fixture'),
    fileRecord('extensions/firefox.xpi', 'firefox fixture'),
  ]);
  await put(bytes);
  for (const [entry, prefix] of [
    [bootstrap, []],
    [cli, ['self-install']],
  ]) {
    const args = [...prefix, '--archive', file, '--', '--browser', 'firefox'];
    const installed = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' });
    assert.equal(installed.status, 0, installed.stderr);
    assert.deepEqual(JSON.parse(installed.stdout), expected);
  }
  await fs.rm(file + '.sha256');
  const pinned = await selfInstall([
    '--archive',
    pathToFileURL(file).href,
    '--sha256',
    sha(bytes).toUpperCase(),
    '--',
    '--browser',
    'firefox',
  ]);
  assert.deepEqual(JSON.parse(pinned), expected);
  await put(bytes, '0'.repeat(64));
  const rejected = spawnSync(process.execPath, [bootstrap, '--archive', file], { encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  assert.match(rejected.stderr, /SHA-256 mismatch/);
});

test('the download path uses GitHub release assets and verifies bytes before starting the child', async () => {
  const bytes = archive([fileRecord(installer, 'export {};')]);
  for (const [args, locator] of [
    [[], 'latest/download'],
    [['--version', '2.0.0'], 'download/v2.0.0'],
  ]) {
    const requests = [];
    const root = `https://github.com/AINSEP/ainsep-in-browsers/releases/${locator}/${archiveAsset}`;
    const cdn = 'https://release-assets.githubusercontent.com/archive';
    let entry;
    const stdout = await selfInstall(args, {
      fetcher: async (url, { redirect }) => {
        assert.equal(redirect, 'manual');
        requests.push(url.href);
        if (url.href === root + '.sha256') return new Response(sha(bytes) + '\n');
        if (url.href === root) return new Response('redirect', { status: 302, headers: { location: cdn } });
        assert.equal(url.href, cdn);
        return new Response(bytes);
      },
      execute: async (node, [file, ...args]) => {
        entry = file;
        assert.equal(node, process.execPath);
        assert.equal(await fs.readFile(file, 'utf8'), 'export {};');
        assert.deepEqual(args, ['install', '--silent', '--json']);
        return { stdout: 'verified\n' };
      },
    });
    assert.deepEqual(requests, [root + '.sha256', root, cdn]);
    assert.equal(stdout, 'verified\n');
    await assert.rejects(fs.access(entry), { code: 'ENOENT' });
  }
});

test('invalid locations and checksum failures are clear and run no archive code', async (t) => {
  const never = { execute: () => assert.fail('an unverified archive cannot run') };
  for (const [args, message] of [
    [['--version', '../other'], /numeric AINSEP/],
    [['--archive', ''], /local archive path/],
    [['--version', '1.2', '--archive', 'local'], /either --archive or --version/],
    [['--archive', 'http://fixture.test/archive'], /require HTTPS/],
  ]) {
    await assert.rejects(selfInstall(args, never), message);
  }
  const { file, put, invoke } = await fixture(t);
  await put(archive([]), 'not-a-digest');
  await assert.rejects(invoke(), /Invalid SHA-256/);
  const url = 'https://fixture.test/archive?token=fixture';
  for (const [fetcher, message] of [
    [async () => new Response(null, { status: 404 }), /HTTP 404/],
    [async () => new Response(null, { status: 302 }), /HTTP 302/],
    [async () => Response.redirect('http://fixture.test/insecure'), /require HTTPS/],
    [async () => Response.redirect(url), /Too many AINSEP release redirects/],
  ]) {
    await assert.rejects(selfInstall(['--archive', url], { ...never, fetcher }), message);
  }
  await assert.rejects(selfInstall(['--archive', pathToFileURL(file).href], never), /Invalid SHA-256/);
});

test('verified but malformed archives cannot extract unsafe paths, links or truncated files', async (t) => {
  const { put, invoke } = await fixture(t);
  const cases = [
    [archive([fileRecord('src/companion/../../unsafe.mjs', 'no')]), /Unexpected file/],
    [archive([fileRecord(installer, '../unsafe', { type: '2' })]), /regular ustar file/],
    [archive([fileRecord(installer, 'no', { magic: 'old' })]), /regular ustar file/],
    [archive([fileRecord(installer, 'no', { size: '99' })]), /file size/],
    [archive([fileRecord(installer, 'no', { size: '40000' })]), /Truncated AINSEP archive/],
    [archive([], Buffer.alloc(0)), /Truncated AINSEP archive/],
    [archive([]), /ENOENT/],
    [
      archive([fileRecord(installer, "console.error('installation failed'); process.exitCode = 1;")]),
      /installation failed/,
    ],
  ];
  for (const [bytes, message] of cases) {
    await put(bytes);
    await assert.rejects(invoke(), message);
  }
});

test('a failed installer download cancels the unread response body and keeps the HTTP error', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
      throw new Error('response stream could not close cleanly');
    },
  });
  const fetcher = async () => new Response(body, { status: 503 });
  await assert.rejects(selfInstall(['--archive', 'https://fixture.test/archive'], { fetcher }), /HTTP 503/);
  assert.equal(cancelled, true, 'the failed download must release its response body');
});
