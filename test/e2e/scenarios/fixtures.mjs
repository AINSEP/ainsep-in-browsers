import { once } from 'node:events';
import { createServer } from 'node:http';

export const fixtureTitle = 'AINSEP scenario fixture';
export const fixtureButton = 'Apply fixture change';
export const initialOutput = 'Waiting';

const home = `<title>${fixtureTitle}</title>
  <h1>${fixtureTitle}</h1>
  <button id="apply" type="button">${fixtureButton}</button>
  <output id="result" for="apply">${initialOutput}</output>
  <p><label>Fixture note <input id="note"></label></p>
  <nav><a href="/next">Next fixture page</a> <a href="/form">Fixture form</a></nav>
  <section style="min-height: 200vh"><h2>Scrollable fixture content</h2></section>
  <script>
    document.querySelector('#apply').addEventListener('click', (event) => {
      document.querySelector('#result').textContent = String(event.isTrusted);
    });
  </script>`;

const form = `<title>AINSEP scenario form</title>
  <h1>Fixture form</h1>
  <form>
    <p><label>Name <input id="name" name="name" required></label></p>
    <p><label>Email <input id="email" name="email" type="email" required></label></p>
    <p><label>Password <input id="password" type="password"></label></p>
    <p><label>Card number <input id="card" autocomplete="cc-number"></label></p>
    <button id="submit" type="submit">Show contact details</button>
  </form>
  <output id="contact">No contact details yet</output>
  <script>
    document.querySelector('form').addEventListener('submit', (event) => {
      event.preventDefault();
      const contact = new FormData(event.currentTarget);
      document.querySelector('#contact').textContent = contact.get('name') + ' · ' + contact.get('email');
    });
  </script>`;

const parity = `<title>AINSEP observation and form fixture</title>
  <section><h2>Billing</h2><button>Log in</button></section>
  <section><h2>Shipping</h2><button>Log in</button></section>
  <div id="shadow"></div>
  <iframe title="Local frame" src="/local-frame"></iframe>
  <iframe id="external" title="Cross-site frame"></iframe>
  <form>
    <label>Contact name <input name="contact"></label>
    <label>Notes <textarea></textarea></label>
    <label>Delivery <select><option value="slow">Standard</option><option value="fast">Express</option></select></label>
    <fieldset><legend>Plan</legend>
      <label><input type="radio" name="tier" value="basic" checked> Basic</label>
      <label><input type="radio" name="tier" value="plus"> Plus</label>
    </fieldset>
    <label>Updates <input type="checkbox"></label>
    <div contenteditable="true" aria-label="Summary"></div>
    <label>Date <input type="date"></label>
    <label>Volume <input type="range"></label>
    <label>Password <input type="password"></label>
  </form>
  <script>
    document.querySelector('#shadow').attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow action</button>';
    const outside = new URL('/outside-frame', location.href);
    outside.hostname = 'localhost';
    document.querySelector('#external').src = outside.href;
  </script>`;

const dialogs = `<title>AINSEP dialog fixture</title>
  <button onclick="alert('Fixture alert')">Open alert</button>
  <button onclick="document.querySelector('output').value = confirm('Fixture confirm')">Open confirm</button>
  <button onclick="document.querySelector('output').value = prompt('Fixture prompt')">Open prompt</button>
  <button id="beforeunload" onclick="onbeforeunload = (event) => { event.preventDefault(); event.returnValue = true; }">Keep page open</button>
  <output></output>`;

const pages = new Map([
  ['/', home],
  ['/form', form],
  ['/parity', parity],
  ['/local-frame', '<button>Local frame action</button>'],
  ['/outside-frame', '<button>Outside frame action</button>'],
  ['/dialogs', dialogs],
  [
    '/login',
    '<title>Fixture sign-in</title><h1>Sign in</h1><label>Password <input type="password"></label><a id="signed-in" href="/signed-in">Finish fixture sign-in</a>',
  ],
  ['/signed-in', '<title>Fixture account</title><h1>Welcome to the fixture account</h1><button>Sign out</button>'],
  [
    '/record',
    '<title>Recording fixture</title><body style="margin:0;background:#0033ff;min-height:100vh"><button style="position:absolute;left:50%;top:48px;transform:translateX(-50%)" id="marker">Marker</button>',
  ],
  ['/next', '<title>AINSEP next fixture</title><h1>Next fixture page</h1><a href="/">Back to fixture</a>'],
]);

export async function startFixture(runtime) {
  runtime.signal.throwIfAborted();
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/delayed') {
      // Let the scenario enter its network wait while this request is still outstanding.
      setTimeout(() => response.writeHead(200).end('delayed response'), 900);
      return;
    }
    const body = pages.get(request.url);
    if (request.method !== 'GET' || !body) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(`<!doctype html><html lang="en"><meta charset="utf-8">${body}</html>`);
  });
  runtime.defer(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal: runtime.signal });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    url: (path) => new URL(path, origin).href,
    // The alternate loopback hostname exercises a different site without contacting an external server.
    otherUrl: (path) => new URL(path, `http://localhost:${server.address().port}`).href,
  };
}
