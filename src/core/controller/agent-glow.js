export function syncAgentGlow({ browser, tabs, hiddenGlow }, tabId) {
  const state = tabs.get(tabId);
  if (!state?.agent) return;
  const mode = hiddenGlow.has(tabId) ? 'hidden' : state.working ? 'active' : 'idle';
  return browser.setAgentGlow?.(tabId, mode);
}

export async function withAgentGlowActivity(context, { tabId, owner }, run) {
  const state = context.tabs.get(tabId);
  if (!state?.agent || state.owner !== owner) return run();
  state.working = true;
  void syncAgentGlow(context, tabId);
  try {
    return await run();
  } finally {
    state.working = false;
    void syncAgentGlow(context, tabId);
  }
}

export async function withAgentGlowHidden(context, tabId, capture) {
  if (!context.tabs.get(tabId)?.agent) return capture();
  const { hiddenGlow } = context;
  hiddenGlow.set(tabId, (hiddenGlow.get(tabId) ?? 0) + 1);
  try {
    await syncAgentGlow(context, tabId);
    return await capture();
  } finally {
    const remaining = hiddenGlow.get(tabId) - 1;
    if (remaining) hiddenGlow.set(tabId, remaining);
    else hiddenGlow.delete(tabId);
    void syncAgentGlow(context, tabId);
  }
}
