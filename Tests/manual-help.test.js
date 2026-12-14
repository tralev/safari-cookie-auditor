import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
import {ReviewView} from '../Extension/Resources/review-view.js';
import {diagnoseCookies, executePlan} from '../Extension/Resources/cleanup.js';

const html=readFileSync(new URL('../Extension/Resources/review.html',import.meta.url),'utf8');
const cookie={domain:'.example.test',name:'cf_clearance',path:'/',storeId:'fixture',secure:true,httpOnly:true,hostOnly:false,session:false};
const api={getAll:async details=>details.url?[]:[cookie],remove:async()=>assert.fail('An empty lookup must never remove a cookie')};
function fixture(t) {
  const dom=new JSDOM(html);t.after(()=>dom.window.close());
  return {doc:dom.window.document,view:new ReviewView(dom.window.document,{})};
}

test('a stable URL mismatch offers per-cookie Safari instructions; an exact lookup or disappearance does not',async t=>{
  const {doc,view}=fixture(t),results=await diagnoseCookies(api,[cookie]);
  view.renderDiagnostics(results);
  const help=doc.querySelector('#diagnosticRows .manual-removal-help');
  assert.ok(help);assert.match(help.textContent,/Safari → Settings → Privacy → Manage Website Data/);
  assert.match(help.textContent,/“example.test”/);assert.match(help.textContent,/other website data/);
  assert.match(help.textContent,/may sign you out/);assert.match(help.textContent,/scan again/);
  view.renderDiagnostics(await diagnoseCookies({getAll:async()=>[cookie]},[cookie]));
  assert.equal(doc.querySelectorAll('.manual-removal-help').length,0);
  let reads=0;
  view.renderDiagnostics(await diagnoseCookies({getAll:async()=>reads++?[]:[cookie]},[cookie]));
  assert.equal(doc.querySelectorAll('.manual-removal-help').length,0);
});

test('a skipped cleanup offers manual removal without executing it or rendering cookie metadata as HTML',async t=>{
  const {doc,view}=fixture(t);
  const items=await executePlan({api,plan:[cookie],authorize:async()=>{}});
  assert.equal(items[0].status,'skipped');assert.equal(items[0].code,'lookup-empty');
  const run={id:'fixture',startedAt:Date.now(),profileID:'fixture',sites:['example.test'],status:'complete',inventory:'refreshed',selectedCount:1,items};
  view.renderResults(run);
  assert.equal(doc.querySelectorAll('#resultRows .manual-removal-help').length,1);
  assert.match(doc.getElementById('resultSummary').textContent,/0 removals verified/);
  view.renderResults({...run,items:[{...items[0],domain:'.<img src=x onerror=alert(1)>'}]});
  assert.equal(doc.querySelectorAll('#resultRows img').length,0);
  assert.match(doc.querySelector('#resultRows .manual-removal-help').textContent,/<img/);
  for(const item of [{status:'removed',code:'absence-verified'},{status:'skipped',code:'metadata-changed'},{status:'stopped',code:'authorization-changed'}]) {
    view.renderResults({...run,items:[{...items[0],...item}]});
    assert.equal(doc.querySelectorAll('#resultRows .manual-removal-help').length,0);
  }
});
