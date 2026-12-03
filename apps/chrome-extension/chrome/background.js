import { startBackground } from '../lib/background-core.js';
import { createChromePorts } from './ports.js';

startBackground(createChromePorts(globalThis.browser ?? globalThis.chrome));
