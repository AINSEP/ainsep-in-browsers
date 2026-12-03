import { isMain, main } from '../../src/companion/ainsep.mjs';

export { main };

if (isMain(import.meta.url)) await main();
