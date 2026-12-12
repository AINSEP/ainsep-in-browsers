import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { agentGlowCss, renderAgentGlow } from '../../../../src/core/page/agent-glow.js';
import { globals } from '../../../fixtures/panel-dom.mjs';

test('the indicator keeps one closed root, changes only shadow content during capture, and cleans up', (t) => {
  const { window } = new JSDOM('<main>Page content</main>');
  const { document, CSSStyleSheet } = window;
  globals(t, { window, document, CSSStyleSheet, __ainsepAgentGlow: undefined });
  t.after(() => window.close());
  const attachShadow = t.mock.method(window.Element.prototype, 'attachShadow');
  const leave = () => window.dispatchEvent(new window.Event('pagehide'));
  const render = (state) => renderAgentGlow({ state, css: agentGlowCss });
  const observer = new window.MutationObserver(() => {});
  observer.observe(document, { subtree: true, childList: true, attributes: true });

  render('off');
  render('idle');
  assert.equal(attachShadow.mock.callCount(), 0);
  render('active');
  const host = document.documentElement.lastElementChild;
  const shadow = attachShadow.mock.calls[0].result;
  const overlay = shadow.firstElementChild;
  assert.equal(host.shadowRoot, null);
  assert.equal(shadow.mode, 'closed');
  assert.equal(host.inert, true);
  assert.equal(host.getAttribute('aria-hidden'), 'true');
  assert.equal(document.documentElement.textContent, 'Page content');
  assert.ok(shadow.querySelector('span > svg > path'));
  assert.deepEqual(
    observer.takeRecords().map(({ addedNodes }) => [...addedNodes]),
    [[host]],
  );

  render('active');
  assert.equal(overlay.className, 'active');
  render('hidden');
  assert.equal(overlay.className, 'hidden');
  render('active');
  assert.equal(overlay.className, 'active', 'restoring the indicator updates its actual shadow content');
  assert.deepEqual(observer.takeRecords(), []);
  assert.equal(attachShadow.mock.callCount(), 1);

  host.remove();
  render('active');
  assert.equal(host.isConnected, true);
  leave();
  assert.equal(host.isConnected, false);
  assert.equal(globalThis.__ainsepAgentGlow, undefined);

  render('active');
  const replacement = document.documentElement.lastElementChild;
  assert.notEqual(replacement, host);
  render('idle');
  assert.equal(replacement.isConnected, false);
  assert.equal(globalThis.__ainsepAgentGlow, undefined);
});
