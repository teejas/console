import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { sanitizeMicrophones } from '../src/microphone-devices.mjs';

const plain = value => JSON.parse(JSON.stringify(value));
const flush = async () => { for(let i=0;i<8;i++) await Promise.resolve(); };
function fixture(settings = {}) {
  class Element {
    value='';textContent='';children=[];listeners={};disabled=false;
    append(...children){this.children.push(...children);}replaceChildren(...children){this.children=[...children];}
    addEventListener(name,fn){this.listeners[name]=fn;}
    set innerHTML(_value){throw new Error('device labels must remain text');}
  }
  const nodes = new Map(), get=id=>{if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id);};
  const patches=[],previews=[];let listener;
  let saved={appearance:{translucency:0.7},ptt:{modifier:'either',holdDelayMs:180,doubleTapMs:300,maxHoldMs:60000},muteShortcut:'Control+Alt+M',microphone:{deviceId:'default'},microphones:[],...settings};
  const api={load:async()=>saved,save:async patch=>{patches.push(plain(patch));saved={...saved,...patch};return saved;},previewAppearance:v=>previews.push(v),onMicrophones:fn=>{listener=fn;}};
  const context=vm.createContext({window:{consoleDesktopSettings:api},document:{getElementById:get,createElement:()=>new Element(),documentElement:{style:{setProperty(){}}}}});
  vm.runInContext(readFileSync(new URL('../src/settings.js',import.meta.url),'utf8'),context,{filename:fileURLToPath(new URL('../src/settings.js',import.meta.url))});
  return{get,patches,previews,context,update(devices){listener(devices);}};
}

test('Settings renders System default first, uses literal labels, and persists the selected input on save',async()=>{
  const f=fixture({microphone:{deviceId:'usb'},microphones:[{deviceId:'usb',label:'USB <b>input</b>'},{deviceId:'builtin',label:'Built-in input'}]});await flush();
  const select=f.get('microphone');assert.deepEqual(select.children.map(n=>n.value),['default','usb','builtin']);
  assert.equal(select.children[0].textContent,'System default');assert.equal(select.children[1].textContent,'USB <b>input</b>');assert.equal(select.value,'usb');
  select.value='builtin';f.get('settingsForm').listeners.submit({preventDefault(){}});await flush();
  assert.deepEqual(f.patches[0].microphone,{deviceId:'builtin'});
});
test('device list changes preserve the saved preference and unsaved settings while explaining a missing microphone',async()=>{
  const f=fixture({microphone:{deviceId:'usb'},microphones:[{deviceId:'usb',label:'USB input'}]});await flush();
  f.get('modifier').value='left';f.get('holdDelayMs').value='250';
  f.update([{deviceId:'builtin',label:'Built-in input'}]);
  assert.equal(f.get('microphone').value,'usb');assert.match(f.get('microphoneHint').textContent,/unavailable.*System default/);
  assert.equal(f.get('modifier').value,'left');assert.equal(f.get('holdDelayMs').value,'250');
  f.update([{deviceId:'usb',label:'USB input'}]);assert.doesNotMatch(f.get('microphoneHint').textContent,/unavailable/);
  f.get('resetButton').listeners.click();await flush();assert.deepEqual(f.patches.at(-1).microphone,{deviceId:'default'});
});
test('local device reports are bounded, copied, deduplicated, and contain no extra hardware metadata',()=>{
  const input=[{deviceId:'default',label:'Default'},{deviceId:'usb',label:'USB\ninput',groupId:'private-group'},{deviceId:'usb',label:'duplicate'}];
  const clean=sanitizeMicrophones(input);assert.deepEqual(clean,[{deviceId:'usb',label:'USBinput'}]);input[1].label='changed';assert.equal(clean[0].label,'USBinput');
  for(const value of [null,{},Array.from({length:65},()=>({deviceId:'id',label:''})),[{deviceId:'',label:'bad'}],[{deviceId:'id',label:42}],[{deviceId:'id',label:'x'.repeat(201)}]]) assert.equal(sanitizeMicrophones(value),null);
});
test('new device IPC retains the existing trusted-frame guards and Settings never requests media itself',()=>{
  const main=readFileSync(new URL('../src/main.mjs',import.meta.url),'utf8');
  assert.match(main,/ipcMain\.handle\('voice:microphone', event => \{\s*if \(!trusted\(event\)\)/);
  assert.match(main,/ipcMain\.on\('voice:microphones', \(event, value\) => \{\s*if \(!trusted\(event\)\)/);
  assert.doesNotMatch(readFileSync(new URL('../src/settings.js',import.meta.url),'utf8'),/getUserMedia|enumerateDevices/);
});
