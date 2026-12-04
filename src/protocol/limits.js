// Stage sidebar data in memory per shared tab. The companion streams local-file contents separately.
export const maxAttachmentBytes = 6 * 1024 * 1024;
// Give each operation time for browser replies while still recovering from a stalled companion.
export const callWorkUnitMs = 110_000;
// Keep a large snapshot or other individual result from crowding out the rest of the batch receipts.
export const maxCompoundReceiptBytes = 1_100;

// Cap native input at a viewport coordinate large enough for high-resolution displays in CSS pixels.
export const maxNativePointerCoordinate = 16_384;
// A drag must travel far enough to distinguish it from a click with slight pointer movement.
export const minNativeDragDistance = 10;
