import { nativeHostName } from './tools.js';

export function validateProfileAlias(value = '') {
  if (value === '') return value;
  if (value === 'default') throw new Error('The profile alias “default” is reserved. Leave it blank for the default connection.');
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,23}$/.test(value)) {
    throw new Error('Use a profile alias of 1–24 lowercase letters, numbers or underscores, starting with a letter. Leave it blank for the default connection.');
  }
  return value;
}

export function profileNativeHostName(value, browser = 'chrome') {
  const alias = validateProfileAlias(value);
  if (browser !== 'chrome' && browser !== 'firefox') throw new Error('Choose chrome or firefox.');
  const name = browser === 'firefox' ? 'com.ainsep.firefox' : nativeHostName;
  return alias ? `${name}.${alias}` : name;
}
