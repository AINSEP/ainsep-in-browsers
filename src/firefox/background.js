import { startBackground } from '../core/background.js';
import { createFirefoxPorts } from './ports.js';

const { clipboard } = navigator;
const { indexedDB, crypto } = globalThis;
startBackground(
  createFirefoxPorts(globalThis.browser ?? globalThis.chrome, { clipboard, indexedDB, pdfCrypto: crypto.subtle }),
);
