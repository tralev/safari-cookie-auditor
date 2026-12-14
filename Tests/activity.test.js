import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
import {ActivityView} from '../Extension/Resources/activity.js';
import {ReviewView} from '../Extension/Resources/review-view.js';
import {ReviewController} from '../Extension/Resources/review-controller.js';
import {SettingsStore} from '../Extension/Resources/settings.js';
import {PublicSuffixList} from '../Extension/Resources/core.js';
const html=readFileSync(new URL('../Extension/Resources/review.html',import.meta.url),'utf8');
const settle=async view=>{for(let n=0;n<100;n++){await new Promise(r=>setTimeout(r,0));if(!view.working)return;}throw new Error('Activity did not settle');};
function fixture() {
  const dom=new JSDOM(html),doc=dom.window.document;doc.querySelectorAll('button,input,textarea').forEach(e=>e.disabled=true);
  const calls=[];
  const audit={state:'ready',pending:[],activity:async redacted=>{calls.push(['activity',redacted]);return {events:[{time:100,actor:'extension',operation:'cookieRead',stage:'succeeded',operationID:'synthetic',context:{domain:'<img src=x onerror=alert(1)>'}}],pending:[],retentionDays:30};},retention:async days=>calls.push(['retention',days]),clear:async()=>calls.push(['clear']),acknowledge:async ids=>calls.push(['acknowledge',ids])};
  const controller={isMutating:false,state:{scanReady:true},scan:async()=>calls.push(['scan']),auditRecovery:pending=>calls.push(['recovery',pending])};
  const locks={run:async(name,body)=>{calls.push(['lock',name]);return body();}};
  return {dom,doc,audit,controller,calls,view:new ActivityView(doc,audit,controller,locks)};
}
test('Activity enables its controls after startup and renders data only as text',async()=>{
  const f=fixture();assert.equal(f.doc.getElementById('activityDays').disabled,false);
  f.doc.getElementById('activityRefresh').click();await settle(f.view);
  assert.equal(f.doc.querySelectorAll('#activityRows img').length,0);
  assert.match(f.doc.getElementById('activityRows').textContent,/<img/);f.dom.window.close();
});
test('retention has an explicit bounds check and calls the native policy operation',async()=>{
  const f=fixture();f.doc.getElementById('activityDays').value='0';f.doc.getElementById('activityRetention').click();await settle(f.view);
  assert.equal(f.calls.some(c=>c[0]==='retention'),false);
  f.doc.getElementById('activityDays').value='7';f.doc.getElementById('activityRetention').click();await settle(f.view);
  assert.ok(f.calls.some(c=>c[0]==='retention'&&c[1]===7));f.dom.window.close();
});
test('recovery requires a fresh scan and acknowledges uncertainty without replaying removal',async()=>{
  const f=fixture();f.audit.activity=async()=>({events:[],pending:['interrupted-id'],retentionDays:30});
  await f.view.refresh();f.controller.state.scanReady=false;f.doc.getElementById('activityRecover').click();await settle(f.view);
  assert.equal(f.calls.some(c=>c[0]==='acknowledge'),false);
  f.controller.state.scanReady=true;f.doc.getElementById('activityRecover').click();await settle(f.view);
  assert.ok(f.calls.some(c=>c[0]==='acknowledge'&&c[1][0]==='interrupted-id'));
  assert.match(f.doc.getElementById('activityStatus').textContent,/Nothing was retried/);f.dom.window.close();
});
test('Activity cannot acknowledge or clear records during a running mutation',async()=>{
  const f=fixture();f.controller.isMutating=true;f.doc.getElementById('activityClear').click();await settle(f.view);
  assert.deepEqual(f.calls,[]);assert.match(f.doc.getElementById('activityStatus').textContent,/Wait/);f.dom.window.close();
});
test('a blocked journal disables Activity effects instead of silently resuming',async()=>{
  const f=fixture();f.audit.activity=async()=>{f.audit.state='blocked';throw new Error('Unavailable');};
  f.doc.getElementById('activityRefresh').click();await settle(f.view);
  assert.ok([...f.doc.querySelectorAll('#activity button')].every(b=>b.id==='activityRestore'||b.disabled));f.dom.window.close();
});
test('three alphabetic groups, relative threshold and bulk trust survive the security UI',async()=>{
  const dom=new JSDOM(html),doc=dom.window.document;
  const psl=new PublicSuffixList(readFileSync(new URL('../Extension/Resources/public_suffix_list.dat',import.meta.url),'utf8'));
  const saved={trustedDomains:['trusted.test'],visitLimit:5};const listeners=new Set();
  const storage={get:async()=>structuredClone(saved),set:async patch=>{Object.assign(saved,patch);listeners.forEach(f=>f(Object.fromEntries(Object.entries(patch).map(([k,v])=>[k,{newValue:v}])),'local'));}};
  const locks={run:async(_name,body)=>body()};
  const settings=new SettingsStore({storage,changes:{addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f)},locks,psl});
  const cookies=['z.test','b.test','a.test','trusted.test'].map(domain=>({domain,name:'session',path:'/',storeId:'fixture',secure:true,hostOnly:true,httpOnly:true,session:true}));
  const snapshot={schemaVersion:1,id:'fixture',profileID:'default',generatedAt:Date.now(),hosts:{'b.test':{visits:10,uniquePages:1},'a.test':{visits:6,uniquePages:1}}};
  const gateway={permission:async()=>{},history:async()=>({snapshot,profileID:'default'}),cookies:{getAll:async()=>cookies,remove:async()=>assert.fail('No removal in DOM regression')}};
  let view;const controller=new ReviewController({gateway,settings,locks,psl,onChange:s=>view.render(s)});view=new ReviewView(doc,controller);await controller.initialize();
  assert.equal(doc.querySelectorAll('.site-group').length,3);
  assert.deepEqual([...view.groups.get('protected').body.children].map(r=>r.dataset.site),['a.test','b.test']);
  controller.editLimit('8');await controller.applyLimit();
  assert.deepEqual([...view.groups.get('rare').body.children].map(r=>r.dataset.site),['a.test','z.test']);
  controller.select('b.test',true);await controller.trustSelected();
  assert.ok(saved.trustedDomains.includes('b.test'));assert.equal(doc.querySelectorAll('#trustSelected').length,1);
  controller.dispose();dom.window.close();
});
