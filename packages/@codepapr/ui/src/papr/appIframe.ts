export function appOriginFor(appId: string): string {
  const platform = import.meta.env.TAURI_ENV_PLATFORM;
  const isWindows = platform === 'windows' || (!platform && window.location.hostname === 'tauri.localhost');
  if (!isWindows) {
    return `codepapr-app://${appId}`;
  }

  // Wry routes http://codepapr-app.* to the registered protocol handler on Windows.
  // Keep an independent origin for each app, including legacy IDs that need DNS-safe encoding.
  let hostId = appId;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(appId)) {
    const hex = Array.from(new TextEncoder().encode(appId), (byte) => byte.toString(16).padStart(2, '0')).join('');
    hostId = `legacy.${(hex || '0').replace(/.{62}(?=.)/g, '$&.')}`;
  }
  return `http://codepapr-app.${hostId}.papr.localhost`;
}

/** Paths in the package are literal file names. Encode each component exactly once. */
export function appFileUrlPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export function appDocumentUrl(appId: string, entry: string): string {
  return `${appOriginFor(appId)}/${appFileUrlPath(entry)}`;
}

/** App iframe sandbox flags.
 *  `allow-downloads` is required for `<a download>` / programmatic saves;
 *  Chromium silently drops those without this token, independent of papr permissions. */
export const APP_IFRAME_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-modals allow-downloads';

/** Preview of an arbitrary (non-app) URL: no same-origin, still allow downloads. */
export const PREVIEW_IFRAME_SANDBOX = 'allow-scripts allow-forms allow-modals allow-downloads';
