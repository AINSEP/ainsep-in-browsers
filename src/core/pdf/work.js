/** Real documents stay far below these limits. A file that is made to exhaust the browser does not. */
export const pdfLimits = { fileBytes: 50_000_000, pages: 1000, contentBytes: 100_000_000, milliseconds: 20_000 };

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
