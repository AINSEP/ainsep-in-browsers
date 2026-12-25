import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, childRef, owner, ref } from './fixture.mjs';

test('ref scripts deliver the same child ref and write every UTF-8 byte', async (t) => {
  const evaluate = t.mock.fn();
  const evaluateElement = t.mock.fn(async ({ documentId, deliver, check, expression }) => {
    assert.equal(documentId, 'child');
    assert.equal(expression, 'element => element.id');
    await check();
    assert.deepEqual(await deliver(), { delivered: true });
    return { type: 'object', value: JSON.stringify({ text: 'é'.repeat(70_000), accessToken: 'fixture' }) };
  });
  let stored;
  const saveGenerated = t.mock.fn(async (scope, file, format) => {
    await scope.check();
    assert.equal(scope.documentId, 'root');
    assert.equal(format.filename, 'report.json');
    assert.equal(format.mimeType, 'application/json');
    assert.equal(file.bytes, 140_038);
    stored = JSON.parse(new TextDecoder().decode(file.chunks[0]));
    const fileId = scope.artifact.started({ ...format, downloadId: 1 });
    scope.artifact.completed(fileId, { ...format, ...file, downloadId: 1 });
    return { fileId, filename: format.filename, complete: true };
  });
  const { browser, call } = await controllerFixture(
    t,
    { devtools: { evaluate, evaluateElement }, files: { saveGenerated } },
    { reviewActions: false },
  );
  const run = browser.runInPage;
  browser.runInPage = (id, documentId, operation) => {
    if (operation.kind === 'deliver-ref') {
      assert.equal(documentId, 'child');
      assert.equal(operation.ref, childRef);
      assert.match(operation.eventName, /^ainsep-element-/u);
      return { delivered: true };
    }
    return run(id, documentId, operation);
  };
  await call('browser_snapshot');
  const result = await call('browser_evaluate', {
    ref: childRef,
    expression: 'element => element.id',
    output: 'file',
    saveAs: 'report.json',
  });
  assert.equal(result.omitted, true);
  assert.equal(result.file.complete, true);
  assert.equal(stored.text.length, 70_000);
  assert.equal(stored.accessToken, '[redacted]');
  assert.equal(evaluate.mock.callCount(), 0);
  assert.equal(evaluateElement.mock.callCount(), 1);
});

test('evaluation keeps undefined distinct from null and automatically retains large inline results', async (t) => {
  const evaluate = t.mock.fn(async () => ({ type: 'undefined' }));
  const { call, controller } = await controllerFixture(t, { devtools: { evaluate } }, { reviewActions: false });
  const run = (options) => call('browser_evaluate', { expression: 'fixture', ...options });
  const undefinedValue = await run({ output: 'artifact' });
  const read = (fileId, offset = 0) =>
    controller.call(owner, 'browser_artifact', { args: { action: 'read', fileId, offset } });
  assert.deepEqual(JSON.parse((await read(undefinedValue.file.fileId)).text), { type: 'undefined' });
  evaluate.mock.mockImplementationOnce(async () => ({ type: 'object', value: 'null' }));
  const nullValue = await run({ output: 'artifact' });
  assert.equal(nullValue.value, 'null');
  assert.equal((await read(nullValue.file.fileId)).text, 'null');
  const value = JSON.stringify({ big: 'ü'.repeat(100_000) });
  evaluate.mock.mockImplementationOnce(async () => ({ type: 'object', value }));
  const large = await run({});
  assert.equal(large.omitted, true);
  const head = await read(large.file.fileId);
  assert.ok(head.nextOffset > 0);
  assert.ok(large.file.bytes > 200_000);
  await call('browser_snapshot');
  await assert.rejects(run({ ref }), /cannot evaluate scripts on a referenced element/u);
});

test('evaluations retain typed descriptions alongside any available JSON value', async (t) => {
  const evaluate = async () => ({ type: 'object', subtype: 'map', description: 'Map(1)', value: '[["key","value"]]' });
  const { call, controller } = await controllerFixture(t, { devtools: { evaluate } }, { reviewActions: false });
  const receipt = await call('browser_evaluate', { expression: 'new Map()', output: 'artifact' });
  const file = await controller.call(owner, 'browser_artifact', {
    args: { action: 'read', fileId: receipt.file.fileId },
  });
  assert.deepEqual(JSON.parse(file.text), {
    type: 'object',
    subtype: 'map',
    description: 'Map(1)',
    value: [['key', 'value']],
  });
});

test('generated Map entries mask named secrets but preserve long numeric identifiers and inline results', async (t) => {
  const original = [
    ['password', 'fixture'],
    ['id', '4111111111111111'],
    ['count', 4111111111111111],
    [2, 'preserved'],
  ];
  const evaluate = async () => ({ type: 'object', subtype: 'map', value: JSON.stringify(original) });
  const { call, controller } = await controllerFixture(t, { devtools: { evaluate } }, { reviewActions: false });
  const inline = await call('browser_evaluate', { expression: 'fixture' });
  assert.deepEqual(JSON.parse(inline.value), original);
  const saved = await call('browser_evaluate', { expression: 'fixture', output: 'artifact' });
  const file = await controller.call(owner, 'browser_artifact', {
    args: { action: 'read', fileId: saved.file.fileId },
  });
  assert.deepEqual(JSON.parse(file.text).value, [['password', '[redacted]'], ...original.slice(1)]);
});
