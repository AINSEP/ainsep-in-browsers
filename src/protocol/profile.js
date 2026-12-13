import { platformNativeHostName } from './capabilities.js';

import { validateProfileAlias } from './targets.js';

export { validateProfileAlias };

export function profileNativeHostName(value, browser = 'chrome') {
  const alias = validateProfileAlias(value);
  const name = platformNativeHostName(browser);
  return alias ? `${name}.${alias}` : name;
}
