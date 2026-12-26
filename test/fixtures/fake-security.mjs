import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout } from 'node:timers/promises';

const [directory, command, ...args] = process.argv.slice(2);
const entriesPath = join(directory, 'entries.json');
const mode = await readFile(join(directory, 'mode'), 'utf8').catch(() => '');
const readEntries = async () => JSON.parse(await readFile(entriesPath, 'utf8').catch(() => '{}'));
const save = async (entries) => writeFile(entriesPath, JSON.stringify(entries));

async function add(entries) {
  const input = await text(process.stdin);
  // The interactive security command has the service, entry ID and Base64 value on one line.
  const match = /^add-generic-password -U -s ainsep-model-keys -a (\S+) -w (\S+)\n$/u.exec(input);
  if (!match) return 1;
  const [, id, value] = match;
  entries[id] = value;
  await save(entries);
  return 0;
}

async function run() {
  if (mode === 'locked') return 36; // Simulate a Keychain the process cannot unlock.
  if (mode === 'failed') return 1;
  // Let a browser request remain pending long enough to observe the native channel awaiting the child.
  if (mode === 'slow') await setTimeout(400);
  const entries = await readEntries();
  return command === '-i' ? add(entries) : findOrDelete(entries);
}

async function findOrDelete(entries) {
  const [serviceFlag, service, accountFlag, id] = args;
  if (serviceFlag !== '-s' || service !== 'ainsep-model-keys' || accountFlag !== '-a') return 1;
  if (!Object.hasOwn(entries, id)) return 44; // security(1) uses this status for a missing item.
  if (command === 'find-generic-password' && args.at(-1) === '-w') {
    process.stdout.write(entries[id] + '\n');
    return 0;
  }
  if (command !== 'delete-generic-password') return 1;
  delete entries[id];
  await save(entries);
  return 0;
}

process.exitCode = await run();
