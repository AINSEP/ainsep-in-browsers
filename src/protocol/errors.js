export const toolFailures = Object.freeze({
  staleRef: Object.freeze({ code: 'STALE_REF', retryable: true }),
  pageReadExpired: Object.freeze({ code: 'PAGE_READ_EXPIRED', retryable: true }),
  navigation: Object.freeze({ code: 'NAVIGATION_CHANGED', retryable: false }),
  noAccess: Object.freeze({ code: 'NO_ACCESS', retryable: false }),
  timeout: Object.freeze({ code: 'TIMEOUT', retryable: false }),
  tabClosed: Object.freeze({ code: 'TAB_CLOSED', retryable: false }),
  unsupportedCapability: Object.freeze({ code: 'UNSUPPORTED_CAPABILITY', retryable: false }),
  artifactNotFound: Object.freeze({ code: 'ARTIFACT_NOT_FOUND', retryable: false }),
  invalidCombination: Object.freeze({ code: 'INVALID_COMBINATION', retryable: false }),
  traceBusy: Object.freeze({ code: 'TRACE_BUSY', retryable: true }),
  developerSessionEnded: Object.freeze({ code: 'DEVELOPER_SESSION_ENDED', retryable: false }),
  requestNotFound: Object.freeze({ code: 'REQUEST_NOT_FOUND', retryable: false }),
  invalidPattern: Object.freeze({ code: 'INVALID_PATTERN', retryable: false }),
});

export class BrowserToolError extends Error {
  constructor(message, failure) {
    super(message);
    this.failure = failure;
  }
}

export function staleRefError() {
  return new BrowserToolError('Stale or unknown element reference. Take a fresh snapshot.', toolFailures.staleRef);
}

export function readToolFailure(value) {
  return Object.values(toolFailures).find(
    ({ code, retryable }) => value?.code === code && value.retryable === retryable,
  );
}

export function toolErrorFields(error) {
  const errorDetails = readToolFailure(error.failure);
  return { error: error.message, ...(errorDetails && { errorDetails }) };
}
