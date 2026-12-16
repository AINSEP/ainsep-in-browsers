import { platformNativeHostName } from './capabilities.js';

import { validateProfileAlias } from './targets.js';

export { validateProfileAlias };

export function hostNameWithAlias(name, value = '') {
  const alias = validateProfileAlias(value);
  return alias ? `${name}.${alias}` : name;
}

export function profileNativeHostName(value, browser = 'chrome') {
  return hostNameWithAlias(platformNativeHostName(browser), value);
}
