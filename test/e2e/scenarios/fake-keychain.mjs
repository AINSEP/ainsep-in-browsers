import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { companionPreload } from './companion-clock.mjs';

const program = fileURLToPath(new URL('../../fixtures/fake-security.mjs', import.meta.url));

export function fakeKeychainPreload(entry, scratch) {
  return companionPreload(
    entry,
    (entryUrl) => `
    import { execFile } from 'node:child_process';
    import { readFileSync } from 'node:fs';
    import { createKeychain } from ${JSON.stringify(new URL('./keychain.mjs', entryUrl).href)};
    const fixture = ${JSON.stringify(program)};
    const directory = ${JSON.stringify(join(scratch, 'fake-keychain'))};
    export function startCompanion(options) {
      const execute = (_security, args, ...[settings, done]) => {
        const mode = readFileSync(directory + '/mode', { encoding: 'utf8', flag: 'a+' });
        if (mode === 'missing') return execFile(directory + '/missing-security', args, settings, done);
        return execFile(process.execPath, [fixture, directory, ...args], settings, done);
      };
      const keychain = createKeychain({ platform: 'darwin', execute });
      return start({ ...options, keychain });
    }
  `,
  );
}
