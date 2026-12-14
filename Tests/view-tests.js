import {PublicSuffixList} from "../Extension/Resources/core.js";
import {SettingsStore} from "../Extension/Resources/settings.js";
import {ReviewLocks} from "../Extension/Resources/coordination.js";
import {ReviewController} from "../Extension/Resources/review-controller.js";
import {ReviewView} from "../Extension/Resources/review-view.js";
const result=document.getElementById("result"),checks=document.getElementById("checks");let passed=0;
function assert(value,message){if(!value)throw new Error(message);}
function pass(message){const li=document.createElement("li");li.className="pass";li.textContent=`PASS: ${message}`;checks.append(li);passed++;}
const tick=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
async function until(predicate){const end=performance.now()+5000;while(!predicate()){if(performance.now()>end)throw new Error("UI operation did not settle");await tick();}}
function fail(error){result.className="fail";result.textContent=`FAIL after ${passed} checks: ${error.message}`;const pre=document.createElement("pre");pre.textContent=error.stack;document.body.append(pre);}
window.addEventListener("error",event=>fail(event.error??new Error(event.message)));
window.addEventListener("unhandledrejection",event=>fail(event.reason));
try {
  const base=new URL("../Extension/Resources/",location.href);
  const html=(await (await fetch(new URL("review.html",base))).text()).replace(/<script[^>]*>[\s\S]*?<\/script>/gu,"").replace('<head>','<head><base href="'+base.href+'">');
  const frame=document.createElement("iframe");const loaded=new Promise(resolve=>frame.addEventListener("load",resolve,{once:true}));frame.srcdoc=html;document.body.append(frame);await loaded;
  const doc=frame.contentDocument;
  const psl=new PublicSuffixList(await (await fetch(new URL("public_suffix_list.dat",base))).text());
  const cookies=[],hosts={};const cookie=(domain,name="session",patch={})=>({domain,name,path:"/",storeId:"synthetic",secure:true,hostOnly:true,httpOnly:true,session:true,...patch});
  for(let n=0;n<60;n++){const domain=`site-${String(n).padStart(2,"0")}.test`;cookies.push(cookie(domain));hosts[domain]={visits:50,uniquePages:1};}
  cookies.push(cookie("trusted.test"),cookie("rare.test"),cookie("excluded.test"),cookie("excluded.test","partitioned",{partitionKey:{topLevelSite:"https://other.test"}}),cookie("no-store.test","session",{storeId:undefined}));
  const saved={trustedDomains:["trusted.test"],visitLimit:50},listeners=new Set();
  const storage={get:async()=>structuredClone(saved),set:async patch=>{const changes={};for(const [key,newValue] of Object.entries(patch)){changes[key]={newValue};saved[key]=structuredClone(newValue);}listeners.forEach(listener=>listener(changes,"local"));}};
  const locks=new ReviewLocks(navigator.locks);
  const settings=new SettingsStore({storage,changes:{addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f)},locks,psl});
  let stale=false;
  const gateway={permission:async()=>{},history:async()=>({snapshot:{schemaVersion:1,id:"synthetic",profileID:"default",generatedAt:Date.now()-(stale?86_400_001:0),hosts},profileID:"default",status:stale?"stale":"ready",message:stale?"Synthetic stale history":undefined}),cookies:{getAll:async()=>cookies,remove:async()=>{throw new Error("DOM tests must not remove cookies");}}};
  let view;const controller=new ReviewController({gateway,settings,locks,psl,onChange:s=>view.render(s)});view=new ReviewView(doc,controller);await controller.initialize();await tick();
  assert(doc.querySelectorAll(".site-group").length===3,"Expected exactly three groups");
  const group=view.groups.get("protected"),sites=[...group.body.children].map(tr=>tr.dataset.site);
  assert(sites.join()===sites.toSorted((a,b)=>a.localeCompare(b)).join(),"Protected is not alphabetical");
  assert(doc.getElementById("trustSelected").textContent==="Add selected sites to trusted","Bulk trust button changed");
  pass("Three groups, alphabetical rows and one bulk Add selected sites to trusted button");

  const record=view.sites.get("site-45.test");record.tr.scrollIntoView({block:"center"});await tick();record.checkbox.focus({preventScroll:true});
  const wrapper=group.wrapper,before=wrapper.scrollTop;assert(before>100,"Fixture must be scrolled before selection");record.checkbox.click();await tick();
  assert(group.wrapper===wrapper,"Scroll wrapper was replaced");assert(view.sites.get("site-45.test").checkbox===record.checkbox,"Selected row was replaced");
  assert(doc.activeElement===record.checkbox,"Checkbox focus was lost");assert(Math.abs(wrapper.scrollTop-before)<2,"Selection changed scroll position");
  assert(!doc.getElementById("trustSelected").disabled,"Protected selection cannot be trusted");controller.acknowledge(true);assert(doc.getElementById("review").disabled,"Protected selection enabled deletion");
  pass("Deep-list selection retains DOM identity, scroll position and keyboard focus; Protected deletion stays blocked");

  doc.getElementById("trustSelected").click();await until(()=>controller.state.phase==="idle" && saved.trustedDomains.includes("site-45.test"));await tick();
  assert(view.sites.get("site-45.test").tr.parentNode===view.groups.get("trusted").body,"Trust did not move the site");
  assert(wrapper.scrollTop>100,"Trusting reset the group to its beginning");assert(controller.state.selected.size===0 && !controller.state.ack,"Trusting did not clear approval");
  assert(doc.getElementById("whitelist").value.includes("site-45.test"),"Saved trust is not visible in list");
  pass("Bulk trusting moves the site, updates saved rules and retains a useful list position");

  const input=doc.getElementById("visitLimit");input.value="100";input.dispatchEvent(new Event("input",{bubbles:true}));doc.getElementById("applyVisitLimit").click();
  await until(()=>controller.state.phase==="idle" && saved.visitLimit===100);await tick();
  assert(view.sites.get("site-44.test").tr.parentNode===view.groups.get("rare").body,"Raising threshold did not move site to Rarely visited");
  assert(view.sites.get("site-45.test").tr.parentNode===view.groups.get("trusted").body,"Threshold moved a trusted site");
  input.value="50";input.dispatchEvent(new Event("input",{bubbles:true}));doc.getElementById("applyVisitLimit").click();await until(()=>controller.state.phase==="idle" && saved.visitLimit===50);
  assert(view.sites.get("site-44.test").tr.parentNode===group.body,"Lowering threshold did not restore Protected");
  for(const g of view.groups.values()){const names=[...g.body.children].map(tr=>tr.dataset.site);assert(names.join()===names.toSorted((a,b)=>a.localeCompare(b)).join(),"Regrouping lost alphabetical order");}
  pass("Threshold changes regroup only non-trusted sites, clear approval and preserve alphabetical order");

  const filter=doc.getElementById("filter");filter.value="excluded.test";filter.dispatchEvent(new Event("input",{bubbles:true}));
  view.sites.get("excluded.test").checkbox.click();controller.acknowledge(true);controller.review();
  assert(controller.state.plan.cookies.length===1 && controller.state.plan.excluded.length===1,"Candidate/exclusion counts are wrong");
  assert(doc.getElementById("planExcluded").children.length===1 && !doc.getElementById("planExcluded").hidden,"Known exclusion is not visible before confirmation");
  controller.cancelReview();controller.clearSelection();filter.value="no-store.test";filter.dispatchEvent(new Event("input",{bubbles:true}));view.sites.get("no-store.test").checkbox.click();controller.acknowledge(true);
  assert(doc.getElementById("review").disabled && !doc.getElementById("trustSelected").disabled,"Unsupported-only site action availability is wrong");
  pass("Deletion review lists known exclusions; unsupported-only sites remain trustable but cannot enter deletion review");

  controller.clearSelection();await storage.set({visitLimit:"invalid"});await controller.scan();
  assert(!doc.getElementById("settingsError").hidden,"Invalid settings need a visible repair message");assert(!doc.getElementById("applyVisitLimit").disabled,"Valid repair is disabled");
  const trustedBefore=JSON.stringify(saved.trustedDomains);input.value="50";input.dispatchEvent(new Event("input",{bubbles:true}));doc.getElementById("applyVisitLimit").click();await until(()=>controller.state.phase==="idle" && saved.visitLimit===50);
  assert(JSON.stringify(saved.trustedDomains)===trustedBefore,"Repair replaced trusted rules");assert(controller.canReviewDeletion(),"Repaired settings did not complete a fresh scan");
  const list=doc.getElementById("whitelist");list.value="draft.test";list.dispatchEvent(new Event("input",{bubbles:true}));assert(!doc.getElementById("discard").hidden,"No way to discard a draft");doc.getElementById("discard").click();await until(()=>controller.state.phase==="idle" && !controller.state.dirty);
  assert(!list.value.includes("draft.test"),"Discard did not reload saved settings");
  pass("Invalid setting can be repaired through the UI without resetting trust; draft edits can be discarded");

  stale=true;await controller.scan();assert(controller.state.profileID==="default" && !!controller.state.scan,"Stale evidence lost context");
  assert(!controller.canReviewDeletion() && doc.getElementById("review").disabled,"Stale evidence enabled cleanup");
  pass("Stale history retains profile and evidence while deletion is disabled");
  await Promise.all([settings.addTrusted(["concurrent-a.test"]),settings.addTrusted(["concurrent-b.test"])]);
  assert(saved.trustedDomains.includes("concurrent-a.test") && saved.trustedDomains.includes("concurrent-b.test"),"Native Web Locks lost a concurrent addition");
  pass("Browser Web Locks serialize concurrent trust additions");
  stale=false;
  let syntheticInventory=[cookie('diagnostic.test')],lookupMismatch=true,removes=0;
  gateway.cookies.getAll=async details=>details.url&&lookupMismatch?[]:syntheticInventory;
  gateway.cookies.remove=async()=>{removes++;syntheticInventory=[];};
  await controller.scan();filter.value='diagnostic.test';filter.dispatchEvent(new Event('input',{bubbles:true}));
  view.sites.get('diagnostic.test').checkbox.click();doc.getElementById('diagnose').click();await until(()=>controller.state.kind!=='diagnosing');
  assert(doc.getElementById('diagnosticRows').textContent.includes('lookup-empty'),'Missing distinct lookup diagnosis');
  assert(doc.getElementById('diagnosticRows').textContent.includes('Broad before/after: 1/1'),'Missing broad inventory evidence');
  assert(removes===0,'Read-only diagnostic called removal');
  pass('Read-only lookup diagnostic visibly distinguishes URL lookup failure from broad inventory presence');

  doc.getElementById('ack').click();doc.getElementById('review').click();assert(!doc.getElementById('confirmation').hidden,'Confirmation should be visible');
  controller.now=()=>Date.now()+86_400_010;controller.checkFreshness();
  assert(doc.getElementById('confirmation').hidden&&doc.getElementById('confirm').disabled,'Expiry left usable confirmation');
  assert(doc.getElementById('status').textContent.includes('fresh history'),'Expiry has no recovery message');
  pass('Evidence expiry removes confirmation and displays recovery without a click');

  controller.now=()=>Date.now();lookupMismatch=false;await controller.scan();view.sites.get('diagnostic.test').checkbox.click();doc.getElementById('ack').click();doc.getElementById('review').click();doc.getElementById('confirm').click();await until(()=>controller.state.kind==='resultsCurrent');
  assert(removes===1&&!view.sites.has('diagnostic.test'),'Successful synthetic deletion retained an obsolete row');
  assert(doc.getElementById('resultSummary').textContent.includes('Inventory: refreshed'),'No reconciliation outcome shown');
  pass('Verified synthetic removal refreshes table and counts while keeping run-scoped results');

  const firstRun=controller.state.results.id;syntheticInventory=[cookie('second.test')];await controller.scan();controller.select('second.test',true);controller.acknowledge(true);controller.review();
  const originalLocks=controller.locks;controller.locks={run:async()=>{throw new Error('Synthetic lock unavailable');}};await controller.confirm();controller.locks=originalLocks;
  assert(controller.state.results.id!==firstRun&&doc.getElementById('resultRows').children.length===0,'New blocked run displayed prior removal');
  assert(doc.getElementById('resultSummary').textContent.includes('Synthetic lock unavailable'),'Blocked run has no visible reason');
  pass('Blocked cleanup replaces previous success with the new run scope and failure');

  controller.editLimit('100');controller.editTrusted('draft.test');await storage.set({trustedDomains:[...saved.trustedDomains,'other-tab.test']});await controller.saveTrusted();
  assert(doc.getElementById('settingsError').textContent.includes('another tab'),'Save conflict hidden by threshold draft');
  assert(input.value==='100'&&list.value==='draft.test','Independent drafts lost');
  pass('Save conflict remains visible while both field drafts are preserved');
  controller.dispose();result.className="pass";result.textContent=`PASS — ${passed} DOM and browser-coordination checks. No real cookies deleted.`;
} catch(error){fail(error);}
