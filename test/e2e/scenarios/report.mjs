import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function markdownText(value = '') {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', '&#124;')
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ');
}

function markdown(results) {
  const lines = [
    '## AINSEP agent scenarios',
    '',
    '| Scenario | Browser | DPR | Result | Duration | Error or skip reason |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const { id, browser, dpr, status, durationMs, error, reason } of results) {
    lines.push(`| ${id} | ${browser} | ${dpr} | ${status} | ${durationMs} ms | ${markdownText(error ?? reason)} |`);
  }
  return lines.join('\n') + '\n';
}

async function writeLogs(directory, failures) {
  if (!failures.length) return;
  const logs = join(directory, 'logs');
  await mkdir(logs, { recursive: true });
  for (const [id, variants] of Map.groupBy(failures, ({ result }) => result.id)) {
    const lines = variants.map(({ result, log }) => `DPR ${result.dpr}\n${result.error}\n\n${log}\n`);
    await writeFile(join(logs, `${id}.log`), lines.join('\n'));
  }
}

export async function report(directory, outcomes) {
  const results = outcomes.map(({ result }) => result);
  const summary = markdown(results);
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(join(directory, 'report.json'), JSON.stringify(results, null, 2) + '\n'),
    writeFile(join(directory, 'report.md'), summary),
    writeLogs(
      directory,
      outcomes.filter(({ result }) => result.status === 'fail'),
    ),
  ]);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, '\n' + summary);
}
