import { byteString } from './streams.js';

// ISO 32000-2, 7.6.4.3 and 7.6.4.4 describe the Standard security handler with AES-256.
const blockBytes = 16; // AES always uses 128-bit blocks, including AES-256.
const keyBytes = 32;
const saltBytes = 8;
const zeroIv = new Uint8Array(blockBytes);
const digests = ['SHA-256', 'SHA-384', 'SHA-512'];

function unsupported() {
  return new Error('This PDF uses encryption that the text reader does not support.');
}

function bytesOf(string) {
  const bytes = new Uint8Array(string.length);
  for (let index = 0; index < bytes.length; index++) bytes[index] = string.charCodeAt(index);
  return bytes;
}

function entry(read, name, size) {
  const value = read(name)?.bytes;
  if (typeof value !== 'string' || value.length !== size) throw unsupported();
  return bytesOf(value);
}

/** @param {SubtleCrypto} subtle */
function createAes(subtle) {
  const importKey = (key) => subtle.importKey('raw', key, 'AES-CBC', false, ['encrypt', 'decrypt']);
  const encrypt = async (key, iv, bytes) => new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv }, key, bytes));
  const decrypt = async (key, iv, bytes) => new Uint8Array(await subtle.decrypt({ name: 'AES-CBC', iv }, key, bytes));

  async function decryptBlocks(key, bytes) {
    // The file key and permissions use whole AES blocks without padding. Append a CBC block that decrypts to
    // a complete padding block so Web Crypto returns exactly the original blocks.
    const last = bytes.subarray(-blockBytes);
    const padding = await encrypt(key, last, new Uint8Array());
    const padded = new Uint8Array(bytes.length + padding.length);
    padded.set(bytes);
    padded.set(padding, bytes.length);
    return decrypt(key, zeroIv, padded);
  }

  return { importKey, encrypt, decrypt, decryptBlocks };
}

async function passwordHash({ subtle, aes, revision, work }, salt) {
  let hash = new Uint8Array(await subtle.digest('SHA-256', salt));
  // Revision 5 uses the salted digest directly. Revision 6 repeats the digest and AES steps in Algorithm 2.B.
  if (revision === 5) return hash;
  let last;
  let round = 0;
  do {
    work.check();
    const encrypted = await hashRound(aes, hash);
    // First block modulo three picks the next hash. A byte position has weight 256, which is one modulo three.
    const choice = encrypted.subarray(0, blockBytes).reduce((sum, byte) => sum + byte, 0) % digests.length;
    hash = new Uint8Array(await subtle.digest(digests[choice], encrypted));
    last = encrypted.at(-1);
    round++;
    // Algorithm 2.B ends after at least 64 rounds when the last byte is at most the round number minus 32.
  } while (round < 64 || last > round - 32);
  return hash.subarray(0, keyBytes);
}

async function hashRound(aes, hash) {
  // With an empty user password, each of the 64 repetitions contains just the previous digest.
  const bytes = new Uint8Array(hash.length * 64);
  for (let at = 0; at < bytes.length; at += hash.length) bytes.set(hash, at);
  const key = await aes.importKey(hash.subarray(0, blockBytes));
  const encrypted = await aes.encrypt(key, hash.subarray(blockBytes, keyBytes), bytes);
  return encrypted.subarray(0, bytes.length); // Algorithm 2.B consumes no PKCS padding.
}

async function documentKey(read, settings) {
  const { aes, work } = settings;
  // The 48-byte user entry is the password hash followed by a validation salt and a key salt.
  const user = entry(read, '/U', keyBytes + saltBytes + saltBytes);
  const encryptedKey = entry(read, '/UE', keyBytes);
  const salted = await passwordHash(settings, user.subarray(keyBytes, keyBytes + saltBytes));
  work.check();
  if (!salted.every((byte, index) => byte === user[index])) {
    throw new Error('This PDF requires a password to open, so its text cannot be read.');
  }
  const passwordKey = await passwordHash(settings, user.subarray(keyBytes + saltBytes));
  const key = await aes.decryptBlocks(await aes.importKey(passwordKey), encryptedKey);
  work.check();
  return aes.importKey(key);
}

async function validatePermissions(aes, key, { bytes, permissions, metadata }) {
  // The 16-byte /Perms block uses AES-ECB. One CBC block with a zero IV is equivalent.
  const clear = await aes.decryptBlocks(key, bytes);
  const words = new DataView(clear.buffer);
  const marker = metadata ? 'Tadb' : 'Fadb';
  const reserved = words.getInt32(4, true); // The format fills bytes 4 through 7 with ones.
  const flags = byteString(clear.subarray(8, 12)); // The metadata flag and the fixed marker follow the reserved word.
  if (words.getInt32(0, true) !== permissions || reserved !== -1 || flags !== marker) {
    throw new Error('This PDF has invalid encryption permissions.');
  }
  // Bit 5 grants copying and extraction. The empty user password opens the file under its user permissions.
  if (!(permissions & 16)) throw new Error('This PDF does not allow text extraction.');
}

function cipherFor(file, dictionary, name) {
  if (name === '/Identity') return false;
  const table = file.get(dictionary, '/CF');
  const filter = file.get(table, name);
  if (file.get(filter, '/CFM') !== '/AESV3') throw unsupported();
  return true;
}

/** Authenticate the standard empty user password using the browser's Web Crypto implementation. */
export async function openPdfEncryption(file, dictionary, /** @type {SubtleCrypto | undefined} */ subtle) {
  const read = (name) => file.get(dictionary, name);
  const revision = read('/R');
  // V=5 is the AES-256 handler and revisions 5 and 6 are its two password algorithms.
  if (!subtle || read('/Filter') !== '/Standard' || read('/V') !== 5) throw unsupported();
  if (revision !== 5 && revision !== 6) throw unsupported();
  const aes = createAes(subtle);
  const permissions = read('/P');
  const metadata = read('/EncryptMetadata')?.op !== 'false';
  const key = await documentKey(read, { subtle, aes, revision, work: file.work });
  const bytes = entry(read, '/Perms', blockBytes);
  await validatePermissions(aes, key, { bytes, permissions, metadata });
  file.work.check();
  const cipher = (name) => cipherFor(file, dictionary, name ?? '/Identity');
  const strings = cipher(read('/StrF'));
  const streams = cipher(read('/StmF'));
  return {
    stream: (type, filter) =>
      type !== '/XRef' && (type !== '/Metadata' || metadata) && (filter === undefined ? streams : cipher(filter)),
    string: strings,
    async decrypt(value) {
      const bytes = bytesOf(value); // Each AESV3 string or stream starts with its own IV.
      const clear = await aes.decrypt(key, bytes.subarray(0, blockBytes), bytes.subarray(blockBytes));
      return byteString(clear);
    },
  };
}
