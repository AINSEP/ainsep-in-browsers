import { optIn, readOptions, redact, status } from './options.mjs';

if (optIn(process.env)) {
  const key = process.env.SUBQ_API_KEY;
  try {
    const options = readOptions(process.env, process.argv.slice(2));
    const { runHarness } = await import('./harness.mjs');
    const receipt = await runHarness(options, key);
    console.log(receipt.status);
    if (receipt.error) console.error(redact(receipt.error, key));
    if (receipt.status !== status.passed) process.exitCode = 1;
  } catch (error) {
    console.error(`${status.assertion} ${redact(error.message, key)}`);
    process.exitCode = 1;
  }
}
