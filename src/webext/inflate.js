// An error discards the output of the piece that caused it, so small pieces keep more of damaged data.
const pieceBytes = 1024;

/** Unpacks zlib data piece by piece. Damaged data throws after the pieces that come before the damage. */
export async function* inflate(bytes) {
  let at = 0;
  const packed = new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + pieceBytes));
      at += pieceBytes;
    },
  });
  const reader = packed.pipeThrough(new DecompressionStream('deflate')).getReader();
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) yield part.value;
  } finally {
    // The caller can stop early. After damage the stream is already closed, which makes this fail.
    await reader.cancel().catch(() => {});
  }
}
