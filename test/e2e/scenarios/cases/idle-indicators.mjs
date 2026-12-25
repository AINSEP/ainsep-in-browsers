import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

const groupTitle = 'AINSEP · AINSEP agent scenarios · 1';

function readIndicators(panel, tabId) {
  return panel.evaluate(`(async () => {
    const api = globalThis.browser ?? globalThis.chrome;
    const [{ result }] = await api.scripting.executeScript({
      target: { tabId: ${tabId}, frameIds: [0] },
      func: () => {
        const marker = globalThis.__ainsepAgentGlow;
        const pill = marker?.overlay.querySelector('span');
        return {
          glow: Boolean(marker?.host.isConnected),
          pill: Boolean(pill && getComputedStyle(pill, '::after').content.includes('AINSEP is working here')),
        };
      },
    });
    const groups = Boolean(api.tabGroups && api.tabs.group && api.tabs.ungroup);
    const { groupId } = await api.tabs.get(${tabId});
    const group = groups && groupId >= 0 ? await api.tabGroups.get(groupId) : null;
    const labels = groups ? await api.tabGroups.query({ title: ${JSON.stringify(groupTitle)} }) : [];
    return { ...result, groups, group: group?.title ?? null, color: group?.color ?? null, groupCount: labels.length };
  })()`);
}

async function expectIndicators({ panel, waitFor }, tabId, active) {
  const expected = active ? 'active' : 'idle';
  return waitFor(async () => {
    const state = await readIndicators(panel, tabId);
    const grouped = active && state.groups;
    return (
      state.glow === active &&
      state.pill === active &&
      state.group === (grouped ? groupTitle : null) &&
      state.color === (grouped ? 'yellow' : null) &&
      state.groupCount === Number(grouped)
    );
  }, `the page glow, pill and tab group to be ${expected}`);
}

export const idleIndicators = {
  id: 'idle-indicators',
  title: 'Hide idle agent indicators, restore them on action, and release the tab on disconnect',
  browsers: ['chrome', 'firefox'],
  dpr: [1, 2],
  async run(session) {
    const { openFixture, mcp, panel, waitFor, browser, note } = session;
    const { tabId } = await openFixture();
    if (browser === 'chrome') assert.ok((await readIndicators(panel, tabId)).groups, 'Chrome must expose tab groups');
    const evaluate = () => mcp.call('browser_evaluate', { tabId, expression: 'document.title' });
    await assertOutcome(mcp, { name: 'browser_evaluate', args: { tabId, expression: 'document.title' } }, (result) =>
      assert.match(JSON.stringify(result), /AINSEP scenario fixture/),
    );
    await expectIndicators(session, tabId, true);
    await expectIndicators(session, tabId, false);
    assert.equal((await mcp.call('browser_list_tabs')).tabs[0]?.tabId, tabId, 'idle does not release the tab');
    assert.deepEqual(await evaluate(), {
      tabId,
      type: 'string',
      value: '"AINSEP scenario fixture"',
      untrustedPageContent: true,
    });
    await expectIndicators(session, tabId, true);
    await panel.evaluate(`(globalThis.browser ?? globalThis.chrome).tabs.update(${tabId}, { active: true })`);
    await waitFor(
      () => panel.evaluate("document.querySelector('#tab-badge').textContent.includes('AINSEP agent scenarios')"),
      'the opened tab to show as shared with the client',
    );
    mcp.close();
    await waitFor(
      () => panel.evaluate("document.querySelector('#agent-feed').childElementCount === 0"),
      'the disconnected client to leave the sidebar',
    );
    await expectIndicators(session, tabId, false);
    await waitFor(
      () => panel.evaluate("document.querySelector('#tab-badge').textContent === 'Unshared'"),
      'the sidebar to show the disconnected tab as unshared',
    );
    const retained = await panel.evaluate(
      `(globalThis.browser ?? globalThis.chrome).tabs.get(${tabId}).then(tab => tab.id)`,
    );
    assert.equal(retained, tabId, 'cleanup never closes the tab');
    note('Verified idle and resumed indicators, normal MCP disconnection, and that the released tab stayed open.');
  },
};
