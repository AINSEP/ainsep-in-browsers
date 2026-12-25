// Each canvas pixel contains its red, green, blue and alpha bytes in that order.
const channels = 4;

function excludedPixels(width, height, rectangles) {
  const excluded = new Uint8Array(width * height);
  for (const { x, y, width: length, height: rows } of rectangles) {
    const left = Math.max(0, Math.floor(x));
    const right = Math.min(width, Math.ceil(x + length));
    const top = Math.max(0, Math.floor(y));
    const bottom = Math.min(height, Math.ceil(y + rows));
    if (right <= left) continue;
    for (let row = top; row < bottom; row++) excluded.fill(1, row * width + left, row * width + right);
  }
  return excluded;
}

function different(first, second, { offset, threshold }) {
  for (let channel = 0; channel < channels; channel++) {
    const index = offset + channel;
    if (Math.abs(first[index] - second[index]) > threshold) return true;
  }
  return false;
}

export function comparePixels(first, second, { width, height, threshold = 0, ignore = [], mark }) {
  if (first.length !== width * height * channels || first.length !== second.length) {
    throw new Error('The pixel buffers do not match the image geometry.');
  }
  const excluded = ignore.length ? excludedPixels(width, height, ignore) : undefined;
  let comparedPixels = 0;
  let differentPixels = 0;
  const bounds = { left: width, top: height, right: 0, bottom: 0 };
  for (let pixel = 0; pixel < width * height; pixel++) {
    if (excluded?.[pixel]) continue;
    comparedPixels++;
    const offset = pixel * channels;
    if (!different(first, second, { offset, threshold })) continue;
    differentPixels++;
    const x = pixel % width;
    const y = Math.floor(pixel / width);
    grow(bounds, x, y);
    mark?.(x, y, offset);
  }
  return comparisonResult({ comparedPixels, differentPixels, bounds });
}

function comparisonResult({ comparedPixels, differentPixels, bounds }) {
  return {
    equal: differentPixels === 0,
    comparedPixels,
    differentPixels,
    differentRatio: comparedPixels ? differentPixels / comparedPixels : 0,
    ...(differentPixels && { bounds: rectangle(bounds) }),
  };
}

function grow(bounds, x, y) {
  bounds.left = Math.min(bounds.left, x);
  bounds.top = Math.min(bounds.top, y);
  bounds.right = Math.max(bounds.right, x + 1);
  bounds.bottom = Math.max(bounds.bottom, y + 1);
}

function rectangle({ left, top, right, bottom }) {
  return { x: left, y: top, width: right - left, height: bottom - top };
}

// Group nearby changes into blocks large enough to see in a small screenshot preview.
const tileSize = 16;

export function changedTiles({ width, height }) {
  const columns = Math.ceil(width / tileSize);
  const active = new Set();
  return {
    mark(x, y) {
      active.add(Math.floor(y / tileSize) * columns + Math.floor(x / tileSize));
    },
    regions() {
      const regions = [];
      for (const index of active) {
        const bounds = groupTiles(active, index, columns);
        const { x, y, width: span, height: rows } = rectangle(bounds);
        regions.push({
          x: x * tileSize,
          y: y * tileSize,
          width: Math.min(span * tileSize, width - x * tileSize),
          height: Math.min(rows * tileSize, height - y * tileSize),
        });
      }
      return regions;
    },
  };
}

function neighbors(index, x, columns) {
  const adjacent = [index - columns, index + columns];
  if (x) adjacent.push(index - 1);
  if (x + 1 < columns) adjacent.push(index + 1);
  return adjacent;
}

function groupTiles(active, index, columns) {
  const stack = [index];
  active.delete(index);
  const bounds = { left: Infinity, top: Infinity, right: 0, bottom: 0 };
  while (stack.length) {
    const current = stack.pop();
    const x = current % columns;
    grow(bounds, x, Math.floor(current / columns));
    for (const other of neighbors(current, x, columns)) if (active.delete(other)) stack.push(other);
  }
  return bounds;
}
