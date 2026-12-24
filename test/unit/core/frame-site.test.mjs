import assert from 'node:assert/strict';
import test from 'node:test';
import { frameSite } from '../../../src/core/frame-site.js';

const site = 'https://fixture.test';
const page = { url: `${site}/start?view=1` };

test('a blank frame belongs to the nearest page around it', () => {
  assert.deepEqual(frameSite([page]), { site, origin: site, url: page.url, blank: false });
  const blank = { site, origin: 'null', url: 'about:blank', blank: true };
  assert.deepEqual(frameSite([{ url: 'about:blank' }, page]), blank);
  assert.deepEqual(frameSite([{ url: 'about:blank#part' }, { url: 'about:srcdoc' }, page]), blank);
  assert.equal(frameSite([{ url: 'about:srcdoc' }, page, { url: 'https://host.test/' }]).site, site);
});

test('a frame without a web page behind it has no site', () => {
  assert.equal(frameSite([]), undefined);
  assert.equal(frameSite([{ url: 'about:blank' }]), undefined);
  assert.equal(frameSite([{ url: 'about:config' }, page]), undefined);
  assert.equal(frameSite([{ url: 'about:blank' }, { url: 'data:text/plain,fixture' }, page]), undefined);
});
