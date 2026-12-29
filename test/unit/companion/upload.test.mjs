import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import test from 'node:test';
import { chunkBytes, mimeType, sendFiles } from '../../../src/companion/upload.mjs';

function fakeFile(bytes, { isFile = true, readError, closeError } = {}) {
  let position = 0;
  return {
    closed: 0,
    async stat() {
      return { isFile: () => isFile };
    },
    async read({ buffer, offset, length, position: filePosition }) {
      assert.equal(filePosition, null, 'reads continue from the current file position');
      if (readError) throw readError;
      // Short reads make the reader refill one chunk across several calls.
      const count = Math.min(length, bytes.length - position, 50_000);
      bytes.copy(buffer, offset, position, position + count);
      position += count;
      return { bytesRead: count };
    },
    async close() {
      this.closed++;
      if (closeError) throw closeError;
    },
  };
}

function fakeDisk(files) {
  const opened = [];
  async function open(file, flags) {
    assert.equal(
      flags,
      constants.O_RDONLY | constants.O_NONBLOCK,
      'files open read-only without waiting on FIFO writers',
    );
    const entry = files[file];
    if (entry instanceof Error) throw entry;
    opened.push(entry);
    return entry;
  }
  return { open, opened };
}

const failure = (code) => Object.assign(new Error(`raw ${code}`), { code });

test('MIME types come from a known extension and default to binary data', () => {
  assert.equal(mimeType('/files/Report.PDF'), 'application/pdf', 'the extension match ignores case');
  assert.equal(mimeType('/files/photo.jpeg'), 'image/jpeg');
  assert.equal(mimeType('/files/README'), 'application/octet-stream', 'a file without an extension is binary');
  assert.equal(mimeType('/files/odd.constructor'), 'application/octet-stream', 'inherited keys are not types');
});

test('every file is announced and streamed in chunks that join into one base64 string', async () => {
  const large = Buffer.alloc(chunkBytes + 10, 7);
  large[chunkBytes] = 1;
  const disk = fakeDisk({ '/files/large.bin': fakeFile(large), '/files/empty.txt': fakeFile(Buffer.alloc(0)) });
  const sent = [];
  const send = async (message) => {
    sent.push(message);
  };
  const result = await sendFiles(['/files/large.bin', '/files/empty.txt'], {
    send,
    isLive: () => true,
    open: disk.open,
  });
  assert.equal(result, true, 'a complete transfer resolves true');
  assert.deepEqual(
    sent.map(({ type, index }) => [type, index]),
    [
      ['upload-file', 0],
      ['upload-chunk', 0],
      ['upload-chunk', 0],
      ['upload-file', 1],
    ],
    'an exact chunk is followed by the remainder, and an empty file sends no chunk',
  );
  assert.deepEqual(sent[0], { type: 'upload-file', index: 0, name: 'large.bin', mimeType: 'application/octet-stream' });
  assert.deepEqual(sent[3], { type: 'upload-file', index: 1, name: 'empty.txt', mimeType: 'text/plain' });
  assert.equal(sent[1].data.length, (chunkBytes / 3) * 4, 'a full chunk encodes without padding');
  assert.equal(sent[1].data + sent[2].data, large.toString('base64'), 'the chunks concatenate to the file');
  assert.deepEqual(
    disk.opened.map(({ closed }) => closed),
    [1, 1],
    'every handle closes once',
  );
});

test('missing, unreadable and unusual paths fail with stable errors before any bytes are sent', async () => {
  const opened = fakeFile(Buffer.from('fixture'), { closeError: new Error('close failed') });
  const folder = fakeFile(Buffer.alloc(0), { isFile: false, closeError: new Error('close failed') });
  const disk = fakeDisk({
    '/files/ok.txt': opened,
    '/files/missing.txt': failure('ENOENT'),
    '/files/private.txt': failure('EACCES'),
    '/files/blocked.txt': failure('EPERM'),
    '/files/busy.txt': failure('EBUSY'),
    '/files/folder': folder,
  });
  const sent = [];
  const send = async (message) => {
    sent.push(message);
  };
  const attempt = (file) => sendFiles(['/files/ok.txt', file], { send, isLive: () => true, open: disk.open });
  for (const [file, message] of [
    ['/files/missing.txt', 'No file exists at /files/missing.txt.'],
    ['/files/private.txt', 'The companion is not allowed to read /files/private.txt.'],
    ['/files/blocked.txt', 'The companion is not allowed to read /files/blocked.txt.'],
    ['/files/busy.txt', 'The companion could not read /files/busy.txt.'],
    ['/files/folder', 'Choose a file, not a folder or device, at /files/folder.'],
    ['notes/relative.txt', 'Use an absolute path instead of notes/relative.txt.'],
  ]) {
    await assert.rejects(attempt(file), { name: 'UploadError', message }, file);
  }
  assert.deepEqual(sent, [], 'no file is announced when any path fails');
  assert.equal(opened.closed, 6, 'the opened file closes after every failure, even when close fails');
  assert.equal(folder.closed, 1, 'a handle that is not a regular file closes');
  await assert.rejects(
    sendFiles(['relative.txt'], { send, isLive: () => true }),
    { message: 'Use an absolute path instead of relative.txt.' },
    'the default file system is never asked for a relative path',
  );
});

test('a read failure during streaming becomes a stable error and closes the handles', async () => {
  const broken = fakeFile(Buffer.from('fixture'), { readError: failure('EIO') });
  const disk = fakeDisk({ '/files/broken.txt': broken });
  const sent = [];
  await assert.rejects(
    sendFiles(['/files/broken.txt'], {
      send: async (message) => sent.push(message),
      isLive: () => true,
      open: disk.open,
    }),
    { name: 'UploadError', message: 'The companion could not read /files/broken.txt.' },
  );
  assert.deepEqual(
    sent.map(({ type }) => type),
    ['upload-file'],
    'only the announcement preceded the failure',
  );
  assert.equal(broken.closed, 1);
});

test('a call that ends during the transfer stops sending', async () => {
  const ended = fakeDisk({ '/files/a.txt': fakeFile(Buffer.from('first')) });
  const sent = [];
  const send = async (message) => {
    sent.push(message);
  };
  assert.equal(
    await sendFiles(['/files/a.txt'], { send, isLive: () => false, open: ended.open }),
    false,
    'a call that already ended sends nothing',
  );
  assert.deepEqual(sent, []);
  assert.deepEqual(ended.opened, [], 'a call that already ended opens no file');
  const disk = fakeDisk({
    '/files/a.txt': fakeFile(Buffer.from('first')),
    '/files/b.txt': fakeFile(Buffer.from('second')),
  });
  let live = true;
  const stopAfterAnnouncement = async (message) => {
    sent.push(message);
    live = false;
  };
  assert.equal(
    await sendFiles(['/files/a.txt', '/files/b.txt'], {
      send: stopAfterAnnouncement,
      isLive: () => live,
      open: disk.open,
    }),
    false,
    'a call that ends while a file is read sends no chunk',
  );
  assert.deepEqual(
    sent.map(({ type, index }) => [type, index]),
    [['upload-file', 0]],
  );
  assert.deepEqual(
    disk.opened.map(({ closed }) => closed),
    [1, 1],
    'every handle closes after a stopped transfer',
  );
});

test('a failure to send to the browser becomes a stable error', async () => {
  const disk = fakeDisk({ '/files/a.txt': fakeFile(Buffer.from('first')) });
  const send = async () => {
    throw new Error('write EPIPE');
  };
  await assert.rejects(sendFiles(['/files/a.txt'], { send, isLive: () => true, open: disk.open }), {
    name: 'UploadError',
    message: 'The companion could not send the files to the browser.',
  });
  assert.equal(disk.opened[0].closed, 1);
});

test('cancelling during upload preflight closes the current file and stops opening paths', async () => {
  const first = fakeFile(Buffer.from('first'));
  const opened = [];
  let live = true;
  const result = await sendFiles(['/files/a.txt', '/files/b.txt'], {
    send: assert.fail,
    isLive: () => live,
    async open(file) {
      opened.push(file);
      live = false;
      return first;
    },
  });
  assert.equal(result, false);
  assert.deepEqual(opened, ['/files/a.txt']);
  assert.equal(first.closed, 1);
});

test('cancelling during a short upload read prevents the next read', async () => {
  const file = fakeFile(Buffer.alloc(chunkBytes));
  const read = file.read;
  let live = true;
  let reads = 0;
  file.read = async (options) => {
    reads++;
    live = false;
    return read(options);
  };
  const sent = [];
  const result = await sendFiles(['/files/a.txt'], {
    send: async (message) => {
      sent.push(message.type);
    },
    isLive: () => live,
    open: async () => file,
  });
  assert.equal(result, false);
  assert.deepEqual(sent, ['upload-file']);
  assert.equal(reads, 1);
  assert.equal(file.closed, 1);
});
