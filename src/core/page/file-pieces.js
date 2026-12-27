// Runs in the target document's isolated world. Large files wait here in pieces for the operation that attaches them.
export function stageFilePiece({ index, piece, data }) {
  const key = Symbol.for('ainsep-file-pieces');
  if (index === 0 && piece === 0) globalThis[key] = [];
  (globalThis[key][index] ??= []).push(data);
  return { staged: true };
}
