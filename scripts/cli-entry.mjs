import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function realpathOrResolve(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function runAsEntryPoint(url, main, argv = process.argv) {
  if (argv[1] && realpathOrResolve(argv[1]) === realpathOrResolve(fileURLToPath(url))) return main(argv.slice(2));
}
