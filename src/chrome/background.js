import { startBackground } from '../core/background.js';
import { createChromePorts } from './ports.js';

startBackground(createChromePorts(globalThis.browser ?? globalThis.chrome));
