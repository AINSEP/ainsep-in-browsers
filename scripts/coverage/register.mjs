import { writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';

const { AINSEP_COVERAGE_RAW: directory } = process.env;
register('./loader.mjs', import.meta.url);
process.on('exit', () => {
  if (globalThis.__coverage__) {
    writeFileSync(join(directory, `${process.pid}-${threadId}.json`), JSON.stringify(globalThis.__coverage__));
  }
});
