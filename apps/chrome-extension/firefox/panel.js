import { startPanel } from '../lib/panel-core.js';

startPanel({
  api: globalThis.browser ?? globalThis.chrome,
  platform: 'firefox',
  window,
});
