// Large enough to read page text. A wider clip grows the GIF several times over, since its frames are not compressed.
export const gifEdge = 1280;

const ascii = (text) => new TextEncoder().encode(text);
const word = (integer) => [integer & 255, (integer >> 8) & 255];

function palette() {
  const entries = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    entries[i * 3] = Math.round((i >> 5) * 255 / 7);
    entries[i * 3 + 1] = Math.round(((i >> 2) & 7) * 255 / 7);
    entries[i * 3 + 2] = (i & 3) * 85;
  }
  return entries;
}

// Small clips use a fixed palette and periodic clear codes, which keep the LZW code width at nine bits.
function blocks(pixels) {
  const codes = [];
  let accumulator = 0;
  let bits = 0;
  const add = (code) => {
    accumulator |= code << bits;
    bits += 9;
    while (bits >= 8) {
      codes.push(accumulator & 255);
      accumulator >>= 8;
      bits -= 8;
    }
  };
  for (let i = 0; i < pixels.length; i += 4) {
    if ((i / 4) % 240 === 0) add(256);
    add((pixels[i] & 224) | ((pixels[i + 1] & 224) >> 3) | (pixels[i + 2] >> 6));
  }
  add(257);
  if (bits) codes.push(accumulator);
  const parts = [];
  for (let i = 0; i < codes.length; i += 255) {
    const block = codes.slice(i, i + 255);
    parts.push(Uint8Array.of(block.length, ...block));
  }
  parts.push(Uint8Array.of(0));
  return parts;
}

export function createGifEncoder(width, height) {
  const size = [...word(width), ...word(height)];
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > gifEdge || height > gifEdge) {
    throw new Error('GIF size is out of range.');
  }
  /** @type {BlobPart[]} */
  const parts = [
    ascii('GIF89a'), Uint8Array.of(...size, 247, 0, 0), palette(),
    Uint8Array.of(33, 255, 11), ascii('NETSCAPE2.0'), Uint8Array.of(3, 1, 0, 0, 0),
  ];
  let frames = 0;

  return {
    add(pixels, delay = 100) {
      // Frames are RGBA, 4 bytes per pixel, and play for 100 ms unless the capture says how long each was on screen.
      if (pixels.length !== width * height * 4) return;
      const duration = Math.max(1, Math.min(500, Math.round(delay)));
      parts.push(Uint8Array.of(33, 249, 4, 4, ...word(duration), 0, 0));
      // A blob per frame lets the browser move long clips out of the script heap.
      parts.push(Uint8Array.of(44, 0, 0, 0, 0, ...size, 0, 8), new Blob(blocks(pixels)));
      frames++;
    },
    finish() {
      return frames ? new Blob([...parts, Uint8Array.of(59)], { type: 'image/gif' }) : undefined;
    },
  };
}
