export function clipCaption(text) {
  // Collapse whitespace so line breaks in the caption do not distort the overlay layout.
  return text.replace(/\s+/gu, ' ').trim();
}

function point(sample, maxAge, frame) {
  if (!hasFinitePosition(sample) || !Number.isFinite(sample.ageMs) || !isPointInFrame(sample)
    || sample.ageMs < 0 || sample.ageMs > maxAge) return;
  return { x: frame.x + sample.x * frame.width, y: frame.y + sample.y * frame.height, ageMs: sample.ageMs };
}

function hasFinitePosition(sample) {
  return Number.isFinite(sample?.x) && Number.isFinite(sample.y);
}

function isPointInFrame({ x, y }) {
  return x >= 0 && x < 1 && y >= 0 && y < 1;
}

function elapsedLabel(ms) {
  const tenths = Math.max(0, Math.floor(ms / 100));
  const minutes = String(Math.floor(tenths / 600)).padStart(2, '0');
  const seconds = String(Math.floor((tenths % 600) / 10)).padStart(2, '0');
  return `${minutes}:${seconds}.${tenths % 10}`;
}

function wrapCaption(context, caption, maxWidth) {
  const lines = [];
  let line = '';
  for (const word of caption.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (line && lines.length < 2 && context.measureText(next).width > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  lines.push(line);
  return lines;
}

function drawDot(context, at, radius) {
  context.beginPath();
  context.arc(at.x, at.y, radius, 0, 2 * Math.PI);
  context.fillStyle = '#f7f7f0';
  context.fill();
  context.strokeStyle = '#14201e';
  context.lineWidth = Math.max(1.5, radius * 0.32);
  context.stroke();
}

function drawClick(context, at, radius) {
  const ring = radius * 2;
  context.beginPath();
  context.arc(at.x, at.y, ring, 0, 2 * Math.PI);
  context.strokeStyle = '#14201e';
  context.lineWidth = Math.max(2.5, radius * 0.55);
  context.stroke();
  context.strokeStyle = '#ffcd54';
  context.lineWidth = Math.max(1.5, radius * 0.29);
  context.stroke();
}

export function drawVisualOverlays(context, frame, { pointer, caption, elapsedMs }) {
  const position = point(pointer?.position, 1500, frame);
  const click = point(pointer?.click, 1800, frame);
  if (!position && !click && !caption) return;

  const longest = Math.max(frame.width, frame.height);
  const radius = Math.max(4, Math.min(18, longest * 0.014));
  context.save();
  try {
    context.globalCompositeOperation = 'source-over';
    context.beginPath();
    context.rect(frame.x, frame.y, frame.width, frame.height);
    context.clip();
    if (position) drawDot(context, position, radius);
    if (click) drawClick(context, click, radius);
    drawLabels(context, frame, { longest, click, caption, elapsedMs });
  } finally {
    context.restore();
  }
}

function drawLabels(context, frame, { longest, click, caption, elapsedMs }) {
  const fontSize = Math.min(Math.max(12, longest * 0.036), frame.width / 6, frame.height / 8);
  if (fontSize < 5) return;
  const margin = fontSize * 0.6;
  const pad = fontSize * 0.5;
  const maxWidth = frame.width - 2 * (margin + pad);
  const lineHeight = fontSize * 1.18;
  context.font = `600 ${fontSize}px system-ui, sans-serif`;
  context.textAlign = 'left';
  context.textBaseline = 'middle';

  if (click && Number.isFinite(elapsedMs)) {
    const text = elapsedLabel(elapsedMs - click.ageMs);
    const labelWidth = Math.min(maxWidth, context.measureText(text).width);
    const left = frame.x + frame.width - margin - labelWidth - 2 * pad;
    const top = frame.y + margin;
    context.fillStyle = '#14201e';
    context.fillRect(left, top, labelWidth + 2 * pad, lineHeight + pad);
    context.fillStyle = '#ffcd54';
    context.fillText(text, left + pad, top + (lineHeight + pad) / 2, labelWidth);
  }

  if (caption) {
    const lines = wrapCaption(context, caption, maxWidth);
    const captionWidth = Math.min(maxWidth, Math.max(...lines.map((line) => context.measureText(line).width)));
    const left = frame.x + margin;
    const top = frame.y + frame.height - margin - lines.length * lineHeight - pad;
    context.fillStyle = '#14201e';
    context.fillRect(left, top, captionWidth + 2 * pad, lines.length * lineHeight + pad);
    context.fillStyle = '#f7f7f0';
    lines.forEach((line, index) => {
      context.fillText(line, left + pad, top + pad / 2 + (index + 0.5) * lineHeight, captionWidth);
    });
  }
}
