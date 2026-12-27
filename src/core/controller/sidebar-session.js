import { clearHandoffAlert } from '../alerts.js';
import { setTaskPaused, share } from './sessions.js';

export function sidebarCheckpoint({ tabs, taskPauses }, owner) {
  const grants = [...tabs].flatMap(([tabId, state]) => {
    if (state.owner !== owner) return [];
    const { origin, refs, files, handoff } = state;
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
        files: [...files],
        handoff,
      },
    ];
  });
  return { grants, paused: taskPauses.has(owner) };
}

export async function restoreSidebar(context, owner, { grants, paused }) {
  if (paused) await setTaskPaused(context, owner, true);
  await Promise.all(
    grants.map(async (grant) => {
      const { tabId, origin, refs, files, handoff } = grant;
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
      state.files = new Map(files);
      if (handoff) {
        state.handoff = handoff;
        state.handoffWait = Promise.withResolvers();
        // The alert from before the background script stopped is still on the desktop.
        void clearHandoffAlert(context, { tabId, handoffWait: state.handoffWait });
      }
    }),
  );
}
