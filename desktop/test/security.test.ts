import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { allowPermissionCheck, allowPermissionRequest, canUseAudio, CSP, escapeHtml, installGuards, installSettingsSessionGuards, installSettingsWindowGuards, isAllowedUrl, isTrustedIpc, isTrustedSettingsIpc, OFFLINE_URL, SETTINGS_ORIGIN, SETTINGS_URL, withCsp } from '../src/security.ts';
import type {
  AudioPermissionInput,
  GuardWebContentsLike,
  HeadersReceivedDetails,
  PermissionCheckDetails,
  PermissionRequestDetails,
} from '../src/types.d.ts';

const origin = 'https://voice.example';

interface MockContents extends EventEmitter {
  id: number;
  mainFrame: { origin: string; url?: string };
  getURL: () => string;
  isDestroyed: () => boolean;
  open?: (details: { url: string }) => { action: 'deny' };
  setWindowOpenHandler(fn: (details: { url: string }) => { action: 'deny' }): void;
}

interface MockWebRequest {
  headers?: (details: HeadersReceivedDetails, callback: (response: { responseHeaders?: Record<string, string[]> }) => void) => void;
  onHeadersReceived(fn: (details: HeadersReceivedDetails, callback: (response: { responseHeaders?: Record<string, string[]> }) => void) => void): void;
}

interface MockSession extends EventEmitter {
  check?: (wc: GuardWebContentsLike | null, permission: string, origin: string, details: PermissionCheckDetails) => boolean;
  request?: (wc: GuardWebContentsLike, permission: string, callback: (granted: boolean) => void, details: PermissionRequestDetails) => void;
  display?: (request: unknown, callback: (streams: Record<string, never>) => void) => void;
  setPermissionCheckHandler(fn: (wc: GuardWebContentsLike | null, permission: string, origin: string, details: PermissionCheckDetails) => boolean): void;
  setPermissionRequestHandler(fn: (wc: GuardWebContentsLike, permission: string, callback: (granted: boolean) => void, details: PermissionRequestDetails) => void): void;
  setDisplayMediaRequestHandler(fn: (request: unknown, callback: (streams: Record<string, never>) => void) => void): void;
  webRequest: MockWebRequest;
}

function fixture(): { contents: MockContents; session: MockSession } {
  const contents: MockContents = Object.assign(new EventEmitter(), {
    id: 17,
    mainFrame: { origin },
    getURL: () => `${origin}/`,
    isDestroyed: () => false,
    open: undefined as ((details: { url: string }) => { action: 'deny' }) | undefined,
    setWindowOpenHandler(fn: (details: { url: string }) => { action: 'deny' }) { this.open = fn; },
  });
  const webRequest: MockWebRequest = {
    headers: undefined,
    onHeadersReceived(fn) { this.headers = fn; },
  };
  const session: MockSession = Object.assign(new EventEmitter(), {
    check: undefined as MockSession['check'],
    request: undefined as MockSession['request'],
    display: undefined as MockSession['display'],
    setPermissionCheckHandler(fn: NonNullable<MockSession['check']>) { this.check = fn; },
    setPermissionRequestHandler(fn: NonNullable<MockSession['request']>) { this.request = fn; },
    setDisplayMediaRequestHandler(fn: NonNullable<MockSession['display']>) { this.display = fn; },
    webRequest,
  });
  return { contents, session };
}

test('origin guard permits paths on one exact origin and rejects scheme, port, credentials and suffix tricks', () => {
  for (const url of [origin, `${origin}/dashboard?x=1#status`]) assert.equal(isAllowedUrl(url, origin), true);
  for (const url of ['http://voice.example', `${origin}:8443/`, 'https://voice.example.attacker.example/',
    'https://voice.example@attacker.example/', 'https://user:pass@voice.example/', 'https://other.example/', // trufflehog:ignore
    'blob:https://voice.example/fake', 'data:text/html,x', 'file:///tmp/x', OFFLINE_URL, 'javascript:alert(1)', '', null]) {
    assert.equal(isAllowedUrl(url, origin), false, String(url));
  }
});

test('audio decision denies every missing, mixed, subframe, foreign, and unrelated permission', () => {
  const allowed: AudioPermissionInput = { permission: 'media', origin, mediaTypes: ['audio'], isMainFrame: true, trustedContents: true };
  assert.equal(canUseAudio(allowed, origin), true);
  const patches: Array<Partial<AudioPermissionInput>> = [
    { permission: 'geolocation' }, { permission: 'notifications' }, { permission: 'display-capture' },
    { origin: 'https://other.example' }, { origin: `${origin}/` }, { isMainFrame: false }, { isMainFrame: undefined },
    { trustedContents: false }, { mediaTypes: [] }, { mediaTypes: undefined }, { mediaTypes: ['video'] },
    { mediaTypes: ['audio', 'video'] }, { mediaTypes: ['audio', 'audio'] }, { mediaTypes: ['unknown'] },
  ];
  for (const patch of patches) assert.equal(canUseAudio({ ...allowed, ...patch }, origin), false, JSON.stringify(patch));
});

test('both real Electron permission signatures normalize correctly and check window identity', () => {
  const { contents } = fixture();
  const check = { mediaType: 'audio', isMainFrame: true };
  const request = { mediaTypes: ['audio'], isMainFrame: true, requestingUrl: `${origin}/` };
  assert.equal(allowPermissionCheck(contents, 'media', origin, check, contents, origin), true);
  assert.equal(allowPermissionRequest(contents, 'media', request, contents, origin), true);
  assert.equal(allowPermissionCheck(contents, 'media', origin, request, contents, origin), false);
  for (const foreign of [null, { ...contents }]) {
    assert.equal(allowPermissionCheck(foreign, 'media', origin, check, contents, origin), false);
    assert.equal(allowPermissionRequest(foreign, 'media', request, contents, origin), false);
  }
  contents.getURL = () => OFFLINE_URL;
  assert.equal(allowPermissionCheck(contents, 'media', origin, check, contents, origin), false);
  assert.equal(allowPermissionRequest(contents, 'media', request, contents, origin), false);
});

test('guard installation covers navigation, redirect, frame navigation, popups, webviews and downloads', () => {
  const { contents, session } = fixture();
  installGuards(session, contents, origin);
  for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
    for (const [url, blocked] of [[`${origin}/next`, false], ['https://other.example/', true], [OFFLINE_URL, true], [undefined, true]] as const) {
      let prevented = false;
      contents.emit(name, { url, preventDefault() { prevented = true; } });
      assert.equal(prevented, blocked, name);
    }
  }
  assert.deepEqual(contents.open?.({ url: origin }), { action: 'deny' });
  for (const [target, name] of [[contents, 'will-attach-webview'], [session, 'will-download']] as const) {
    let prevented = false;
    target.emit(name, { preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  }
  let capture: Record<string, never> | undefined;
  session.display?.({}, value => { capture = value; });
  assert.deepEqual(capture, {});
  let headers: { responseHeaders?: Record<string, string[]> } | undefined;
  session.webRequest.headers?.({ url: origin, responseHeaders: { 'content-security-policy': ['default-src *'], Server: ['fake'] } }, value => { headers = value; });
  assert.deepEqual(headers?.responseHeaders, { Server: ['fake'], 'Content-Security-Policy': [CSP] });
});

test('only an authorized audio request reaches the OS prompt, and origin is rechecked after it', async () => {
  const { contents, session } = fixture();
  let prompts = 0;
  let resolvePermission!: (value: boolean) => void;
  installGuards(session, contents, origin, () => { prompts++; return new Promise<boolean>(resolve => { resolvePermission = resolve; }); });
  const request = { mediaTypes: ['audio'], isMainFrame: true, requestingUrl: origin };
  let denied: boolean | undefined;
  session.request?.(contents, 'media', value => { denied = value; }, { ...request, mediaTypes: ['video'] });
  assert.equal(denied, false); assert.equal(prompts, 0);
  assert.equal(session.check?.(contents, 'media', origin, { mediaType: 'audio', isMainFrame: true }), true);
  let granted: boolean | undefined;
  session.request?.(contents, 'media', value => { granted = value; }, request);
  await Promise.resolve();
  assert.equal(prompts, 1); assert.equal(granted, undefined);
  contents.getURL = () => 'https://other.example/';
  resolvePermission(true);
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(granted, false);
});

test('IPC requires the actual voice webContents, its main frame, and exact effective origin', () => {
  const { contents } = fixture();
  const event = { sender: contents, senderFrame: contents.mainFrame };
  assert.equal(isTrustedIpc(event, contents, origin), true);
  assert.equal(isTrustedIpc({ ...event, sender: { ...contents } }, contents, origin), false);
  assert.equal(isTrustedIpc({ ...event, senderFrame: { origin } }, contents, origin), false);
  assert.equal(isTrustedIpc({ ...event, senderFrame: null }, contents, origin), false);
  contents.mainFrame.origin = 'https://other.example';
  assert.equal(isTrustedIpc(event, contents, origin), false);
  contents.mainFrame.origin = origin;
  contents.isDestroyed = () => true;
  assert.equal(isTrustedIpc(event, contents, origin), false);
  const disposed = { sender: contents, get senderFrame(): never { throw new Error('disposed'); } };
  contents.isDestroyed = () => false;
  assert.equal(isTrustedIpc(disposed, contents, origin), false);
  assert.deepEqual(withCsp(), { 'Content-Security-Policy': [CSP] });
});

test('Settings IPC requires exact Settings webContents, main frame, app://settings origin and exact URL', () => {
  const mainFrame = { origin: SETTINGS_ORIGIN, url: SETTINGS_URL };
  const settings = { id: 42, mainFrame, getURL: () => SETTINGS_URL, isDestroyed: () => false };
  const event = { sender: settings, senderFrame: mainFrame };
  assert.equal(isTrustedSettingsIpc(event, settings), true);
  assert.equal(isTrustedSettingsIpc({ ...event, sender: { ...settings } }, settings), false);
  assert.equal(isTrustedSettingsIpc({ ...event, senderFrame: { origin: SETTINGS_ORIGIN, url: SETTINGS_URL } }, settings), false);
  assert.equal(isTrustedSettingsIpc({ ...event, senderFrame: null }, settings), false);
  for (const [badOrigin, badUrl, badContentsUrl] of [
    ['null', SETTINGS_URL, SETTINGS_URL],
    ['app://offline', OFFLINE_URL, OFFLINE_URL],
    [origin, `${origin}/`, `${origin}/`],
    [SETTINGS_ORIGIN, 'about:blank', SETTINGS_URL],
    [SETTINGS_ORIGIN, 'data:text/html,x', SETTINGS_URL],
    [SETTINGS_ORIGIN, 'blob:app://settings/1', SETTINGS_URL],
    [SETTINGS_ORIGIN, SETTINGS_URL, 'about:blank'],
    [SETTINGS_ORIGIN, SETTINGS_URL, OFFLINE_URL],
  ] as const) {
    settings.mainFrame.origin = badOrigin;
    settings.mainFrame.url = badUrl;
    settings.getURL = () => badContentsUrl;
    assert.equal(isTrustedSettingsIpc(event, settings), false, `${badOrigin} ${badUrl} ${badContentsUrl}`);
  }
  settings.mainFrame.origin = SETTINGS_ORIGIN;
  settings.mainFrame.url = SETTINGS_URL;
  settings.getURL = () => SETTINGS_URL;
  settings.isDestroyed = () => true;
  assert.equal(isTrustedSettingsIpc(event, settings), false);
  settings.isDestroyed = () => false;
  const throwing = { sender: settings, get senderFrame(): never { throw new Error('disposed'); } };
  assert.equal(isTrustedSettingsIpc(throwing, settings), false);
});

test('Settings guards deny all permissions, popups, webviews, downloads and lock navigation to app://settings/', () => {
  const { contents, session } = fixture();
  installSettingsSessionGuards(session);
  installSettingsWindowGuards(contents);
  assert.equal(session.listenerCount('will-download'), 1);
  assert.equal(session.check?.(contents, 'media', SETTINGS_ORIGIN, { mediaType: 'audio', isMainFrame: true }), false);
  let granted: boolean | undefined;
  session.request?.(contents, 'media', value => { granted = value; }, { mediaTypes: ['audio'], isMainFrame: true, requestingUrl: SETTINGS_URL });
  assert.equal(granted, false);
  let capture: Record<string, never> | undefined;
  session.display?.({}, value => { capture = value; });
  assert.deepEqual(capture, {});
  for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
    for (const [url, blocked] of [[SETTINGS_URL, false], [OFFLINE_URL, true], [`${SETTINGS_URL}other`, true], [origin, true], ['about:blank', true]] as const) {
      let prevented = false;
      contents.emit(name, { url, preventDefault() { prevented = true; } });
      assert.equal(prevented, blocked, `${name} ${url}`);
    }
  }
  assert.deepEqual(contents.open?.({ url: SETTINGS_URL }), { action: 'deny' });
  for (const [target, name] of [[contents, 'will-attach-webview'], [session, 'will-download']] as const) {
    let prevented = false;
    target.emit(name, { preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  }
  const secondWindow = fixture().contents;
  installSettingsWindowGuards(secondWindow);
  assert.equal(session.listenerCount('will-download'), 1, 'reopening Settings must not stack session listeners');
});

test('offline attributes are escaped and bundled CSP is preserved', () => {
  assert.equal(escapeHtml('https://host"onclick="alert(1)"x="/?a&b'), 'https://host&quot;onclick=&quot;alert(1)&quot;x=&quot;/?a&amp;b');
  const { contents, session } = fixture();
  installGuards(session, contents, origin);
  const original = { 'Content-Security-Policy': ["default-src 'none'"] };
  let result: { responseHeaders?: Record<string, string[]> } | undefined;
  session.webRequest.headers?.({ url: OFFLINE_URL, responseHeaders: original }, value => { result = value; });
  assert.equal(result?.responseHeaders, original);
});

test('authorized audio follows the OS answer and OS errors fail closed', async () => {
  for (const answer of [true, false, 'granted', new Error('fake OS denial')]) {
    const { contents, session } = fixture();
    installGuards(session, contents, origin, async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const granted = await new Promise<boolean>(resolve => session.request?.(contents, 'media', resolve,
      { mediaTypes: ['audio'], isMainFrame: true, requestingUrl: `${origin}/dashboard` }));
    assert.equal(granted, answer === true);
  }
});
