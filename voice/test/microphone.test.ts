interface Device { kind: string; deviceId: string; label: string; groupId?: string }
interface CaptureConstraints { audio: { deviceId?: { exact: string }; echoCancellation?: boolean } }
type Stream = ReturnType<typeof stream>;
interface Sender {
  track: Track | null;
  next?: ((track: Track) => Promise<unknown>) | null;
  replaceTrack: (track: Track) => Promise<void>;
}
interface Current {
  muted: boolean;
  mic: Stream | null;
  micCandidate?: Stream | null;
  micSender: Sender | null;
  micRevision: number;
  cleaned: boolean;
  cancelled: boolean;
  pc: object;
  dc: object;
  micEffectiveId?: string;
  micFallback?: boolean;
  sessionId?: string;
}
interface CaptureOptions {
  mediaDevices: () => { enumerateDevices: () => Promise<Device[]>; getUserMedia: (constraints: CaptureConstraints) => Promise<Stream> };
  getCurrent: () => Current | null;
  isLive: (current: Current) => boolean;
  onDevices: (devices: { deviceId: string; label: string }[]) => unknown;
  onNotice: (notice: string) => unknown;
  onClientError?: (errorClass: string, current: Current | null) => unknown;
}
interface CaptureInstance {
  acquire: (current: Current) => Promise<Stream | null>;
  select: (id: string) => Promise<boolean>;
  refresh: () => Promise<void>;
  syncHealth: (current: Current) => void;
  syncEnabled: (current: Current) => void;
  detach: (current: Current) => void;
  dispose: () => void;
  serial: Promise<unknown>;
  selectedId: string;
  devices: { deviceId: string; label: string }[];
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const start = html.indexOf('class MicrophoneCapture {'), end = html.indexOf('\nconst microphoneCapture =', start);
assert.ok(start > 0 && end > start);
function browserCapture(time: ReturnType<typeof clock>) {
  let timerGlobal: unknown;
  const checkReceiver = (receiver: unknown) => {
    if (receiver !== undefined && receiver !== timerGlobal) throw new TypeError('Illegal invocation');
  };
  const timers = {
    setTimeout(fn: () => void, ms: number) { checkReceiver(this); return time.setTimer(fn, ms); },
    clearTimeout(id: number | undefined) { checkReceiver(this); time.clearTimer(id); },
  };
  const context = vm.createContext(timers);
  timerGlobal = vm.runInContext('globalThis', context);
  vm.runInContext(html.slice(start, end) + '\nglobalThis.Capture = MicrophoneCapture;', context);
  return { Capture: context.Capture as new (options: CaptureOptions) => CaptureInstance, timers };
}
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function deferred<T = Stream>() { let resolve!: (value: T | PromiseLike<T>) => void, reject!: (reason?: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function clock() {
  let now = 0, seq = 0; const timers = new Map<number, { at: number; fn: () => void }>();
  return { timers, setTimer(fn: () => void, ms: number) { timers.set(++seq, { at: now+ms, fn }); return seq; }, clearTimer(id: number | undefined) { timers.delete(id!); },
    advance(ms: number) { const target=now+ms;
      for (;;) { const next=[...timers].filter(([,t])=>t.at<=target).sort((a,b)=>a[1].at-b[1].at || a[0]-b[0])[0];
        if (!next) break; timers.delete(next[0]); now=next[1].at; next[1].fn(); }
      now=target;
    } };
}
class Track extends EventTarget {
  declare id: string;
  kind = 'audio'; enabled = true; muted = false; readyState = 'live'; stops = 0;
  constructor(id: string) { super(); this.id = id; }
  getSettings() { return { deviceId: this.id, groupId: `group-${this.id}` }; }
  stop() { this.stops++; this.readyState = 'ended'; }
  end() { this.readyState='ended'; this.dispatchEvent(new Event('ended')); }
  mute() { this.muted=true; this.dispatchEvent(new Event('mute')); }
  unmute() { this.muted=false; this.dispatchEvent(new Event('unmute')); }
}
const stream = (track: Track) => ({ getAudioTracks: () => [track], getTracks: () => [track] });
const device = (id: string, label = id) => ({ kind: 'audioinput', deviceId: id, groupId: `group-${id}`, label });
function fixture({ muted = false } = {}) {
  const time=clock(), calls: CaptureConstraints[]=[], notices: string[]=[], reports: { deviceId: string; label: string }[][]=[], replacements: Track[]=[], created: Track[]=[];
  const { Capture, timers } = browserCapture(time);
  const current: Current={ muted, mic: null, micSender: null, micRevision:0, cleaned:false, cancelled:false, pc:{}, dc:{} };
  let active: Current | null=current;
  class Media extends EventTarget {
    declare next: ((constraints: CaptureConstraints) => Promise<Stream>) | null | undefined;
    defaultId='builtin'; list: Device[]=[{...device('default','Default input'),groupId:'group-builtin'},device('builtin','Built-in input'),device('usb','USB input')];
    async enumerateDevices() { return this.list; }
    async getUserMedia(constraints: CaptureConstraints) {
      calls.push(constraints);
      if (this.next) { const next=this.next; this.next=null; return next(constraints); }
      const id=constraints.audio.deviceId?.exact || this.defaultId;
      if (!this.list.some(d=>d.kind==='audioinput' && d.deviceId===id)) throw Object.assign(new Error('fixture missing'),{name:'NotFoundError'});
      const track=new Track(id);created.push(track);return stream(track);
    }
    change() { this.dispatchEvent(new Event('devicechange')); }
  }
  const media=new Media();
  const capture=new Capture({ mediaDevices:()=>media,getCurrent:()=>active,isLive:c=>!c.muted,
    onDevices:d=>reports.push(d),onNotice:n=>notices.push(n) });
  const sender: Sender={ track:null, async replaceTrack(track: Track) { replacements.push(track);if(this.next){const next=this.next;this.next=null;await next(track);}this.track=track; } };
  const start=async()=>{if(!await capture.acquire(current))return;current.micSender=sender;sender.track=current.mic!.getAudioTracks()[0];capture.syncHealth(current);};
  const settle=async()=>{await flush();await capture.serial;await flush();};
  const change=async()=>{media.change();time.advance(250);await settle();};
  return {time,timers,calls,notices,reports,replacements,created,current,media,capture,sender,start,settle,change,disconnect(){current.cancelled=true;capture.detach(current);active=null;}};
}

test('browser timer fakes reject a foreign receiver and capture defaults preserve their global receiver', async () => {
  const f = fixture();
  assert.throws(() => f.timers.setTimeout(() => {}, 0), /Illegal invocation/);
  assert.throws(() => f.timers.clearTimeout(undefined), /Illegal invocation/);
  await f.start();
  f.sender.track!.mute(); f.time.advance(5000); await f.settle();
  assert.equal(f.calls.length, 2);
  f.disconnect();
});

test('enumeration publishes only audio inputs, suppresses default and duplicate IDs, and never requests capture',async()=>{
  const f=fixture();f.media.list.push(device('usb','Duplicate'),{kind:'videoinput',deviceId:'camera',label:'camera'},device('', 'hidden'));
  await f.capture.refresh();assert.equal(f.calls.length,0);
  assert.deepEqual(JSON.parse(JSON.stringify(f.reports[0])),[{deviceId:'builtin',label:'Built-in input'},{deviceId:'usb',label:'USB input'}]);
});
test('a saved microphone uses exact constraints while System default leaves deviceId unconstrained',async()=>{
  const f=fixture();await f.capture.select('usb');await f.start();
  assert.equal(f.calls[0].audio.deviceId!.exact,'usb');assert.equal(f.current.mic!.getAudioTracks()[0].id,'usb');
  assert.equal(f.calls[0].audio.echoCancellation,true);
  const g=fixture();await g.start();assert.equal(g.calls[0].audio.deviceId,undefined);
});
test('missing saved input falls back visibly without forgetting the preference, then returns when available',async()=>{
  const f=fixture();await f.capture.select('returned');await f.start();
  assert.equal(f.calls.length,2);assert.equal(f.current.micEffectiveId,'default');assert.equal(f.capture.selectedId,'returned');
  assert.match(f.notices.at(-1)!,/unavailable.*System default/);
  f.media.list.push(device('returned','Returned input'));await f.change();
  assert.equal(f.sender.track!.id,'returned');assert.equal(f.current.micFallback,false);
});
test('permission denial is not retried using the default device',async()=>{
  const f=fixture();await f.capture.select('usb');f.media.next=async()=>{throw Object.assign(new Error('denied'),{name:'NotAllowedError'});};
  await assert.rejects(f.start(),{name:'NotAllowedError'});assert.equal(f.calls.length,1);
});
test('devicechange follows a changed system default and replaces only the live sender track',async()=>{
  const f=fixture({muted:true});await f.start();const old=f.sender.track,peer=f.current.pc,channel=f.current.dc;
  f.media.defaultId='usb';f.media.list[0]={...device('default','New default'),groupId:'group-usb'};await f.change();
  assert.equal(f.sender.track!.id,'usb');assert.equal(f.sender.track!.enabled,false);assert.equal(old!.readyState,'ended');
  assert.equal(f.current.pc,peer);assert.equal(f.current.dc,channel);assert.equal(f.replacements.length,1);assert.match(f.notices.at(-1)!,/default microphone changed/);
});
test('a named input stays selected when the system default changes, and falls back if that input disappears',async()=>{
  const f=fixture();await f.capture.select('builtin');await f.start();
  f.media.defaultId='usb';f.media.list[0]={...device('default'),groupId:'group-usb'};await f.change();assert.equal(f.replacements.length,0);
  f.media.list=f.media.list.filter(d=>d.deviceId!=='builtin');await f.change();
  assert.equal(f.sender.track!.id,'usb');assert.equal(f.current.micFallback,true);assert.match(f.notices.at(-1)!,/unavailable/);
});
test('rapid devicechange events coalesce into one refresh/swap',async()=>{
  const f=fixture();await f.start();f.media.defaultId='usb';f.media.list[0]={...device('default'),groupId:'group-usb'};
  f.media.change();f.time.advance(100);f.media.change();f.time.advance(249);await flush();assert.equal(f.replacements.length,0);
  f.time.advance(1);await f.settle();assert.equal(f.replacements.length,1);
});
test('ended capture recovers once, then reports mic lost without a retry loop',async()=>{
  const f=fixture();await f.start();f.sender.track!.end();await f.settle();assert.equal(f.calls.length,2);assert.match(f.notices.at(-1)!,/recovered/);
  f.sender.track!.end();await f.settle();assert.equal(f.calls.length,2);assert.match(f.notices.at(-1)!,/Mic lost/);
});
test('mute recovery waits five continuous live seconds, ignores PTT mute, and does not extend on repeated state reports',async()=>{
  const f=fixture({muted:true});await f.start();f.sender.track!.mute();f.time.advance(10000);await flush();assert.equal(f.calls.length,1);
  f.current.muted=false;f.capture.syncEnabled(f.current);f.time.advance(4000);f.capture.syncHealth(f.current);f.time.advance(999);await flush();assert.equal(f.calls.length,1);
  f.time.advance(1);await f.settle();assert.equal(f.calls.length,2);
});
test('source unmute cancels recovery, and a failed reacquisition is visible while the call remains connected',async()=>{
  const f=fixture();await f.start();const peer=f.current.pc;
  f.sender.track!.mute();f.time.advance(4000);f.sender.track!.unmute();f.time.advance(5000);await flush();assert.equal(f.calls.length,1);
  f.media.next=async()=>{throw new Error('fixture capture failure');};f.sender.track!.end();await f.settle();
  assert.equal(f.calls.length,2);assert.match(f.notices.at(-1)!,/Mic lost/);assert.equal(f.current.pc,peer);
});
test('a device swap and simultaneous ended event share a single recovery attempt',async()=>{
  const f=fixture();await f.start();const pending=deferred(),old=f.sender.track;
  f.media.next=()=>pending.promise;const changing=f.capture.select('usb');await flush();old!.end();await flush();
  assert.equal(f.calls.length,2);pending.resolve(stream(new Track('usb')));await changing;await f.settle();assert.equal(f.calls.length,2);
});
test('mute changes during replaceTrack apply to both the candidate and adopted track',async()=>{
  const f=fixture();await f.start();const pending=deferred<void>();f.sender.next=()=>pending.promise;
  const changing=f.capture.select('usb');await flush();const candidate=f.current.micCandidate!.getAudioTracks()[0];assert.equal(candidate.enabled,true);
  f.current.muted=true;f.capture.syncEnabled(f.current);assert.equal(candidate.enabled,false);assert.equal(f.current.mic!.getAudioTracks()[0].enabled,false);
  pending.resolve();await changing;assert.equal(f.sender.track!.enabled,false);assert.equal(f.current.mic!.getAudioTracks()[0],candidate);
});
test('a late stream after disconnect is stopped and cannot replace the session track',async()=>{
  const f=fixture();await f.start();const pending=deferred(),late=new Track('usb');f.media.next=()=>pending.promise;
  const changing=f.capture.select('usb');await flush();f.disconnect();pending.resolve(stream(late));await changing;
  assert.equal(late.readyState,'ended');assert.equal(f.replacements.length,0);
});
test('newer selections invalidate stale captures and the latest selection wins',async()=>{
  const f=fixture();await f.start();const pending=deferred(),stale=new Track('usb');f.media.next=()=>pending.promise;
  const first=f.capture.select('usb');await flush();const last=f.capture.select('builtin');pending.resolve(stream(stale));
  await Promise.all([first,last]);assert.equal(stale.readyState,'ended');assert.equal(f.replacements.length,1);assert.equal(f.sender.track!.id,'builtin');
});
test('initial capture cancellation stops late audio and disposal removes the device listener',async()=>{
  const f=fixture(),pending=deferred(),late=new Track('builtin');f.media.next=()=>pending.promise;
  const starting=f.start();await flush();f.disconnect();pending.resolve(stream(late));await starting.catch(()=>{});
  assert.equal(late.readyState,'ended');f.capture.dispose();const before=f.calls.length;f.media.change();f.time.advance(500);await flush();assert.equal(f.calls.length,before);
});
test('enumeration failures preserve the previous list and obsolete enumeration results cannot overwrite a newer list',async()=>{
  const f=fixture();await f.capture.refresh();const first=deferred<Device[]>(),second=deferred<Device[]>();let count=0;
  f.media.enumerateDevices=()=>++count===1?first.promise:second.promise;
  const a=f.capture.refresh(),b=f.capture.refresh();second.resolve([device('usb')]);await b;first.resolve([device('builtin')]);await a;
  assert.equal(f.capture.devices[0].deviceId,'usb');f.media.enumerateDevices=async()=>{throw new Error('fixture');};await f.capture.refresh();assert.equal(f.capture.devices[0].deviceId,'usb');
});


test('a changed default label is noticed even when a platform keeps the same default group identifier', async () => {
  const f=fixture();await f.start();f.media.list[0]={...f.media.list[0],label:'Different default input'};
  await f.change();assert.equal(f.replacements.length,1);
});
test('a rejected replaceTrack stops the candidate, preserves the peer and previous track, and shows a visible failure',async()=>{
  const f=fixture();await f.start();const old=f.sender.track,peer=f.current.pc;
  f.sender.next=async()=>{throw new Error('fixture renegotiation required');};
  assert.equal(await f.capture.select('usb'),false);assert.equal(f.current.pc,peer);assert.equal(f.current.mic!.getAudioTracks()[0],old);
  assert.equal(old!.readyState,'live');assert.equal(f.replacements[0].readyState,'ended');assert.match(f.notices.at(-1)!,/Mic lost/);
});


test('unchanged devicechange events do not repeatedly retry a failed route recovery',async()=>{
  const f=fixture();await f.start();f.media.defaultId='missing';f.media.list=[];
  await f.change();const attempts=f.calls.length;assert.match(f.notices.at(-1)!,/Mic lost/);
  await f.change();assert.equal(f.calls.length,attempts);
  f.media.defaultId='usb';f.media.list=[{...device('default'),groupId:'group-usb'},device('usb')];await f.change();
  assert.equal(f.sender.track!.id,'usb');
});
test('a missing-device rejection after disconnect cannot start a default capture',async()=>{
  const f=fixture(),pending=deferred();await f.capture.select('usb');f.media.next=()=>pending.promise;
  const starting=f.capture.acquire(f.current);await flush();f.disconnect();pending.reject(Object.assign(new Error('fixture gone'),{name:'NotFoundError'}));
  assert.equal(await starting,null);assert.equal(f.calls.length,1);
});
test('a newer preference is honored if the previous initial capture rejects after selection changes',async()=>{
  const f=fixture(),pending=deferred();await f.capture.select('usb');f.media.next=()=>pending.promise;
  const starting=f.capture.acquire(f.current);await flush();await f.capture.select('builtin');pending.reject(Object.assign(new Error('fixture gone'),{name:'NotFoundError'}));
  const acquired=await starting;assert.equal(acquired!.getAudioTracks()[0].id,'builtin');assert.equal(f.calls.length,2);assert.equal(f.calls[1].audio.deviceId!.exact,'builtin');
});


test('a hung live acquisition fails visibly after ten seconds and stops its eventual stream',async()=>{
  const f=fixture();await f.start();const pending=deferred(),late=new Track('usb');f.media.next=()=>pending.promise;
  const changing=f.capture.select('usb');await flush();f.time.advance(10000);await flush();assert.equal(await changing,false);assert.match(f.notices.at(-1)!,/Mic lost/);
  pending.resolve(stream(late));await flush();assert.equal(late.readyState,'ended');assert.equal(f.replacements.length,0);
});
test('a hung replaceTrack is bounded, stops its candidate, and leaves the call open',async()=>{
  const f=fixture();await f.start();const pending=deferred<void>(),peer=f.current.pc;f.sender.next=()=>pending.promise;
  const changing=f.capture.select('usb');await flush();const candidate=f.current.micCandidate!.getAudioTracks()[0];
  f.time.advance(10000);await flush();assert.equal(await changing,false);assert.equal(candidate.readyState,'ended');assert.equal(f.current.pc,peer);assert.match(f.notices.at(-1)!,/Mic lost/);
  pending.resolve();await flush();
});


test('a timed-out replace that succeeds late gets one fresh retry and restores the preferred live input',async()=>{
  const f=fixture({muted:true});await f.start();const peer=f.current.pc,pending=deferred<void>();f.sender.next=()=>pending.promise;
  const changing=f.capture.select('usb');await flush();const expired=f.current.micCandidate!.getAudioTracks()[0];
  f.time.advance(10000);await flush();assert.equal(await changing,false);assert.equal(expired.readyState,'ended');
  pending.resolve();await f.settle();
  assert.equal(f.calls.length,3);assert.equal(f.replacements.length,2);assert.equal(f.sender.track!.id,'usb');assert.equal(f.sender.track!.readyState,'live');
  assert.equal(f.sender.track!.enabled,false);assert.equal(f.current.mic!.getAudioTracks()[0],f.sender.track);assert.equal(f.current.pc,peer);
});
test('the late-completion retry is not repeated if its own replace also times out',async()=>{
  const f=fixture();await f.start();const first=deferred<void>(),second=deferred<void>();f.sender.next=()=>first.promise;
  const changing=f.capture.select('usb');await flush();f.time.advance(10000);await flush();await changing;
  f.sender.next=()=>second.promise;first.resolve();await flush();const retry=f.capture.serial;
  f.time.advance(10000);await flush();await retry;second.resolve();await f.settle();
  assert.equal(f.calls.length,3);assert.equal(f.replacements.length,2);assert.match(f.notices.at(-1)!,/Mic lost/);
});
test('a late old replace repairs the latest preference instead of reviving an older selection',async()=>{
  const f=fixture();await f.start();const pending=deferred<void>();f.sender.next=()=>pending.promise;
  const changing=f.capture.select('usb');await flush();f.time.advance(10000);await flush();await changing;
  await f.capture.select('builtin');pending.resolve();await f.settle();
  assert.equal(f.sender.track!.id,'builtin');assert.equal(f.sender.track!.readyState,'live');assert.equal(f.calls.at(-1)!.audio.deviceId!.exact,'builtin');
});
test('disconnect prevents the late replace completion from starting another acquisition',async()=>{
  const f=fixture();await f.start();const pending=deferred<void>();f.sender.next=()=>pending.promise;
  const changing=f.capture.select('usb');await flush();f.time.advance(10000);await flush();await changing;
  f.disconnect();pending.resolve();await f.settle();assert.equal(f.calls.length,2);assert.equal(f.replacements.length,1);
});

test('initial capture does not wait for a device enumeration that never settles',async()=>{
  const f=fixture(),enumeration=deferred<Device[]>();let acquired=false;
  f.media.enumerateDevices=()=>enumeration.promise;
  const acquiring=f.capture.acquire(f.current).then(value=>{acquired=!!value;return value;});
  await flush();assert.equal(f.calls.length,1);
  try { assert.equal(acquired,true,'getUserMedia resolved, but acquire is blocked on enumerateDevices'); }
  finally { enumeration.resolve([]);await acquiring; }
});

test('MicrophoneCapture reports audio device errors, track ended, 3 s sustained mute, and capture recovery failures', async () => {
  const time = clock(), errors: { errorClass: string; sessionId?: string }[] = [];
  const { Capture } = browserCapture(time);
  const current: Current = { muted: false, mic: null, micSender: null, micRevision: 0, cleaned: false, cancelled: false, sessionId: 'live_mic_err', pc: {}, dc: {} };
  let nextErr: Error | null = null;
  let nextTrack: Track | null = null;
  class Media extends EventTarget {
    declare next: ((constraints: CaptureConstraints) => Promise<Stream>) | null | undefined;
    async enumerateDevices() { return [device('default', 'Default'), device('builtin', 'Built-in')]; }
    async getUserMedia() {
      if (nextErr) { const e = nextErr; nextErr = null; throw e; }
      nextTrack = new Track('builtin');
      return stream(nextTrack);
    }
  }
  const media = new Media();
  const capture = new Capture({
    mediaDevices: () => media,
    getCurrent: () => current,
    isLive: c => !c.muted,
    onDevices: () => {},
    onNotice: () => {},
    onClientError: (errorClass, cur) => errors.push({ errorClass, sessionId: cur?.sessionId }),
  });
  for (const [name, expected] of [
    ['NotAllowedError', 'mic_denied'],
    ['NotFoundError', 'audio_device_not_found'],
    ['NotReadableError', 'audio_device_not_readable'],
    ['OverconstrainedError', 'audio_device_overconstrained'],
    ['AbortError', 'audio_device_error'],
  ]) {
    nextErr = Object.assign(new Error('fail'), { name });
    await assert.rejects(capture.acquire(current));
    assert.deepEqual(errors.at(-1), { errorClass: expected, sessionId: 'live_mic_err' });
  }
  errors.length = 0;

  await capture.acquire(current);
  current.micSender = { track: nextTrack, async replaceTrack(t: Track) { this.track = t; } };
  capture.syncHealth(current);
  nextTrack!.mute();
  time.advance(2999);
  assert.equal(errors.length, 0);
  time.advance(1);
  assert.deepEqual(errors, [{ errorClass: 'audio_track_muted', sessionId: 'live_mic_err' }]);
  nextTrack!.unmute();
  current.muted = true;
  capture.syncEnabled(current);
  nextTrack!.mute();
  time.advance(5000);
  assert.equal(errors.length, 1);
  nextTrack!.unmute();
  current.muted = false;
  capture.syncEnabled(current);

  nextErr = Object.assign(new Error('busy'), { name: 'NotReadableError' });
  nextTrack!.end();
  await flush();
  await capture.serial;
  await flush();
  assert.ok(errors.some(e => e.errorClass === 'audio_track_ended'));
  assert.ok(errors.some(e => e.errorClass === 'audio_device_not_readable'));
  assert.ok(errors.some(e => e.errorClass === 'audio_capture_recovery_failed'));
  capture.dispose();
});
