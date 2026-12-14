import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {PublicSuffixList, trustedDomainsStamp, validateSnapshot, DEFAULT_VISIT_LIMIT} from "../Extension/Resources/core.js";
import {SettingsStore} from "../Extension/Resources/settings.js";
import {ReviewController} from "../Extension/Resources/review-controller.js";
import {ReviewLocks} from "../Extension/Resources/coordination.js";
import {SafariGateway, bounded} from "../Extension/Resources/safari.js";
class TestGateway extends SafariGateway {
  constructor(api){super(api,{state:'ready',pending:[],onBlocked:()=>{},flush:async()=>{},note:()=>{},bind:()=>{},run:async(_op,_ctx,body)=>body(),request:()=>api.runtime.sendNativeMessage()});}
}

import {executePlan} from "../Extension/Resources/cleanup.js";

const psl = new PublicSuffixList(readFileSync(new URL("../Extension/Resources/public_suffix_list.dat", import.meta.url), "utf8"));
const cookie = (domain = "rare.test") => ({domain, path:"/", name:"session", storeId:"default", secure:true, hostOnly:true, httpOnly:true, session:true});
const snapshot = () => ({schemaVersion:1, id:"one", profileID:"default", generatedAt:Date.now(), hosts:{"busy.test":{visits:57,uniquePages:1}}});
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise,resolve}; };
function fixture(initial = {trustedDomains:["trusted.test"],visitLimit:24}) {
  const saved = structuredClone(initial), listeners = new Set(), pending = new Map();
  const locks = {run(name, action) {
    const result = (pending.get(name) ?? Promise.resolve()).then(action);
    pending.set(name, result.catch(() => {})); return result;
  }};
  const storage = {
    async get() { return structuredClone(saved); },
    async set(patch) {
      const changes = {};
      for (const [key,newValue] of Object.entries(patch)) {
        changes[key] = {oldValue:saved[key],newValue}; saved[key] = structuredClone(newValue);
      }
      for (const listener of listeners) listener(changes,"local");
    }
  };
  const settings = new SettingsStore({storage, changes:{addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f)}, locks, psl});
  const gateway = {
    permission:async()=>{}, history:async()=>({snapshot:snapshot(),profileID:"default"}),
    cookies:{getAll:async()=>[cookie(),cookie("busy.test"),cookie("trusted.test")],remove:async()=>assert.fail("Unexpected removal")}
  };
  const controller = new ReviewController({gateway,settings,locks,psl});
  return {controller,settings,storage,gateway,saved,listeners,locks};
}

test("concurrent trust additions merge against latest settings without losing either", async () => {
  const {settings,saved} = fixture();
  await Promise.all([settings.addTrusted(["first.test"]), settings.addTrusted(["second.test"]),settings.setVisitLimit(40)]);
  assert.deepEqual(saved.trustedDomains,["first.test","second.test","trusted.test"]);
  assert.equal(saved.visitLimit,40);
});
test("stale trusted-list draft cannot overwrite another tab's saved addition", async () => {
  const {settings,saved} = fixture(); const original=await settings.read();
  await settings.addTrusted(["other.test"]);
  await assert.rejects(settings.replaceTrusted("mine.test",trustedDomainsStamp(original.trustedDomains)),/another tab/);
  assert.deepEqual(saved.trustedDomains,["other.test","trusted.test"]);
});
test("absent settings use defaults without writes; malformed saved values fail closed",async()=>{
  const f=fixture({}); assert.equal((await f.settings.read()).visitLimit,DEFAULT_VISIT_LIMIT); assert.deepEqual(f.saved,{});
  for (const patch of [{visitLimit:null},{trustedDomains:null},{trustedDomains:[42]},{visitLimit:"24"}])
    await assert.rejects(fixture({...{trustedDomains:[],visitLimit:24},...patch}).settings.read());
});
test("storage change during pending scan cannot resurrect stale selectable rows", async()=>{
  const f=fixture(), hold=deferred(), started=deferred();
  f.gateway.cookies.getAll=async()=>{started.resolve();return hold.promise;};
  const scanning=f.controller.initialize(); await started.promise;
  await f.storage.set({visitLimit:1}); hold.resolve([cookie()]); await scanning;
  assert.equal(f.controller.state.scan,null); assert.equal(f.controller.state.busy,false);
  assert.match(f.controller.state.message,/[Ss]ettings changed/);
});
test("old scan completion cannot replace a newer scan",async()=>{
  const f=fixture(), hold=deferred(), started=deferred(); let reads=0;
  f.gateway.cookies.getAll=async()=>{if(!reads++){started.resolve();return hold.promise;}return[cookie("new.test")];};
  const old=f.controller.initialize(); await started.promise;
  await f.storage.set({visitLimit:10}); await f.controller.scan();
  hold.resolve([cookie("old.test")]); await old;
  assert.deepEqual(f.controller.state.scan.rows.map(r=>r.site),["new.test"]);
  assert.equal(f.controller.state.scan.settings.visitLimit,10);
});
test("storage mismatch is caught even without a change event",async()=>{
  const f=fixture(); f.gateway.cookies.getAll=async()=>{f.saved.visitLimit=1;return[cookie()];};
  await f.controller.initialize(); assert.equal(f.controller.state.scan,null);
  assert.match(f.controller.state.message,/changed during/);
});
test("malformed null storage event invalidates a scan even at default visit limit",async()=>{
  const f=fixture({trustedDomains:[],visitLimit:5}); await f.controller.initialize();
  await f.storage.set({visitLimit:null}); assert.ok(f.controller.state.scan); assert.equal(f.controller.canReviewDeletion(),false);
});
test("closing a review invalidates pending reads and unsubscribes",async()=>{
  const f=fixture(),hold=deferred(),started=deferred();
  f.gateway.history=async()=>{started.resolve();return hold.promise;};
  const task=f.controller.initialize(); await started.promise; f.controller.dispose();
  hold.resolve({snapshot:snapshot(),profileID:"default"}); await task;
  assert.equal(f.controller.state.scan,null); assert.equal(f.listeners.size,0);
});
test("protected selection can be trusted through bulk action but never reviewed for deletion",async()=>{
  const f=fixture();await f.controller.initialize();f.controller.select("busy.test",true);f.controller.acknowledge(true);f.controller.review();
  assert.equal(f.controller.state.plan,null);
  await f.controller.trustSelected();
  assert.ok(f.saved.trustedDomains.includes("busy.test"));
  assert.equal(f.controller.state.scan.rows.find(r=>r.site==="busy.test").group,"trusted");
  assert.equal(f.controller.state.selected.size,0); assert.equal(f.controller.state.ack,false);
});
test("applying a limit moves groups and discards an already reviewed deletion",async()=>{
  const f=fixture(); await f.controller.initialize();
  f.controller.select("rare.test",true);f.controller.acknowledge(true);f.controller.review();assert.ok(f.controller.state.plan);
  f.controller.editLimit("0");assert.equal(f.controller.state.plan,null);assert.equal(f.controller.state.ack,false);
  await f.controller.applyLimit();
  assert.equal(f.controller.state.scan.rows.find(r=>r.site==="rare.test").group,"protected");
  assert.equal(f.controller.state.scan.rows.find(r=>r.site==="trusted.test").group,"trusted");
});
test("saving trusted edits preserves an unapplied threshold draft",async()=>{
  const f=fixture();await f.controller.initialize();f.controller.editLimit("100");f.controller.editTrusted("trusted.test\nnew.test");
  await f.controller.saveTrusted();assert.equal(f.controller.state.limitDraft,"100");assert.equal(f.controller.state.limitDirty,true);
  assert.equal(f.saved.visitLimit,24);assert.ok(f.saved.trustedDomains.includes("new.test"));
});
test("policy changes reuse dated evidence without a new history request",async()=>{
  const f=fixture();await f.controller.initialize();f.gateway.history=async()=>assert.fail("Policy changes must not require a rescan");
  f.controller.editLimit("30");await f.controller.applyLimit();assert.equal(f.saved.visitLimit,30);
  assert.ok(f.controller.state.scan);assert.equal(f.controller.state.scan.settings.visitLimit,30);
});
test("cleanup rechecks changed settings after a pending cookie lookup, before remove",async()=>{
  const f=fixture();await f.controller.initialize();f.controller.select("rare.test",true);f.controller.acknowledge(true);f.controller.review();
  f.gateway.cookies.getAll=async()=>{await f.storage.set({trustedDomains:["rare.test"]});return[cookie()];};
  await f.controller.confirm();assert.equal(f.controller.state.results.items[0].status,"stopped");assert.ok(f.controller.state.scan);assert.equal(f.controller.state.scan.rows[0].group,"trusted");assert.equal(f.controller.state.selected.size,0);
});
test("permission loss during verification cannot masquerade as successful absence",async()=>{
  let allowed=true,reads=0,removes=0;
  const result=await executePlan({plan:[cookie(),cookie("next.test")],authorize:async()=>{if(!allowed)throw new Error("Permission revoked");},api:{
    getAll:async()=>{if(reads++){allowed=false;return[];}return[cookie()];},remove:async()=>{removes++;}
  }});
  assert.equal(removes,1);assert.equal(result.length,1);assert.equal(result[0].status,"not verified");
});
test("lock unavailability fails before a settings mutation",async()=>{
  const locks=new ReviewLocks(undefined);await assert.rejects(locks.run("settings",()=>assert.fail()),/coordinate/);
});
test("waiting lock times out without executing the queued operation",async()=>{
  const locks=new ReviewLocks({request:(_,options)=>new Promise((resolve,reject)=>options.signal.addEventListener("abort",()=>reject(new Error("Abort"))))},5);
  await assert.rejects(locks.run("cleanup",()=>assert.fail()),/Another review tab/);
});
test("I/O adapter strips values before exposing cookies",async()=>{
  const gateway=new TestGateway({cookies:{getAll:async()=>[{...cookie(),value:"synthetic secret"}]}});
  assert.equal("value" in (await gateway.cookies.getAll({}))[0],false);
});
test("a stalled API request is bounded, without retry",async()=>{
  let calls=0;await assert.rejects(bounded(()=>{calls++;return new Promise(()=>{});},"Synthetic request",5),/timed out/);assert.equal(calls,1);
});
test("snapshot validators reject array dictionaries and absent profile identities",()=>{
  for (const value of [{...snapshot(),hosts:[{visits:0,uniquePages:1}]},{...snapshot(),profileID:undefined}])
    assert.throws(()=>validateSnapshot(value,value.profileID));
});

test("stale history preserves the supplied profile in the gateway and review controller",async()=>{
  const profileID="A229B8AC-C910-4DD1-884E-C14795D84E8C";
  const reply={protocolVersion:1,ok:true,historyStatus:"ready",profileID,snapshot:{...snapshot(),profileID,generatedAt:Date.now()-86_400_001}};
  const gateway=new TestGateway({permissions:{contains:async()=>true},cookies:{getAll:async()=>[cookie()],remove:async()=>assert.fail()},runtime:{sendNativeMessage:async()=>reply}});
  await assert.rejects(gateway.history(),error=>error.profileID===profileID && error.code==="history-stale");
  const f=fixture();f.controller.gateway=gateway;await f.controller.initialize();
  assert.equal(f.controller.state.profileID,profileID);assert.ok(f.controller.state.scan);assert.equal(f.controller.canReviewDeletion(),false);
  f.controller.select("rare.test",true);await f.controller.trustSelected();assert.ok(f.saved.trustedDomains.includes("rare.test"));
});
test("malformed native payload retains profile context and rejects unsupported protocol versions",async()=>{
  const profileID="default";
  for(const patch of [{snapshot:{...snapshot(),hosts:[]}},{protocolVersion:2}]){
    const gateway=new TestGateway({runtime:{sendNativeMessage:async()=>({ok:true,profileID,snapshot:snapshot(),...patch})}});
    await assert.rejects(gateway.history({allowStale:true}),error=>error.profileID===profileID);
  }
});
test("native failed publication exposes prior evidence only for inspection",async()=>{
  const gateway=new TestGateway({runtime:{sendNativeMessage:async()=>({protocolVersion:1,ok:false,profileID:"default",historyStatus:"failed",snapshot:snapshot(),error:"Refresh failed"})}});
  assert.equal((await gateway.history({allowStale:true})).status,"failed");
  await assert.rejects(gateway.history(),/Refresh failed/);
});
test("profile discovery is independent of invalid settings and denied cookie access",async()=>{
  const f=fixture({trustedDomains:[42],visitLimit:24});f.gateway.permission=async()=>{throw new Error("No website access");};
  await f.controller.initialize();assert.equal(f.controller.state.profileID,"default");assert.equal(f.controller.state.settings,null);
  assert.ok(f.controller.state.inspection.errors.trustedDomains);assert.equal(f.controller.canReviewDeletion(),false);
});
test("invalid visit limit can be deliberately repaired without replacing trusted domains",async()=>{
  const f=fixture({trustedDomains:["private.test"],visitLimit:"5"});await f.controller.initialize();
  assert.equal(f.controller.state.settings,null);assert.ok(f.controller.state.inspection.errors.visitLimit);
  f.controller.editLimit("12");await f.controller.applyLimit();
  assert.equal(f.saved.visitLimit,12);assert.deepEqual(f.saved.trustedDomains,["private.test"]);
  assert.equal(f.saved.settingsSchemaVersion,1);assert.equal(f.controller.canReviewDeletion(),true);
});
test("invalid trusted list can be repaired while preserving the valid visit limit",async()=>{
  const f=fixture({trustedDomains:["co.uk"],visitLimit:24});await f.controller.initialize();
  assert.ok(f.controller.state.inspection.errors.trustedDomains);assert.equal(f.controller.state.trustedDraft,"co.uk");
  f.controller.editTrusted("trusted.test");await f.controller.saveTrusted();
  assert.deepEqual(f.saved.trustedDomains,["trusted.test"]);assert.equal(f.saved.visitLimit,24);assert.equal(f.controller.canReviewDeletion(),true);
});
test("repairing one of two invalid fields leaves cleanup blocked until both are valid",async()=>{
  const f=fixture({trustedDomains:[42],visitLimit:null});await f.controller.initialize();
  f.controller.editLimit("10");await f.controller.applyLimit();assert.deepEqual(f.saved.trustedDomains,[42]);assert.equal(f.controller.state.settings,null);
  f.controller.editTrusted("trusted.test");await f.controller.saveTrusted();assert.equal(f.controller.canReviewDeletion(),true);
});
test("unknown settings schemas are not silently downgraded by repair",async()=>{
  const f=fixture({trustedDomains:["trusted.test"],visitLimit:5,settingsSchemaVersion:99});
  await assert.rejects(f.settings.setVisitLimit(10),/unsupported/);assert.equal(f.saved.settingsSchemaVersion,99);
});
test("discard reloads conflicting drafts without overwriting newer trust",async()=>{
  const f=fixture();await f.controller.initialize();f.controller.editTrusted("mine.test");
  await f.storage.set({trustedDomains:["other.test"]});await f.controller.saveTrusted();
  assert.match(f.controller.state.message,/another tab/);assert.equal(f.controller.state.dirty,true);
  await f.controller.discardEdits();assert.equal(f.controller.state.dirty,false);assert.equal(f.controller.state.trustedDraft,"other.test");
  assert.deepEqual(f.saved.trustedDomains,["other.test"]);
});
test("failed refresh retains evidence and allows trust but revokes deletion",async()=>{
  const f=fixture();await f.controller.initialize();const oldCookies=f.controller.state.scan.cookies;
  f.gateway.history=async()=>{const error=new Error("Refresh failed");error.profileID="default";throw error;};
  await f.controller.scan();assert.equal(f.controller.state.scan.cookies,oldCookies);assert.equal(f.controller.canReviewDeletion(),false);
  f.controller.select("busy.test",true);await f.controller.trustSelected();assert.ok(f.saved.trustedDomains.includes("busy.test"));
  assert.equal(f.controller.canReviewDeletion(),false);
});
test("a different profile discards previous-profile evidence",async()=>{
  const f=fixture();await f.controller.initialize();f.gateway.history=async()=>{const error=new Error("Missing summary");error.profileID="another-profile";throw error;};
  await f.controller.scan();assert.equal(f.controller.state.scan,null);assert.equal(f.controller.state.profileID,"another-profile");
});
test("pending writes retain their lock past the UI notice; later trust additions are preserved",async()=>{
  const f=fixture(),hold=deferred(),started=deferred(),noticed=deferred();await f.controller.initialize();
  const originalSet=f.storage.set;let calls=0;
  f.storage.set=async patch=>{if(calls++===0){started.resolve();await hold.promise;}await originalSet(patch);};
  f.settings.storage=new TestGateway({storage:{local:f.storage}}).storage;
  f.settings.pendingMilliseconds=5;
  f.controller.onChange=s=>{if(s.message.includes("still saving"))noticed.resolve();};
  f.controller.select("rare.test",true);const first=f.controller.trustSelected();await started.promise;
  let secondDone=false,readDone=false;
  const second=f.settings.addTrusted(["second.test"]).then(()=>{secondDone=true;});
  const read=f.settings.read().then(()=>{readDone=true;});
  await noticed.promise;assert.equal(f.controller.state.phase,"saving");assert.equal(f.controller.state.busy,true);
  assert.equal(secondDone,false);assert.equal(readDone,false);assert.equal(f.controller.canReviewDeletion(),false);
  hold.resolve();await Promise.all([first,second,read]);
  assert.deepEqual(f.saved.trustedDomains,["rare.test","second.test","trusted.test"]);
});
test("the Safari adapter exposes actual storage mutation completion to its lock owner",async()=>{
  const hold=deferred();let committed=false;
  const gateway=new TestGateway({storage:{local:{set:async()=>{await hold.promise;committed=true;}}}});
  let completed=false;const task=gateway.storage.set({visitLimit:1}).then(()=>{completed=true;});
  await Promise.resolve();assert.equal(completed,false);hold.resolve();await task;assert.equal(committed,true);
});
test("pending removal retains the cleanup lock and reports progress without retries",async()=>{
  const f=fixture(),hold=deferred(),started=deferred(),noticed=deferred();await f.controller.initialize();
  f.controller.pendingMilliseconds=5;f.controller.onChange=s=>{if(s.message.includes("still processing"))noticed.resolve();};
  let removed=false,calls=0;f.gateway.cookies.getAll=async()=>removed?[]:[cookie()];
  f.gateway.cookies.remove=async()=>{calls++;started.resolve();await hold.promise;removed=true;};
  f.controller.select("rare.test",true);f.controller.acknowledge(true);f.controller.review();const first=f.controller.confirm();
  await started.promise;let competing=false;const next=f.locks.run("cleanup",async()=>{competing=true;});
  await noticed.promise;assert.equal(competing,false);assert.equal(f.controller.state.phase,"deleting");assert.equal(calls,1);
  hold.resolve();await Promise.all([first,next]);assert.equal(f.controller.state.results.items[0].status,"removed");
});
test("known unsupported cookies are excluded explicitly before confirmation",async()=>{
  const f=fixture();const good=cookie(), partitioned={...cookie(),name:"partitioned",partitionKey:{topLevelSite:"https://other.test"}},badPath={...cookie(),name:"badPath",path:"/a/../b"};
  f.gateway.cookies.getAll=async()=>[good,partitioned,badPath];await f.controller.initialize();
  f.controller.select("rare.test",true);f.controller.acknowledge(true);f.controller.review();
  assert.equal(f.controller.state.plan.cookies.length,1);assert.equal(f.controller.state.plan.excluded.length,2);
  assert.equal(f.controller.state.plan.rows[0].group,"rare");
  const plan=f.controller.state.plan;
  assert.throws(()=>{plan.cookies[0].name="changed";},TypeError);
  assert.throws(()=>{plan.excluded[0].cookie.partitionKey.topLevelSite="https://changed.test";},TypeError);
  assert.throws(()=>{f.controller.state.scan.cookies[0].name="changed-after-review";},TypeError);
  assert.equal(plan.cookies[0].name,good.name);
  assert.equal(plan.rows[0].candidateCount,1);
});
test("a site with only unsupported cookies can be trusted but cannot open deletion review",async()=>{
  const f=fixture();f.gateway.cookies.getAll=async()=>[{...cookie(),storeId:undefined}];await f.controller.initialize();
  const row=f.controller.state.scan.rows[0];assert.equal(row.canTrust,true);assert.equal(row.canReviewDeletion,false);
  f.controller.select("rare.test",true);f.controller.acknowledge(true);f.controller.review();assert.equal(f.controller.state.plan,null);
  await f.controller.trustSelected();assert.ok(f.saved.trustedDomains.includes("rare.test"));
});

test('verified cleanup reconciles inventory and removes obsolete site rows',async()=>{
  const f=fixture();let inventory=[cookie()],calls=0;f.gateway.cookies.getAll=async()=>inventory;
  f.gateway.cookies.remove=async()=>{calls++;inventory=[];};
  await f.controller.initialize();f.controller.select('rare.test',true);f.controller.acknowledge(true);f.controller.review();await f.controller.confirm();
  assert.equal(calls,1);assert.equal(f.controller.state.kind,'resultsCurrent');assert.equal(f.controller.state.scan.rows.length,0);
  assert.equal(f.controller.state.results.items[0].status,'removed');assert.equal(f.controller.state.results.inventory,'refreshed');
});
test('failed reconciliation retains labeled evidence, outcome and no approval',async()=>{
  const f=fixture();let calls=0;f.gateway.cookies.getAll=async details=>{if(!details.url&&++calls>2)throw new Error('Inventory unavailable');return calls>1?[]:[cookie()];};
  f.gateway.cookies.remove=async()=>{};await f.controller.initialize();f.controller.select('rare.test',true);f.controller.acknowledge(true);f.controller.review();await f.controller.confirm();
  assert.equal(f.controller.state.kind,'resultsRetained');assert.equal(f.controller.state.results.inventory,'retained');assert.equal(f.controller.state.plan,null);
  assert.equal(f.controller.state.scan.rows.length,1);assert.equal(f.controller.canReviewDeletion(),false);
});
test('new blocked run owns fresh results instead of showing an earlier successful removal',async()=>{
  const f=fixture();let inventory=[cookie()];f.gateway.cookies.getAll=async()=>inventory;f.gateway.cookies.remove=async()=>{inventory=[];};
  await f.controller.initialize();f.controller.select('rare.test',true);f.controller.acknowledge(true);f.controller.review();await f.controller.confirm();const first=f.controller.state.results.id;
  inventory=[cookie('next.test')];await f.controller.scan();f.controller.select('next.test',true);f.controller.acknowledge(true);f.controller.review();
  f.controller.locks={run:async()=>{throw new Error('Another review tab is busy');}};await f.controller.confirm();
  const run=f.controller.state.results;assert.notEqual(run.id,first);assert.deepEqual(run.items,[]);assert.equal(run.status,'blocked');assert.deepEqual(run.sites,['next.test']);assert.match(run.error,/busy/);
});
test('save conflict stays visible with both independent drafts, including later edits',async()=>{
  const f=fixture();await f.controller.initialize();f.controller.editLimit('100');f.controller.editTrusted('mine.test');
  await f.storage.set({trustedDomains:['other.test']});await f.controller.saveTrusted();
  assert.match(f.controller.state.message,/another tab/);assert.match(f.controller.state.saveErrors.trusted,/another tab/);
  assert.equal(f.controller.state.limitDraft,'100');assert.equal(f.controller.state.trustedDraft,'mine.test');
  f.controller.editLimit('200');assert.match(f.controller.state.saveErrors.trusted,/another tab/);
  assert.deepEqual(f.saved.trustedDomains,['other.test']);
});
test('either field can save while the other draft survives and cleanup remains blocked',async()=>{
  const f=fixture();await f.controller.initialize();f.controller.editTrusted('mine.test');f.controller.editLimit('100');await f.controller.applyLimit();
  assert.equal(f.saved.visitLimit,100);assert.equal(f.controller.state.trustedDraft,'mine.test');assert.equal(f.controller.state.kind,'editingTrusted');assert.equal(f.controller.canReviewDeletion(),false);
});
test('expiry cancels visible approval, disables confirmation and explains recovery at the command boundary',async()=>{
  const f=fixture();await f.controller.initialize();f.controller.select('rare.test',true);f.controller.acknowledge(true);f.controller.review();
  f.controller.now=()=>Date.now()+86_400_010;await f.controller.confirm();
  assert.equal(f.controller.state.kind,'inspectionEmpty');assert.equal(f.controller.state.plan,null);assert.equal(f.controller.state.controls.confirmDeletion,false);assert.equal(f.controller.state.scanReady,false);
  assert.match(f.controller.state.message,/stale|expired|fresh history/i);assert.equal(f.controller.state.results,null);
});
test('expiry timer performs the same transition without another user command',async()=>{
  const f=fixture();const fixed=Date.now();f.gateway.history=async()=>({snapshot:{...snapshot(),generatedAt:fixed-86_399_980},profileID:'default'});
  await f.controller.initialize();await new Promise(resolve=>setTimeout(resolve,35));assert.equal(f.controller.state.scanReady,false);assert.equal(f.controller.state.kind,'inspectionEmpty');f.controller.dispose();
});
test('changing selection revokes acknowledgment and requires a new review',async()=>{
  const f=fixture();await f.controller.initialize();f.controller.select('rare.test',true);f.controller.acknowledge(true);f.controller.review();
  f.controller.select('busy.test',true);assert.equal(f.controller.state.kind,'mixedSelected');assert.equal(f.controller.state.plan,null);assert.equal(f.controller.state.ack,false);
  f.controller.select('busy.test',false);assert.equal(f.controller.state.kind,'rareSelected');f.controller.review();assert.equal(f.controller.state.plan,null);
});
test('permission invalidation during a pending mutation keeps ownership and stops the next candidate',async()=>{
  const f=fixture(),hold=deferred(),started=deferred();let count=0;
  f.gateway.cookies.getAll=async details=>details.url?[cookie()]:[cookie(),cookie('z-next.test')];
  f.gateway.cookies.remove=async()=>{count++;started.resolve();await hold.promise;};
  await f.controller.initialize();f.controller.select('rare.test',true);f.controller.select('z-next.test',true);f.controller.acknowledge(true);f.controller.review();const task=f.controller.confirm();await started.promise;
  f.controller.send({type:'contextInvalidated',message:'Permission revoked'});assert.equal(f.controller.state.kind,'stoppingRemoval');assert.equal(f.controller.isMutating,true);
  hold.resolve();await task;assert.equal(count,1);assert.equal(f.controller.state.results.items[0].status,'not verified');
});
test('own cookie notifications do not cancel removal; idle notifications revoke approval',async()=>{
  const f=fixture();let changed,inventory=[cookie()];f.gateway.watchCookies=listener=>{changed=listener;return()=>{};};f.gateway.cookies.getAll=async()=>inventory;
  f.gateway.cookies.remove=async()=>{inventory=[];changed();};await f.controller.initialize();
  f.controller.select('rare.test',true);f.controller.acknowledge(true);f.controller.review();changed();assert.equal(f.controller.state.plan,null);
  await f.controller.scan();f.controller.select('rare.test',true);f.controller.acknowledge(true);f.controller.review();await f.controller.confirm();assert.equal(f.controller.state.results.items[0].status,'removed');
});
test('contradictory failed native reply cannot mark evidence ready',async()=>{
  const gateway=new TestGateway({runtime:{sendNativeMessage:async()=>({ok:false,historyStatus:'ready',profileID:'default',snapshot:snapshot()})}});
  assert.equal((await gateway.history({allowStale:true})).status,'unavailable');
});
test('broad verification prevents a URL lookup discrepancy from claiming successful removal',async()=>{
  let queries=0;const [result]=await executePlan({plan:[cookie()],authorize:async()=>{},api:{getAll:async details=>details.url?(queries++?[]:[cookie()]):[cookie()],remove:async()=>{}}});
  assert.equal(result.status,'not verified');assert.equal(result.code,'still-present');
});
