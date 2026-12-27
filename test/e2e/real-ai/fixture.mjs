import { randomBytes } from 'node:crypto';
import { fixtureButton, fixtureTitle, initialOutput, startFixture } from '../scenarios/fixtures.mjs';

const route = '/open-and-click';

export function bindFixtureClick(document) {
  const note = document.querySelector('#note');
  const result = document.querySelector('#result');
  let clicks = 0;
  document.querySelector('#apply').addEventListener('click', (event) => {
    result.dataset.clicks = String(++clicks);
    result.textContent = event.isTrusted && clicks === 1 ? [...note.value].reverse().join('') : 'Invalid click';
  });
}

export function fixtureHandler({ nonce, scriptNonce }) {
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${scriptNonce}'; connect-src 'none'; form-action 'none'`,
  };
  const body = `<!doctype html><html lang="en"><meta charset="utf-8">
    <title>${fixtureTitle}</title>
    <link rel="icon" href="${route}">
    <h1>${fixtureTitle}</h1>
    <p>Fixture nonce: <code>${nonce}</code></p>
    <label>Fixture note <input id="note" autocomplete="off"></label>
    <button id="apply" type="button">${fixtureButton}</button>
    <output id="result" for="apply" data-clicks="0">${initialOutput}</output>
    <script nonce="${scriptNonce}">(${bindFixtureClick.toString()})(document);</script>
    </html>`;
  return (request, response) => {
    if (request.method !== 'GET') return response.writeHead(403).end();
    if (request.url !== route) return response.writeHead(404).end();
    return response.writeHead(200, headers).end(body);
  };
}

export async function startRealFixture(runtime) {
  // The challenge and CSP nonce use independent 128-bit values.
  const nonce = randomBytes(16).toString('hex');
  const scriptNonce = randomBytes(16).toString('hex');
  const fixture = await startFixture(runtime, fixtureHandler({ nonce, scriptNonce }));
  return { url: fixture.url(route), nonce };
}

const stateExpression = `({
  note: document.querySelector('#note')?.value,
  result: document.querySelector('#result')?.textContent,
  clicks: document.querySelector('#result')?.dataset.clicks,
})`;

export const readFixture = (page) => page.evaluate(stateExpression);
export const initialState = { note: '', result: initialOutput, clicks: '0' };
export const completedState = (nonce) => ({ note: nonce, result: nonce.split('').reverse().join(''), clicks: '1' });
