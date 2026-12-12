import { appendFileSync } from 'node:fs';
import { providerId } from './config.mjs';
import { redact } from './options.mjs';
import { createProviderGuard } from './provider-guard.mjs';

export default async function realAiProvider(_context, { model, audit }) {
  const key = process.env.SUBQ_API_KEY;
  const record = (event) => {
    const safe = JSON.stringify(event, (_field, value) => (typeof value === 'string' ? redact(value, key) : value));
    appendFileSync(audit, safe + '\n', { mode: 0o600 });
  };
  // End the entire OpenCode process on a provider failure before it can retry or expose an error to the model.
  const fetch = createProviderGuard({ model, key, record, stop: () => process.exit(1) });
  return {
    config: (config) => {
      config.provider[providerId].options.fetch = fetch;
    },
  };
}
