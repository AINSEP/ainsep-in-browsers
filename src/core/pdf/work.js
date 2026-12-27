import { pdfReadMs } from '../../protocol/limits.js';

/**
 * The file is held as one string, and the engine's longest string has about 536 million characters. The other limits
 * only end the reading of a file that is made to exhaust the browser.
 */
export const pdfLimits = {
  fileBytes: 500_000_000,
  // High enough for any real document; they only stop a damaged file from using all the memory.
  pages: 100_000,
  // Unpacked content is several times the size of the file that holds it.
  contentBytes: 4_000_000_000,
  milliseconds: pdfReadMs,
};

/** Ends the reading of a file. Its message completes the sentence that starts with the pages read so far. */
export class PdfLimitError extends Error {}

/**
 * Counts what the reading of one file costs, and collects why parts of it could not be read.
 * @param {{ inflate: (bytes: Uint8Array) => AsyncIterable<Uint8Array>, now: () => number, signal?: AbortSignal }} tools
 */
export function createWork({ inflate, now, signal }, { contentBytes, milliseconds }) {
  const deadline = now() + milliseconds;
  let left = contentBytes;

  function check() {
    signal?.throwIfAborted();
    // A million bytes make one megabyte, and a thousand milliseconds one second.
    if (left < 0) throw new PdfLimitError(`its content is larger than ${contentBytes / 1e6} MB`);
    if (now() >= deadline) throw new PdfLimitError(`reading it takes longer than ${milliseconds / 1000} seconds`);
  }

  function spend(amount) {
    left -= amount;
    check();
  }

  return { inflate, check, spend, problems: new Set() };
}
