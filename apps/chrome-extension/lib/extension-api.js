export const extensionApi = globalThis.browser ?? globalThis.chrome;
export const platform = extensionApi.runtime.getManifest().browser_specific_settings?.gecko ? 'firefox' : 'chrome';
