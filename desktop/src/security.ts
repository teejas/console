import type {
  AudioPermissionInput,
  GuardIpcEvent,
  GuardSession,
  GuardWebContents,
  GuardWebContentsLike,
  PermissionCheckDetails,
  PermissionRequestDetails,
  SettingsGuardSession,
} from './types.d.ts';

export const OFFLINE_URL = 'app://offline/';
export const SETTINGS_URL = 'app://settings/';
export const SETTINGS_ORIGIN = 'app://settings';
export const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'self'";
export const SETTINGS_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors 'none'";

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function isAllowedUrl(value: unknown, allowedOrigin: string): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
      && url.origin === allowedOrigin;
  } catch { return false; }
}

export function canUseAudio({ permission, origin, mediaTypes, isMainFrame, trustedContents }: AudioPermissionInput, allowedOrigin: string): boolean {
  return trustedContents === true && permission === 'media' && isMainFrame === true
    && origin === allowedOrigin && Array.isArray(mediaTypes) && mediaTypes.length === 1 && mediaTypes[0] === 'audio';
}

function originOf(value: string): string | null {
  try { return new URL(value).origin; } catch { return null; }
}

export function allowPermissionCheck(
  contents: GuardWebContentsLike | null | undefined,
  permission: string,
  origin: string,
  details: PermissionCheckDetails | null | undefined,
  voiceContents: GuardWebContentsLike | null | undefined,
  allowedOrigin: string,
): boolean {
  return canUseAudio({
    permission,
    origin,
    mediaTypes: details?.mediaType ? [details.mediaType] : [],
    isMainFrame: details?.isMainFrame,
    trustedContents: !!contents && contents === voiceContents && !contents.isDestroyed() && isAllowedUrl(contents.getURL(), allowedOrigin),
  }, allowedOrigin);
}

export function allowPermissionRequest(
  contents: GuardWebContentsLike | null | undefined,
  permission: string,
  details: PermissionRequestDetails | null | undefined,
  voiceContents: GuardWebContentsLike | null | undefined,
  allowedOrigin: string,
): boolean {
  const requestingUrl = details?.requestingUrl;
  return canUseAudio({
    permission,
    origin: typeof requestingUrl === 'string' && isAllowedUrl(requestingUrl, allowedOrigin) ? originOf(requestingUrl) : null,
    mediaTypes: details?.mediaTypes,
    isMainFrame: details?.isMainFrame,
    trustedContents: !!contents && contents === voiceContents && !contents.isDestroyed() && isAllowedUrl(contents.getURL(), allowedOrigin),
  }, allowedOrigin);
}

export function isTrustedIpc(
  event: GuardIpcEvent | null | undefined,
  voiceContents: GuardWebContentsLike | null | undefined,
  allowedOrigin: string,
): boolean {
  try {
    return !!voiceContents && !voiceContents.isDestroyed() && event?.sender === voiceContents
      && event.sender.id === voiceContents.id && event.senderFrame === voiceContents.mainFrame
      && event.senderFrame?.origin === allowedOrigin && isAllowedUrl(voiceContents.getURL(), allowedOrigin);
  } catch { return false; }
}

export function isTrustedSettingsIpc(
  event: GuardIpcEvent | null | undefined,
  settingsContents: GuardWebContentsLike | null | undefined,
): boolean {
  try {
    return !!settingsContents && !settingsContents.isDestroyed() && event?.sender === settingsContents
      && event.sender.id === settingsContents.id && event.senderFrame === settingsContents.mainFrame
      && event.senderFrame?.origin === SETTINGS_ORIGIN && event.senderFrame?.url === SETTINGS_URL
      && settingsContents.getURL() === SETTINGS_URL;
  } catch { return false; }
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => HTML_ESCAPES[char] ?? char);
}

export function withCsp(headers: Record<string, string[]> = {}): Record<string, string[]> {
  return {
    ...Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== 'content-security-policy')),
    'Content-Security-Policy': [CSP],
  };
}

export function installGuards(
  voiceSession: GuardSession,
  contents: GuardWebContents | null,
  allowedOrigin: string,
  requestMicrophone: () => Promise<unknown> | unknown = async () => true,
): void {
  if (!contents) throw new Error('Voice webContents required');
  voiceSession.setPermissionCheckHandler((wc, permission, origin, details) =>
    allowPermissionCheck(wc, permission, origin, details, contents, allowedOrigin));
  voiceSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (!allowPermissionRequest(wc, permission, details, contents, allowedOrigin)) { callback(false); return; }
    Promise.resolve().then(requestMicrophone).then(granted => {
      callback(granted === true && !contents.isDestroyed()
        && allowPermissionRequest(wc, permission, details, contents, allowedOrigin));
    }, () => callback(false));
  });
  voiceSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  voiceSession.webRequest.onHeadersReceived((details, callback) =>
    callback({ responseHeaders: isAllowedUrl(details.url, allowedOrigin) ? withCsp(details.responseHeaders) : details.responseHeaders }));
  for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate'] as const) {
    contents.on(name, event => { if (!isAllowedUrl(event.url, allowedOrigin)) event.preventDefault(); });
  }
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', event => event.preventDefault());
  voiceSession.on('will-download', event => event.preventDefault());
}

export function installSettingsSessionGuards(settingsSession: SettingsGuardSession): void {
  settingsSession.setPermissionCheckHandler(() => false);
  settingsSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  settingsSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  settingsSession.on('will-download', event => event.preventDefault());
}

export function installSettingsWindowGuards(contents: GuardWebContents): void {
  for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate'] as const) {
    contents.on(name, event => { if (event.url !== SETTINGS_URL) event.preventDefault(); });
  }
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', event => event.preventDefault());
}
