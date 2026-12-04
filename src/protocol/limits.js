export const maxAttachmentBytes = 6 * 1024 * 1024;
export const approvalOpportunityMs = 110_000;
export const maxApprovalOpportunities = 6;
export const maxCompoundReceiptBytes = 1_100;

// Cap native input at a viewport coordinate large enough for high-resolution displays in CSS pixels.
export const maxNativePointerCoordinate = 16_384;
// A drag must travel far enough to distinguish it from a click with slight pointer movement.
export const minNativeDragDistance = 10;
