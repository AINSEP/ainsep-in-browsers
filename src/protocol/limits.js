// Bound assembled attachment data in memory because each transport chunk fits the frame but the file spans many chunks.
export const maxAttachmentBytes = 6 * 1024 * 1024;
// Give each operation time for browser replies while still recovering from a stalled companion.
export const callWorkUnitMs = 110_000;
// JavaScript timers above the signed 32-bit delay range can fire immediately. Schedule long waits in chunks.
export const maxTimerDelayMs = 2 ** 31 - 1;
// A held button must be released, and its result returned, before the call runs out of time.
export const maxHoldMs = callWorkUnitMs - 20_000;
// Keep a large snapshot or other individual result from crowding out the rest of the batch receipts.
export const maxCompoundReceiptBytes = 1_100;

// A drag must travel far enough to distinguish it from a click with slight pointer movement.
export const minNativeDragDistance = 10;

// Allow a quiet inbox to sleep between requests while staying within typical MCP client call deadlines.
export const defaultInboxWaitMs = 15_000;

// Cap in-flight calls per endpoint so a stalled browser cannot grow pending maps and timers without bound.
export const maxPendingCalls = 12;
