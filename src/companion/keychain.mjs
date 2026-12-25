import { execFile } from 'node:child_process';

const securityPath = '/usr/bin/security';
// One fixed service keeps the extension from reading or replacing any other Keychain item.
const service = 'ainsep-model-keys';
// Entry IDs are UUIDs. Rejecting anything else keeps them inert inside a security(1) command line.
const entryId = /^[a-zA-Z0-9-]{1,64}$/;
// Printable ASCII only. The limit keeps the encoded command inside the security(1) line buffer.
const secretText = /^[\x21-\x7e]{1,2048}$/;
// security(1) exits with this status when no item matches.
const itemNotFound = 44;
// A locked Keychain asks the user to unlock it before security(1) can answer.
const commandTimeoutMs = 45_000;

/**
 * @typedef {object} KeychainOptions
 * @property {string} [platform]
 * @property {typeof execFile} [execute]
 */

function securityRunner(execute) {
  return (args, input = '') =>
    new Promise((resolve) => {
      const child = execute(securityPath, args, { timeout: commandTimeoutMs }, (error, stdout) =>
        resolve({ status: error ? error.code : 0, stdout: String(stdout ?? '') }),
      );
      // security(1) may exit before it reads stdin, and the exit status already reports that failure.
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
}

const itemArgs = (command, id) => [command, '-s', service, '-a', id];

async function read(run, id) {
  const { status, stdout } = await run([...itemArgs('find-generic-password', id), '-w']);
  if (status === itemNotFound) return {};
  if (status !== 0) throw new Error('unreadable');
  return { value: Buffer.from(stdout.trim(), 'base64').toString('utf8') };
}

async function write(run, id, value) {
  if (!secretText.test(value)) throw new Error('unsupported');
  // Interactive mode reads the command from stdin, so the key never appears in a process argument.
  // Base64 keeps the key free of the characters that the interactive parser treats specially.
  const encoded = Buffer.from(value, 'utf8').toString('base64');
  await run(['-i'], `add-generic-password -U -s ${service} -a ${id} -w ${encoded}\n`);
  // Interactive mode does not reliably report a failed command in its exit status.
  if ((await read(run, id)).value !== value) throw new Error('unsaved');
  return {};
}

async function remove(run, id) {
  const { status } = await run(itemArgs('delete-generic-password', id));
  if (status !== 0 && status !== itemNotFound) throw new Error('undeleted');
  return {};
}

const operations = { get: read, set: write, delete: remove };

export function createKeychain(
  /** @type {KeychainOptions} */ { platform = process.platform, execute = execFile } = {},
) {
  const available = platform === 'darwin';
  const run = securityRunner(execute);

  async function handle({ id, op, key, value }) {
    const reply = { type: 'secret-result', id };
    try {
      if (!available || !Object.hasOwn(operations, op) || !entryId.test(key ?? '')) throw new Error('refused');
      return { ...reply, ok: true, ...(await operations[op](run, key, value)) };
    } catch {
      // Failure details could echo the command, so only the outcome travels back.
      return { ...reply, ok: false };
    }
  }

  // One at a time, so a later delete cannot overtake a write that still waits for the Keychain to unlock.
  let tail = Promise.resolve();
  return { available, handle: (message) => (tail = tail.then(() => handle(message))) };
}
