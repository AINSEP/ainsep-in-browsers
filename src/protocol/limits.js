// Give each operation time for browser replies while still recovering from a stalled companion.
export const callWorkUnitMs = 110_000;
// JavaScript timers above the signed 32-bit delay range can fire immediately. Schedule long waits in chunks.
export const maxTimerDelayMs = 2 ** 31 - 1;
// A very large PDF takes minutes to arrive and to read, on top of the ordinary call time.
export const pdfFetchMs = 240_000;
export const pdfReadMs = 360_000;
// A held button must be released, and its result returned, before the call runs out of time.
export const maxHoldMs = callWorkUnitMs - 20_000;
// The largest result of one batch step that is returned inline. A larger one is kept as a file.
export const maxCompoundReceiptBytes = 128 * 1024;
// All inline step results of a batch together. A reply carries them twice and must fit the 1 MiB message.
export const maxBatchReceiptBytes = 320 * 1024;
// Room that each later step still has once a batch has used up the shared room.
export const minCompoundReceiptBytes = 2 * 1024;

// A drag must travel far enough to distinguish it from a click with slight pointer movement.
export const minNativeDragDistance = 10;

// Allow a quiet inbox to sleep between requests while staying within typical MCP client call deadlines.
export const defaultInboxWaitMs = 15_000;

// Cap in-flight calls per endpoint so a stalled browser cannot grow pending maps and timers without bound.
export const maxPendingCalls = 12;
