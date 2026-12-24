import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesUrl } from '../../../src/core/urls.js';

test('URL patterns match exactly unless * stands for a part that varies', () => {
  const site = 'https://fixture.test';
  const matching = [
    [`${site}/orders/12`, `${site}/orders/12`],
    [`${site}/orders/*`, `${site}/orders/12?new=1`],
    [`${site}/orders/*`, `${site}/orders/`],
    [`${site}/*/items/*/done`, `${site}/a/items/b/items/c/done`],
  ];
  const different = [
    [`${site}/orders/12`, `${site}/orders/123`],
    [`${site}/orders/*`, `${site}/order`],
    [`${site}/*/items/*/done`, `${site}/a/other/b/done`],
    [`${site}/orders/*/done`, `${site}/orders/12`],
    [`${site}/ab*ba`, `${site}/aba`],
  ];
  for (const [pattern, href] of matching) assert.equal(matchesUrl(pattern, href), true, `${pattern} → ${href}`);
  for (const [pattern, href] of different) assert.equal(matchesUrl(pattern, href), false, `${pattern} → ${href}`);
});
