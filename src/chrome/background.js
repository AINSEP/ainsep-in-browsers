import { startBackground } from '../core/background.js';
import { createChromePorts } from './ports.js';

const { indexedDB } = globalThis;
startBackground(createChromePorts(globalThis.browser ?? globalThis.chrome, { indexedDB }));
