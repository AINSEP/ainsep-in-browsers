/**
 * An extension message channel. A native disconnect can carry the browser's
 * error message. Read it inside the WebExtension disconnect callback.
 *
 * @typedef {object} Channel
 * @property {(message: object) => void} post
 * @property {(listener: (message: object) => void) => void} onMessage
 * @property {(listener: (error?: string) => void) => void} onClose
 * @property {() => void} disconnect
 */

/**
 * @typedef {object} StorageArea
 * @property {(key: string | string[]) => Promise<object>} get
 * @property {(items: object) => Promise<void>} set
 * @property {(listener: (changed: object) => void) => () => void} [watch]
 */

/**
 * Durable storage out of reach of content scripts, which `local` is not. It reads one key at a time.
 * @typedef {{ get: (key: string) => Promise<object>, set: StorageArea['set'] }} TrustedArea
 */

/**
 * @typedef {{ otherTypes: RegExp, startBytes: number, start: (bytes: Uint8Array) => boolean }} FileKind
 *   The content types that a wanted file never has, and a check of its first bytes.
 */

/**
 * @typedef {object} Browser
 * @property {(tabId: number) => Promise<object>} tab
 * @property {() => Promise<object[]>} openTabs Every tab in every window of this profile, not only the shared ones.
 * @property {(windowId?: number) => Promise<object | undefined>} activeTab
 * @property {(windowId: number) => Promise<{ mimeType: string, data: string }>} captureVisiblePicture Capture a visible tab after the browser grants access from a user gesture.
 * @property {(tab: object) => string | undefined} [tabIcon] Return a browser-supplied icon that requires no network request.
 * @property {(tabId: number) => Promise<object[] | null>} frames
 * @property {(tabId: number) => {read: () => {pending: number, streams: number, changedAt: number}, stop: () => void}} observeNetwork
 *   Count requests the page may still be waiting for as pending, and sockets, event streams and long polls as streams.
 * @property {(url: URL) => Promise<boolean>} hasAccess
 * @property {(tabId: number, url: string) => Promise<object>} navigate
 * @property {(tabId: number) => Promise<void>} goBack
 * @property {(tabId: number) => Promise<void>} goForward
 * @property {(tabId: number) => Promise<void>} reload
 * @property {(url: string, opener: object) => Promise<object>} openTab
 * @property {(url: string, windowId?: number) => Promise<object>} openBackgroundTab
 * @property {(tabId: number) => Promise<object>} focusTab
 * @property {(tabId: number) => Promise<object>} activateTab Select a tab within its window without focusing the window.
 * @property {(tabId: number) => Promise<void>} closeTab Close a tab. The last one in a browser window leaves an empty tab.
 * @property {(tabId: number) => { observed: Promise<void>, close: () => void }} [watchDeparture] Observe a tab closing or starting a top-level navigation.
 * @property {() => Promise<void>} clearOrphanedTabGroups
 * @property {(tabId: number) => Promise<void>} followTabAddress Record a grouped tab's new address for restart cleanup.
 * @property {() => Promise<void>} injectContextPointers Add the context menu target listener to already open web pages.
 * @property {(tab: object, owner: string, title: string) => Promise<boolean>} groupTab
 * @property {(owner: string, title: string) => Promise<{ groupingAvailable: boolean, updatedGroups: number }>} renameAgentGroups
 * @property {(tabId: number) => Promise<void>} ungroupTab
 * @property {(tabId: number, state: 'off' | 'hidden' | 'idle' | 'active') => Promise<void>} setAgentGlow
 * @property {(tabId: number, documentId: string, operation: object) => Promise<object>} runInPage Run a page operation,
 *   such as a snapshot or an accessibility tree read, in one exact document. A tree refresh can start at the earlier page offset.
 * @property {(scope: object, operation: object) => Promise<object>} [readAccessibilityTree] Read the engine accessibility tree in one exact document.
 * @property {(tabId: number, targets: object[], operation: object) => Promise<object[]>} runInFrames Observe permitted documents.
 * @property {(tabId: number, documentId: string, operation: object) => Promise<object>} fillField Fill a control in one exact document.
 * @property {(tabId: number, documentId: string, operation: object) => Promise<object>} frameGeometry
 * @property {Function} evaluateElement Runs a requested function on an exact element handoff.
 * @property {Function} pageOperation Runs a cancellable operation in the exact document’s main world.
 * @property {(tabId: number, documentId: string, operation: object) => Promise<object>} pageText
 * @property {(url: string, options: { maxBytes: number, accepts: FileKind, signal?: AbortSignal }) => Promise<Uint8Array>} readFile Fetch the file that a tab shows.
 *   Fails for one of the other types. Stops soon after maxBytes, or after startBytes if the start is not accepted.
 * @property {SubtleCrypto} [pdfCrypto] Browser cryptography for PDFs that accept an empty password.
 * @property {(bytes: Uint8Array) => AsyncIterable<Uint8Array>} inflate Unpack zlib data. Damaged data throws after the part before the damage.
 * @property {(tabId: number, size: { width: number, height: number }) => Promise<{ width: number, height: number }>} resizeWindow
 */

/**
 * Developer tools on the shared page. Detailed network reads include all origins observed on the tracked tab.
 * @typedef {object} DevTools
 * @property {(target: object) => Promise<object>} evaluate Run a requested script in the page's main world.
 * @property {Function} [siteTools] Uses the native document tool discovery and invocation APIs.
 * @property {Function} [evaluateElement] Runs a page function with a validated referenced element.
 * @property {(target: object) => Promise<object>} startLog Start recording console messages and network requests.
 * @property {(target: object) => Promise<() => unknown>} [openNetworkRoutes] Start intercepting requests for the grant.
 * @property {(tabId: number) => ReturnType<typeof import('./network-routes.js').createRouteRules>} [networkRoutes] Manage installed request rules.
 * @property {(tabId: number, query: object) => Promise<object[]>} networkRecords Read full retained request records.
 * @property {(tabId: number) => ReturnType<typeof import('./console-feed.js').createConsoleFeed>} [consoleFeed] Subscribe to retained console entries.
 * @property {(tabId: number) => Promise<object>} [startWorkerLog] Observe associated service workers for a tracked tab.
 * @property {(target: object) => Promise<{value: object, dispose: () => Promise<void>}>} [openLogpoints] Start non-pausing script observations for the tab.
 * @property {(tabId: number) => object} [logpoints] Manage installed script logpoints.
 * @property {(tabId: number, query: object) => object | Promise<object>} readLog Read recorded console or network entries.
 * @property {(tabId: number) => Promise<void>} stopLog Stop recording and forget the entries.
 * @property {(tabId: number) => boolean} tracking Whether the tab is being recorded.
 * @property {(event: {tabId: number, frameId: number}) => void} [navigationCommitted] Route a commit to a live log.
 */

/**
 * The background and sidebar receive the same port profile. Optional members
 * supply engine-specific operations. The background owns the dialog and
 * recording instances and the listeners that observe their lifetimes.
 *
 * @typedef {string | {key: string, values?: import('./sidebar-language.js').MessageValues, suffix?: string}} NotificationText
 */

/**
 * @typedef {object} Ports
 * @property {Browser} browser
 * @property {import('./model-request.js').RequestModel} [requestModel]
 * @property {{ download: Function, saveGenerated: ReturnType<typeof import('./file-export.js').createFileExports>['save'], readDownload: (downloadId: number) => Promise<object>, watchStartedDownload?: Function, onStartedDownload?: Function, findStartedDownloads?: Function, exportPdf?: Function }} files
 * @property {{ read: () => Promise<string>, write: (text: string) => Promise<void> }} clipboard The computer's clipboard text.
 * @property {{ connect: (host: string) => Channel }} nativeChannel
 * @property {{ connect: () => Channel }} panelChannel
 * @property {{ local: StorageArea & { remove: (key: string) => Promise<void> }, session: StorageArea, trusted: TrustedArea }} storage
 * @property {{search: (options: object) => Promise<object>}} [library] Search visited pages and bookmarked addresses.
 * @property {(scope: object, operation: object) => Promise<object>} [siteStorage] Read or change the selected document's web application data.
 * @property {{ create: Function, get: Function, clear: Function }} alarms
 * @property {{ request: (request: object) => Promise<boolean> }} permissions
 * @property {{ allowed: () => Promise<boolean>, permission?: () => Promise<string | undefined>, show: (title: NotificationText, message: NotificationText, id?: string) => Promise<boolean>, clear: (id: string) => Promise<void> }} notifications
 *   Desktop alerts. Show returns false when desktop alerts are off or unavailable. An alert with a used ID replaces the earlier one.
 * @property {{ installActionBehavior: Function, openSidebar?: (windowId: number) => Promise<void>, openAlertSidebar?: (windowId?: number) => Promise<void>, currentWindow: Function, version: () => string, setBadge: Function, setBadgeColor: Function }} ui
 * @property {{ update: (agents: {id: string, label: string}[]) => Promise<void>, attach: (receive: Function) => void }} [shareMenu]
 * @property {Record<string, Function> & {onPopupOpened: (listen: (target: {openerTabId: number, tabId: number}) => void) => void}} events
 * @property {{ nativeHostName: string, tools: () => object[], validateCall: Function, toolFailures: typeof import('../protocol/errors.js').toolFailures }} capabilities
 * @property {string} label
 * @property {{ pointer: Function, beginPointer?: Function, enterTarget?: Function, keyboard: Function, keys?: Function, insertText?: Function, typeText?: Function, wheel?: Function, upload?: Function }} [nativeInput]
 * @property {{ screenshot: Function, open: Function, compareFiles?: Function, compareView?: Function, fitFile?: Function }} [capture]
 * @property {(notify: Function, options: object) => DialogTracker} [dialogs]
 * @property {Function} [diagnostics]
 * @property {{metrics: Function, open: Function, navigationCommitted: Function, receive: Function}} [performance]
 * @property {Function} [engineTrace]
 * @property {{current: Function, open: Function}} [authenticators] Manage ephemeral virtual WebAuthn devices.
 * @property {{current: Function, open: Function}} [emulation] Change tab-scoped browser environment settings.
 * @property {DevTools} [devtools]
 * @property {{ create: Function, observePointer: Function, encode: { start: Function, add: Function, finish: Function, discard: Function, export: Function } }} [recording]
 */

/**
 * @typedef {object} DialogTracker
 * @property {(tabId: number) => {watching: boolean}} status
 * @property {Function} observed
 * @property {(tabId: number) => {result: Promise<unknown>, ended: Promise<void>, close: () => void} | undefined} opening
 * @property {Function} respond
 * @property {Function} watch
 * @property {(scope: object) => Promise<(() => Promise<void>) | void>} watchLeaving Watch a page that may ask before it is left.
 * @property {Function} stop
 */

/**
 * @typedef {object} AgentServices
 * @property {{ call: (request: object) => Promise<object> }} [shortcuts]
 * @property {{ call: (request: object) => Promise<object> }} [recording]
 * @property {{ call: (request: object) => Promise<object> }} [settings]
 * @property {{ list: () => Promise<object[]> }} [taskHistory]
 * @property {{ call: (request: object) => Promise<object> }} [agentChat]
 */

export {};
