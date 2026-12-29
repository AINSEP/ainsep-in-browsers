import { openFont } from './fonts.js';
import { createReader, readValue, skipImage } from './syntax.js';

const identity = [1, 0, 0, 1, 0, 0];
// A form can contain itself in a damaged file. Real files nest only a few levels.
const deepest = 32;
/** Stands for characters whose text the file does not tell. */
export const unknownMark = '\ufffd';

/**
 * Combines two matrices. Each holds six numbers: two for each axis and two for the position.
 * @param {number[]} first
 * @param {number[]} second
 */
function multiply([a, b, c, d, e, f], [g, h, i, j, k, l]) {
  return [a * g + b * i, a * h + b * j, c * g + d * i, c * h + d * j, e * g + f * i + k, e * h + f * j + l];
}

const move = (x, y) => [1, 0, 0, 1, x, y];

function matrixOf(values) {
  return values.length === identity.length && values.every((value) => typeof value === 'number') ? values : identity;
}

/**
 * Runs page content and reports drawn images and text pieces in drawing order. Each text piece has its height,
 * the places where it starts and ends, and the direction of its line.
 */
export async function readPieces(file, source, resources) {
  const result = { pieces: [], images: false };
  const context = { file, result, fonts: new Map(), depth: 0 };
  await run(context, { source, resources, matrix: identity });
  return result;
}

async function run(context, { source, resources, matrix }) {
  const drawing = {
    pieces: context.result.pieces,
    work: context.file.work,
    // Text settings belong to the graphics state, so q and Q save and restore them with the matrix.
    state: { matrix, size: 0, character: 0, word: 0, stretch: 1, leading: 0, rise: 0 },
    saved: [],
    line: identity,
    text: identity,
  };
  const reader = createReader(source);
  let inlineImage = false;
  const loading = {
    Tf: async ([name, size]) => {
      const font = context.file.get(context.file.get(resources, '/Font'), name);
      if (!context.fonts.has(font)) context.fonts.set(font, await openFont(context.file, font));
      Object.assign(drawing.state, { font: context.fonts.get(font), size });
    },
    Do: ([name]) => drawObject(context, { name, resources, matrix: drawing.state.matrix }),
    BI: () => {
      inlineImage = true;
    },
    ID: () => {
      const ended = skipImage(reader);
      if (inlineImage && ended) context.result.images = true;
      inlineImage = false;
    },
  };
  let operands = [];
  for (let value = readValue(reader); value !== undefined; value = readValue(reader)) {
    if (value.op) {
      drawing.work.check();
      operators[value.op]?.(drawing, operands);
      await loading[value.op]?.(operands);
      operands = [];
    } else {
      operands.push(value);
    }
  }
}

async function drawObject(context, { name, resources, matrix }) {
  const { file, depth, result } = context;
  const form = file.get(file.get(resources, '/XObject'), name);
  const subtype = file.get(form?.dictionary, '/Subtype');
  if (subtype === '/Image') result.images = true;
  if (depth === deepest || subtype !== '/Form') return;
  const inner = {
    source: await file.content(form),
    resources: file.get(form.dictionary, '/Resources') ?? resources,
    matrix: multiply(matrixOf(file.list(form.dictionary.get('/Matrix'))), matrix),
  };
  await run({ ...context, depth: depth + 1 }, inner);
}

function startLine(drawing, matrix) {
  drawing.line = matrix;
  drawing.text = matrix;
}

const nextLine = (drawing, x, y) => startLine(drawing, multiply(move(x, y), drawing.line));
const nextLeading = (drawing) => nextLine(drawing, 0, -drawing.state.leading);

function advance(drawing, distance) {
  drawing.text = multiply(move(distance * drawing.state.stretch, 0), drawing.text);
}

function show(drawing, value) {
  const { state, pieces, work } = drawing;
  if (value?.bytes === undefined) return;
  if (!state.font) {
    work.problems.add('characters');
    return;
  }
  const start = place(drawing);
  let text = '';
  for (const glyph of state.font.read(value.bytes)) {
    if (glyph.text === undefined) work.problems.add('characters');
    const shown = glyph.text ?? unknownMark;
    work.spend(shown.length);
    text += shown;
    advance(drawing, glyph.width * state.size + state.character + (glyph.space ? state.word : 0));
  }
  if (text) pieces.push({ text, ...start, end: place(drawing).start });
}

function place({ state, text }) {
  const [a, b, c, d, x, y] = multiply(multiply(move(0, state.rise), text), state.matrix);
  const length = Math.hypot(a, b);
  return {
    start: { x, y },
    height: Math.hypot(c, d) * Math.abs(state.size),
    direction: { x: a / length, y: b / length },
  };
}

const setting =
  (name) =>
  ({ state }, [value]) => {
    state[name] = value;
  };

// The operators that draw text or move it. Lines, colors and pictures do not matter here.
const operators = {
  q: ({ saved, state }) => saved.push({ ...state }),
  Q: (drawing) => {
    drawing.state = drawing.saved.pop() ?? drawing.state;
  },
  cm: ({ state }, values) => {
    state.matrix = multiply(matrixOf(values), state.matrix);
  },
  BT: (drawing) => startLine(drawing, identity),
  Tm: (drawing, values) => startLine(drawing, matrixOf(values)),
  Td: (drawing, [x, y]) => nextLine(drawing, x, y),
  TD: (drawing, [x, y]) => {
    drawing.state.leading = -y;
    nextLine(drawing, x, y);
  },
  'T*': nextLeading,
  Tc: setting('character'),
  Tw: setting('word'),
  Tz: ({ state }, [percent]) => {
    state.stretch = percent / 100;
  },
  TL: setting('leading'),
  Ts: setting('rise'),
  Tj: (drawing, [value]) => show(drawing, value),
  TJ: (drawing, [values]) => {
    if (!Array.isArray(values)) return;
    for (const value of values) {
      // A number moves back by thousandths of the font size.
      if (typeof value === 'number') advance(drawing, (-value / 1000) * drawing.state.size);
      else show(drawing, value);
    }
  },
  "'": (drawing, [value]) => {
    nextLeading(drawing);
    show(drawing, value);
  },
  '"': (drawing, [word, character, value]) => {
    Object.assign(drawing.state, { word, character });
    nextLeading(drawing);
    show(drawing, value);
  },
};
