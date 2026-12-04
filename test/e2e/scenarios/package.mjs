import { execFile } from 'node:child_process';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const runFile = promisify(execFile);

export async function unpackPortable(archive, directory) {
  // Extraction happens once before any sessions start.
  await runFile('unzip', ['-q', archive, '-d', directory], { timeout: 30_000 });
  const companion = join(directory, 'src', 'companion');
  const [install, wire, { platformTools }] = await Promise.all([
    import(pathToFileURL(join(companion, 'install.mjs'))),
    import(pathToFileURL(join(companion, 'wire.mjs'))),
    import(pathToFileURL(join(directory, 'src', 'protocol', 'capabilities.js'))),
  ]);
  return { directory, entry: join(companion, 'ainsep.mjs'), install, wire, platformTools };
}

export async function copyExtension(packageFiles, browser, extension) {
  await cp(join(packageFiles.directory, 'apps', `${browser}-extension`), extension, { recursive: true });
  const file = join(extension, 'manifest.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  // Match the smoke tests' loopback pregrant and still require a separate MCP tab share.
  manifest.host_permissions = ['http://127.0.0.1/*'];
  await writeFile(file, JSON.stringify(manifest));
  return manifest;
}

export function captureNativeStderr(plan, { socketDir, nativeLog }) {
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  plan.script = plan.script.replace(
    '#!/bin/sh\n',
    () => `#!/bin/sh\nexport AINSEP_SOCKET_DIR=${quote(socketDir)}\nexec 2>>${quote(nativeLog)}\n`,
  );
}
