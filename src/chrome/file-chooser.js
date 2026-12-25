// The debugger tags the input that a chooser belongs to so that the page operation fills exactly that one.
const chooserAttribute = 'data-ainsep-file-chooser';
// Chrome lets a click open a chooser for five seconds, the lifetime of its transient user activation.
const activationMs = 5_000;
const notOpened =
  'Chrome clicked the control, but it opened no file chooser that this tool can fill. Inspect the page before retrying.';
const separateProcess =
  'Chrome runs this embedded frame in a separate process, where its file chooser cannot be intercepted. Upload to the file input directly.';

export async function quietly(run) {
  try {
    await run();
  } catch {
    // The debugger or the document may be gone before a cleanup command.
  }
}

function* framesOf({ frame, childFrames = [] }) {
  yield frame;
  for (const child of childFrames) yield* framesOf(child);
}

/** Lists the frames whose choosers may receive the files: the main document's, or those of child frames at the target origin. */
export async function chooserFrames(session, { childFrame, origin }) {
  const { frameTree } = await session.send('Page.getFrameTree');
  if (!childFrame) return new Set([frameTree.frame.id]);
  const [, ...children] = framesOf(frameTree);
  const shared = children.filter(({ securityOrigin }) => securityOrigin === origin);
  // Chrome leaves a frame in another process out of this tree. A click there would open the native picker.
  if (!shared.length) throw new Error(separateProcess);
  return new Set(shared.map(({ id }) => id));
}

/** Collects the choosers that a tab opens, from before the click until its activation expires. */
export function watchFileChooser(events, { tabId, signal }) {
  const choosers = [];
  let ended = false;
  /** @type {(value?: unknown) => void} */
  let wake = () => {};
  const opened = (source, method, params) => {
    if (source.tabId !== tabId || source.sessionId || method !== 'Page.fileChooserOpened') return;
    choosers.push(params);
    wake();
  };
  const end = () => {
    ended = true;
    wake();
  };
  events.addListener(opened);
  // Aborting the lease must also release the wait.
  signal?.addEventListener('abort', end, { once: true });
  return {
    end,
    async next() {
      if (!choosers.length && !ended) {
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
      return choosers.shift();
    },
    close() {
      events.removeListener(opened);
      signal?.removeEventListener('abort', end);
    },
  };
}

async function tagInput(session, backendNodeId, token) {
  try {
    const { nodeIds } = await session.send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [backendNodeId] });
    const [nodeId] = nodeIds;
    await session.send('DOM.setAttributeValue', { nodeId, name: chooserAttribute, value: token });
    return nodeId;
  } catch {
    // The page may have discarded the input that opened this chooser.
  }
}

async function fillChooserInput(session, { root, backendNodeId, childFrame, setFiles }) {
  const token = crypto.randomUUID();
  const nodeId = await tagInput(session, backendNodeId, token);
  if (!nodeId) return;
  const receipt = await setFiles({ token });
  if (!receipt.unclaimed) return receipt;
  if (childFrame) return;
  // Pages often click an input that they never insert, which the page operation cannot reach. Insert it for
  // that operation, which takes it out again before it sets the files.
  const body = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'body' });
  await session.send('DOM.moveTo', { nodeId, targetNodeId: body.nodeId });
  const attached = await setFiles({ token, detached: true });
  if (!attached.unclaimed) return attached;
}

async function fillFirstChooser(session, chooser, { frames, childFrame, setFiles }) {
  // Chrome assigns the node IDs that its DOM commands use only after a client requests the document.
  const { root } = await session.send('DOM.getDocument', { depth: 0 });
  for (;;) {
    const opened = await chooser.next();
    session.check();
    if (!opened) throw new Error(notOpened);
    // showOpenFilePicker reports a chooser without an input, and other frames are not the approved target.
    if (!opened.backendNodeId || !frames.has(opened.frameId)) continue;
    const { backendNodeId } = opened;
    const receipt = await fillChooserInput(session, { root, backendNodeId, childFrame, setFiles });
    if (receipt) return receipt;
  }
}

/** Sets files on the input behind the first chooser that a click opened in one of the target frames. */
export async function fillClickedChooser(session, chooser, { enableDom, frames, childFrame, setFiles }) {
  const timer = setTimeout(chooser.end, activationMs);
  try {
    await enableDom();
    return await fillFirstChooser(session, chooser, { frames, childFrame, setFiles });
  } finally {
    clearTimeout(timer);
  }
}
