import assert from 'node:assert/strict';

const prompt = 'Open the fixture and report its title';
const result = 'Background sidebar task finished.';

function modelFixture(fixture) {
  const requestStarted = Promise.withResolvers();
  const sidebarClosed = Promise.withResolvers();
  const finalRequest = Promise.withResolvers();
  fixture.model.handle = async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const answer = messages.find(({ role }) => role === 'tool');
    let message;
    if (answer) {
      finalRequest.resolve(JSON.parse(answer.content));
      message = { content: result };
    } else {
      requestStarted.resolve();
      await sidebarClosed.promise;
      message = {
        tool_calls: [
          {
            id: 'open-fixture',
            function: { name: 'browser_open', arguments: JSON.stringify({ url: fixture.url('/next') }) },
          },
        ],
      };
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message }] }));
  };
  return { requestStarted, sidebarClosed, finalRequest };
}

async function configure(panel, endpoint) {
  await panel.evaluate(`(globalThis.browser ?? globalThis.chrome).storage.session.set({
    ainsepModel: { provider: 'openai', endpoint: ${JSON.stringify(endpoint)}, model: 'scenario', key: 'fixture-key' },
  })`);
  await panel.evaluate('location.reload()');
}

async function run({ panel, openPanel, mcp, fixture, waitFor }) {
  const mock = modelFixture(fixture);
  await configure(panel, fixture.url('/mock-model'));
  await waitFor(() => panel.evaluate("document.querySelector('#model')?.value === 'scenario'"), 'model settings');
  await panel.evaluate(`(() => {
    document.querySelector('#prompt').value = ${JSON.stringify(prompt)};
    document.querySelector('#prompt-form').requestSubmit();
  })()`);
  await mock.requestStarted.promise;
  await panel.close();
  mock.sidebarClosed.resolve();
  assert.equal((await mock.finalRequest.promise).shared, true, 'the background run opened and shared the fixture');
  const task = await waitFor(async () => {
    const { tasks } = await mcp.call('browser_history', { action: 'list_tasks' });
    return tasks.find((item) => item.prompt === prompt && item.outcome === 'completed');
  }, 'the completed task while the sidebar is closed');
  assert.equal(task.result, result);
  assert.equal(task.steps[0].name, 'browser_open');
  const reopened = await openPanel();
  await waitFor(
    () => reopened.evaluate(`document.querySelector('#messages')?.textContent.includes(${JSON.stringify(result)})`),
    'the result in Chat after reopening',
  );
  await waitFor(
    () => reopened.evaluate(`document.querySelector('#task-history')?.textContent.includes(${JSON.stringify(result)})`),
    'the result in Activity after reopening',
  );
}

export const backgroundSidebar = {
  id: 'background-sidebar',
  title: 'Complete a sidebar task after closing and show the result after reopening',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
