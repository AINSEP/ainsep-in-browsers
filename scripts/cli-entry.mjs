import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function runAsEntryPoint(url, main, argv = process.argv) {
  if (argv[1] && resolve(argv[1]) === fileURLToPath(url)) return main(argv.slice(2));
}
