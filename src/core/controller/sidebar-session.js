import { setTaskPaused, share } from './sessions.js';

export function sidebarCheckpoint({ tabs, taskPauses }, owner) {
  const grants = [...tabs].flatMap(([tabId, state]) => {
    if (state.owner !== owner) return [];
    const { origin, refs, embeds, files, handoff } = state;
    const popups = [...state.popups];
    const downloadIds = [...state.downloadIds];
    return [
      {
        tabId,
        origin,
        popups,
        downloadIds,
        committedUrl: state.committedUrl,
        refs: [...refs],
        embeds: [...embeds],
        files: [...files],
        handoff,
      },
    ];
  });
  return { grants, paused: taskPauses.has(owner) };
}

export async function restoreSidebar(context, owner, { grants, paused }) {
  if (paused) setTaskPaused(context, owner, true);
  await Promise.all(
    grants.map(async (grant) => {
      const { tabId, origin, refs, embeds, files, handoff } = grant;
      try {
        // Reuse the share path to recheck host access, the tab's origin and competing owners after wakeup.
        await share(context, { tabId, origin, owner, panel: owner });
      } catch {
        return;
      }
      const state = context.tabs.get(tabId);
      if (state?.owner !== owner) return;
      state.popups = new Set(grant.popups);
      state.downloadIds = new Set(grant.downloadIds);
      state.committedUrl = grant.committedUrl ?? state.committedUrl;
      state.refs = new Map(refs);
      state.embeds = new Map(embeds);
      state.files = new Map(files);
      if (handoff) {
        state.handoff = handoff;
        state.handoffWait = Promise.withResolvers();
      }
    }),
  );
}
