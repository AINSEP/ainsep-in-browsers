import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

// The skill uses the bridge features available as of this protocol version.
const minimumBridgeVersion = 14;
const setup =
  'Get AINSEP from https://github.com/AINSEP/ainsep-in-browsers, run npm ci and npm run build:dev, ' +
  'load or reload the built extension, then run node src/companion/ainsep.mjs install <extension-id> for your browser.';

function discoveryPath() {
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'ainsep', 'companion.json');
  }
  return path.join(homedir(), '.local', 'share', 'ainsep', 'companion.json');
}

async function discover() {
  const file = discoveryPath();
  const record = JSON.parse(await readFile(file, 'utf8'));
  // Read only schema 1, whose paths are complete arguments rather than shell fragments.
  if (record?.schema !== 1 || !path.isAbsolute(record.node) || !path.isAbsolute(record.entry)) {
    throw new Error(`Invalid AINSEP companion discovery file at ${file}.`);
  }
  if (!Number.isInteger(record.bridgeVersion) || record.bridgeVersion < minimumBridgeVersion) {
    throw new Error(`Update AINSEP. This plugin needs bridge version ${minimumBridgeVersion} or later.`);
  }
  return record;
}

function setupError(message) {
  console.error(`${message}\n${setup}`);
  process.exitCode = 1;
}

function run({ node, entry }) {
  // Use the registered executable directly and leave stdout to the MCP protocol.
  const child = spawn(node, [entry, 'mcp', ...process.argv.slice(2)], { stdio: 'inherit' });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  let failed = false;
  child.once('error', (error) => {
    failed = true;
    setupError(`Could not start the installed AINSEP companion: ${error.message}`);
  });
  child.once('close', (code) => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    if (!failed) process.exitCode = code ?? 1;
  });
}

try {
  run(await discover());
} catch (error) {
  const message = error.code === 'ENOENT' ? 'No AINSEP companion is registered.' : error.message;
  setupError(message);
}
