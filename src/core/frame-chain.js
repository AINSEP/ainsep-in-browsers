export function frameChain(frames, documentId) {
  const byId = new Map(
    frames.filter((frame) => frame.documentLifecycle === 'active').map((frame) => [frame.frameId, frame]),
  );
  const first = frames.find((frame) => frame.documentId === documentId);
  const result = [];
  for (let frame = first; frame && result.length < 10; frame = byId.get(frame.parentFrameId)) {
    if (frame !== byId.get(frame.frameId)) break;
    result.push(frame);
    if (frame.frameId === 0) return result;
    if (frame.parentDocumentId && byId.get(frame.parentFrameId)?.documentId !== frame.parentDocumentId) break;
  }
  return [];
}
