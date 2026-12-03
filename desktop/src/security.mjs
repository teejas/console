export const OFFLINE_URL = 'app://offline/';
export const SETTINGS_URL = 'app://settings/';
export const SETTINGS_ORIGIN = 'app://settings';
export const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'self'";
export const SETTINGS_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors 'none'";

export function isAllowedUrl(value, allowedOrigin) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
      && url.origin === allowedOrigin;
  } catch { return false; }
}

export function canUseAudio({ permission, origin, mediaTypes, isMainFrame, trustedContents }, allowedOrigin) {
  return trustedContents === true && permission === 'media' && isMainFrame === true
    && origin === allowedOrigin && Array.isArray(mediaTypes) && mediaTypes.length === 1 && mediaTypes[0] === 'audio';
}

function originOf(value) {
  try { return new URL(value).origin; } catch { return null; }
}

export function allowPermissionCheck(contents, permission, origin, details, voiceContents, allowedOrigin) {
  return canUseAudio({ permission, origin, mediaTypes: details?.mediaType ? [details.mediaType] : [],
    isMainFrame: details?.isMainFrame,
    trustedContents: !!contents && contents === voiceContents && !contents.isDestroyed() && isAllowedUrl(contents.getURL(), allowedOrigin) }, allowedOrigin);
}

export function allowPermissionRequest(contents, permission, details, voiceContents, allowedOrigin) {
  return canUseAudio({ permission, origin: isAllowedUrl(details?.requestingUrl, allowedOrigin) ? originOf(details.requestingUrl) : null,
    mediaTypes: details?.mediaTypes, isMainFrame: details?.isMainFrame,
    trustedContents: !!contents && contents === voiceContents && !contents.isDestroyed() && isAllowedUrl(contents.getURL(), allowedOrigin) }, allowedOrigin);
}

export function isTrustedIpc(event, voiceContents, allowedOrigin) {
  try {
    return !!voiceContents && !voiceContents.isDestroyed() && event?.sender === voiceContents
      && event.sender.id === voiceContents.id && event.senderFrame === voiceContents.mainFrame
      && event.senderFrame?.origin === allowedOrigin && isAllowedUrl(voiceContents.getURL(), allowedOrigin);
  } catch { return false; }
}

export function isTrustedSettingsIpc(event, settingsContents) {
  try {
    return !!settingsContents && !settingsContents.isDestroyed() && event?.sender === settingsContents
      && event.sender.id === settingsContents.id && event.senderFrame === settingsContents.mainFrame
      && event.senderFrame?.origin === SETTINGS_ORIGIN && event.senderFrame?.url === SETTINGS_URL
      && settingsContents.getURL() === SETTINGS_URL;
  } catch { return false; }
}

export function escapeHtml(value) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

export function withCsp(headers = {}) {
  return { ...Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== 'content-security-policy')),
    'Content-Security-Policy': [CSP] };
}

// Inject Electron objects so the actual guard wiring can be tested without a GUI.
export function installGuards(voiceSession, contents, allowedOrigin, requestMicrophone = async () => true) {
  voiceSession.setPermissionCheckHandler((wc, permission, origin, details) =>
    allowPermissionCheck(wc, permission, origin, details, contents, allowedOrigin));
  voiceSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (!allowPermissionRequest(wc, permission, details, contents, allowedOrigin)) { callback(false); return; }
    Promise.resolve().then(requestMicrophone).then(granted => {
      // Recheck identity/origin after the asynchronous macOS permission prompt.
      callback(granted === true && !contents.isDestroyed()
        && allowPermissionRequest(wc, permission, details, contents, allowedOrigin));
    }, () => callback(false));
  });
  voiceSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  voiceSession.webRequest.onHeadersReceived((details, callback) => callback({ responseHeaders: isAllowedUrl(details.url, allowedOrigin) ? withCsp(details.responseHeaders) : details.responseHeaders }));
  for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
    contents.on(name, event => { if (!isAllowedUrl(event.url, allowedOrigin)) event.preventDefault(); });
  }
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', event => event.preventDefault());
  voiceSession.on('will-download', event => event.preventDefault());
}

export function installSettingsSessionGuards(settingsSession) {
  settingsSession.setPermissionCheckHandler(() => false);
  settingsSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  settingsSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  settingsSession.on('will-download', event => event.preventDefault());
}

export function installSettingsWindowGuards(contents) {
  for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
    contents.on(name, event => { if (event.url !== SETTINGS_URL) event.preventDefault(); });
  }
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', event => event.preventDefault());
}
