import { startBackground } from '../core/background.js';
import { createChromePorts } from './ports.js';
import { createOffscreenDocument } from './offscreen/document.js';
import { createChromeModelRequests } from './offscreen/model-request.js';

const { indexedDB, crypto } = globalThis;
const api = globalThis.browser ?? globalThis.chrome;
const ensureOffscreen = createOffscreenDocument(api);
const ports = createChromePorts(api, { indexedDB, ensureOffscreen, pdfCrypto: crypto.subtle });
startBackground(Object.assign(ports, { requestModel: createChromeModelRequests(api.runtime, ensureOffscreen) }));
