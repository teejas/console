import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { TimerHandle } from '../src/blocked-alerts.ts';
import type { SidebandSocketConstructor } from '../src/openai-live.ts';
import type { TransportRequest } from '../src/orchestrator-transport.ts';
import type { ServerLogEntry } from '../src/server.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { test } from 'node:test';
import { createAppServer } from '../src/server.ts';
import { loadConfig } from '../src/config.ts';
import { questionsHash } from '../src/question-session.ts';
import { voiceAsk } from '../hooks/voice-ask.ts';

const token = 'obviously-fake-question-hook-token';
const questions = [{ question: 'Which color?', header: 'Color', multiSelect: false,
  options: [{ label: 'Blue', description: 'Cool' }, { label: 'Green', description: 'Natural' }] }];
const identity = { terminalId: 'fixture-orch', sessionId: 'fixture-orch-session', interactivePid: 42 };
const body = { ...identity, hookEvent: 'PreToolUse', toolName: 'AskUserQuestion', toolUseId: 'toolu_fixture_question', questionsHash: questionsHash(questions), questions };
async function until(predicate: () => boolean) {
  const deadline = performance.now()+3000;
  while (!predicate() && performance.now()<deadline) await tick();
  assert.ok(predicate(), 'Mock condition timed out');
}
function clock() {
  let time = 10000, id = 0; const timers = new Map<number, { at: number; fn: () => void }>();
  return { now: () => time, setTimer(fn: () => void, ms: number) { timers.set(++id,{at:time+ms,fn}); return id; }, clearTimer(timerId: TimerHandle | undefined) { if (typeof timerId === 'number') timers.delete(timerId); },
    advance(ms: number) { const target=time+ms;
      for (;;) { const next=[...timers].filter(([,t])=>t.at<=target).sort((a,b)=>a[1].at-b[1].at || a[0]-b[0])[0];
        if (!next) break; timers.delete(next[0]); time=next[1].at; next[1].fn(); }
      time=target;
    } };
}
async function fixture(t: TestContext, { enabled = true, mode = 'client' }: { enabled?: boolean; mode?: string } = {}) {
  const dir=mkdtempSync(path.join(os.tmpdir(),'voice-question-server-')), time=clock(), logs: (ServerLogEntry & { outcome?: string; qid?: string })[]=[], requests: TransportRequest[]=[];
  writeFileSync(path.join(dir,'settings.json'), JSON.stringify({voiceAnswersEnabled:enabled}),{mode:0o600});
  writeFileSync(path.join(dir,'hook-token'),token,{mode:0o600});
  let socket!: MockSocket;
  class MockSocket extends EventTarget {
    readyState=1; sent: { type?: string; content?: string }[]=[];
    constructor() { super(); socket=this; queueMicrotask(()=> { this.dispatchEvent(new Event('open')); this.emit({type:'session.started'}); }); }
    emit(event: Record<string, unknown>) { this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(event)})); }
    send(text: string) { const e=JSON.parse(text); this.sent.push(e); if(e.type==='session.close') queueMicrotask(()=>this.emit({type:'session.closed'})); }
    close() { this.readyState=3; }
  }
  const waitLatches = new Map<string, () => void>();
  const activeWaits = new Set<string>();
  const onQuestionWait = (qid: string, active: boolean) => {
    if (!active) return;
    activeWaits.add(qid);
    waitLatches.get(qid)?.();
    waitLatches.delete(qid);
  };
  const waitEntered = (qid: string) => activeWaits.has(qid)
    ? Promise.resolve()
    : new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { waitLatches.delete(qid); reject(new Error(`Waiter for ${qid} did not register`)); }, 3000);
      waitLatches.set(qid, () => { clearTimeout(timer); resolve(); });
    });
  const server=createAppServer({ config:{...loadConfig({PORT:'0',VOICE_MODE:mode,VOICE_STATE_DIR:dir,VOICE_SETTINGS_PATH:path.join(dir,'settings.json')}),transcriptGraceMs:0,transcriptMaxGraceMs:0},
    apiKey:'obviously-fake-question-api-key',hookToken:token,now:time.now,bridgeSetTimer:time.setTimer,bridgeClearTimer:time.clearTimer,
    WebSocketImpl:MockSocket as unknown as SidebandSocketConstructor,readManagedTerminalsImpl:async()=>[],readOrchestratorStatus:async()=>({state:'working'}),
    readTargetImpl:async()=>({state:'live',address:identity.terminalId,status:{app:'claude-code',state:'idle'}}),onQuestionWait,log:e=>logs.push(e),
    transport:{send:async r=>{requests.push(r);return {status:'sent'};}},
    fetchImpl:async()=>new Response(JSON.stringify({session:{id:'fixture-live'},transport:{type:'webrtc',sdp:'v=0\r\ns=fake\r\n'}}),{status:201}) });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async()=>{await server.shutdown();await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});rmSync(dir,{recursive:true,force:true});});
  const post=(route: string,data: unknown,headers: Record<string, string>={})=>fetch(url+route,{method:'POST',headers:{Authorization:`Bearer ${token}`,...headers},body:JSON.stringify(data)});
  const create=()=>post('/api/session',{sdp:'v=0\r\ns=fake-offer\r\n'},{Origin:url});
  const openVoiceTurn=async()=>{
    assert.equal((await create()).status,201);
    socket.emit({type:'session.input_transcript.delta',start_ms:1,end_ms:2,delta:'Choose a color.'});
    socket.emit({type:'session.delegation.created',offset_ms:2,delegation:{id:'fixture-request',target:'client'}});
    time.advance(1);await until(()=>requests.length===1);
    const ack=await post('/internal/hook/ack',{...identity,hookEvent:'UserPromptSubmit',id:requests[0].requestId});
    assert.equal(ack.status,200);time.advance(3000);
  };
  const transcript=(role: 'user' | 'assistant',text: string,start=time.now()-10000,end=start+100)=>socket.emit({type:`session.${role==='user'?'input':'output'}_transcript.delta`,start_ms:start,end_ms:end,delta:text});
  return {server,url,post,create,openVoiceTurn,waitEntered,time,logs,requests,dir,transcript,get socket(){return socket;}};
}

test('question endpoint accepts only top-level AskUserQuestion PreToolUse, with loopback hook auth',async t=>{
  const f=await fixture(t);
  for(const patch of [{toolName:'Bash'},{toolName:'PermissionRequest'},{toolName:'ExitPlanMode'},{toolName:'Trust'},{hookEvent:'PermissionRequest'},{agent_id:''}]) {
    const r=await f.post('/internal/question',{...body,...patch});assert.equal(r.status,400);
  }
  for(const headers of [{Authorization:'Bearer wrong'},{Origin:f.url,Authorization:''},{'X-Forwarded-For':'192.0.2.1'}] as Record<string, string>[]) assert.equal((await f.post('/internal/question',body,headers)).status,403);
  assert.equal((await fetch(f.url+'/internal/question',{headers:{Authorization:`Bearer ${token}`}})).status,405);
  assert.equal((await f.post('/internal/question/unknown',body)).status,404);
  const responses=await fixture(t,{mode:'responses'});assert.equal((await responses.post('/internal/question',body)).status,403);
});

test('no session, disabled feature, typed turn or wrong identity immediately falls through',async t=>{
  const f=await fixture(t);assert.equal((await f.post('/internal/question',body)).status,409);
  await f.create();assert.equal((await f.post('/internal/question',body)).status,409);
  const disabled=await fixture(t,{enabled:false});await disabled.openVoiceTurn();assert.equal((await disabled.post('/internal/question',body)).status,409);
  const live=await fixture(t);await live.openVoiceTurn();
  for(const patch of [{terminalId:'other'},{sessionId:'other'},{interactivePid:99}]) assert.equal((await live.post('/internal/question',{...body,...patch})).status,409);
  await live.post('/internal/hook/state',{...identity,hookEvent:'UserPromptSubmit'});
  assert.equal((await live.post('/internal/question',body)).status,409);
});

test('endpoint rejects malformed bindings and unsupported question shapes',async t=>{
  const f=await fixture(t);
  for(const patch of [{sessionId:''},{interactivePid:0},{toolUseId:''},{questionsHash:'wrong'},{questionsHash:'0'.repeat(64)},
    {questions:[]},{questions:[questions[0],questions[0]]},{questions:[{...questions[0],multiSelect:true}]}]) assert.equal((await f.post('/internal/question',{...body,...patch})).status,400);
});

test('real hook to HTTP to mocked voice completes only after read-back audio and a later yes',async t=>{
  const f=await fixture(t);await f.openVoiceTurn();
  const result=voiceAsk({input:{hook_event_name:'PreToolUse',tool_name:'AskUserQuestion',tool_use_id:body.toolUseId,session_id:identity.sessionId,tool_input:{questions}},
    env:{VOICE_STATE_DIR:f.dir,PORT:String((f.server.address() as AddressInfo).port)},identityImpl:async()=>identity});
  await until(()=>f.socket.sent.some(e=>Boolean(e.content?.includes('I have a question.'))));
  f.time.advance(1);f.transcript('user','two');f.time.advance(1500);
  assert.ok(f.socket.sent.at(-1)!.content!.includes('Green'));
  const start=f.time.now()-10000;
  f.transcript('assistant','Option two. Green. Say yes to confirm.',start,start+500);
  const audio=Buffer.alloc(32);for(let i=0;i<audio.length;i+=2)audio.writeInt16LE(10000,i);
  f.socket.emit({type:'session.output_audio.delta',start_ms:start,end_ms:start+500,delta:audio.toString('base64')});
  f.time.advance(1000);f.transcript('user','yes');f.time.advance(1500);
  const output=await result as { hookSpecificOutput: { updatedInput: { answers: Record<string, string> } } };
  assert.equal(output.hookSpecificOutput.updatedInput.answers['Which color?'],'Green');
  const log=f.logs.find(e=>e.event==='question.completed')!;assert.equal(log.outcome,'answered');assert.match(log.qid!,/^q-/);
  assert.ok(!JSON.stringify(f.logs).includes('Which color?'));assert.ok(!JSON.stringify(f.logs).includes('Green'));
});

test('75 second expiry, supersession, turn changes, stale hashes and duplicate waits reject answers',async t=>{
  const f=await fixture(t);await f.openVoiceTurn();
  const first=await (await f.post('/internal/question',body)).json() as { qid: string };
  assert.equal((await f.post(`/internal/question/${first.qid}/wait`,{...body,questionsHash:'0'.repeat(64)})).status,409);
  const old=f.post(`/internal/question/${first.qid}/wait`,body);
  await f.waitEntered(first.qid);
  assert.equal((await f.post(`/internal/question/${first.qid}/wait`,body)).status,409);
  const second=await(await f.post('/internal/question',{...body,toolUseId:'toolu_next'})).json() as { qid: string };
  assert.equal((await old).status,409);
  assert.equal((await f.post(`/internal/question/${first.qid}/wait`,body)).status,409);
  const nextBody={...body,toolUseId:'toolu_next'};
  const waiting=f.post(`/internal/question/${second.qid}/wait`,nextBody);
  await f.waitEntered(second.qid);
  f.time.advance(75000);
  const result=await waiting;assert.equal(result.status,200);assert.equal(((await result.json()) as { outcome: string }).outcome,'timeout');
  assert.equal((await f.post(`/internal/question/${second.qid}/wait`,nextBody)).status,409);
  const third=await(await f.post('/internal/question',{...body,toolUseId:'toolu_third'})).json() as { qid: string };
  const pending=f.post(`/internal/question/${third.qid}/wait`,{...body,toolUseId:'toolu_third'});
  await f.waitEntered(third.qid);
  await f.post('/internal/hook/state',{...identity,hookEvent:'Stop'});
  assert.equal((await pending).status,409);
});
