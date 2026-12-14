import test from 'node:test';
import assert from 'node:assert/strict';
import {STATES,INTENTS,assertState,can,transition,project} from '../Extension/Resources/review-machine.js';
import {representatives,step,psl,inspection} from './machine-fixtures.js';
const cases=representatives();
test('every declared semantic state has a reachable representative',()=>{
  assert.deepEqual([...cases.keys()].sort(),[...STATES].sort());
  for(const s of cases.values()) {assertState(s);assert.ok(Object.isFrozen(s.data));}
});
test('every state/user-intent pair is guarded, preserves invariants and shares UI availability',()=>{
  for(const s of cases.values()) for(const intent of INTENTS) {
    const allowed=can(s,intent),view=project(s);
    assert.equal(view.controls[intent],allowed,`${s.kind}/${intent}`);
    const next=transition(s,{type:intent,id:'intent',now:Date.now(),site:'rare.test',checked:true,value:'rare.test',open:true},psl);
    assertState(next);
    if(!allowed) {assert.equal(next.kind,s.kind);assert.equal(next.data.operation,s.data.operation);assert.equal(next.data.plan,s.data.plan);}
  }
});
test('only acknowledged rare selection can review and only review can confirm',()=>{
  for(const s of cases.values()) {
    assert.equal(can(s,'reviewDeletion'),s.kind==='rareAcknowledged');
    assert.equal(can(s,'confirmDeletion'),s.kind==='reviewingDeletion');
  }
});
test('late async callbacks cannot resurrect a cancelled operation or change a later owner',()=>{
  const old=cases.get('scanning'),invalid=step(old,'settingsChanged',{message:'Changed'});
  assert.equal(step(invalid,'scanCompleted',{id:'scan',payload:{}}),invalid);
  const saving=cases.get('savingSettings');assert.equal(step(saving,'saveSucceeded',{id:'old',inspection}),saving);
  const closed=cases.get('closed');assert.equal(step(closed,'saveSucceeded',{id:'save',inspection}),closed);
});
test('context invalidation while removal is pending keeps the run and rejects further removal transitions',()=>{
  const active=cases.get('removingCandidate'),stopped=step(active,'contextInvalidated',{message:'Revoked'});
  assert.equal(stopped.kind,'stoppingRemoval');assert.equal(stopped.data.run.id,active.data.run.id);
  assert.equal(stopped.data.operation.aborted,true);assert.equal(stopped.data.plan,null);
  assert.equal(step(stopped,'candidateExact',{id:'run'}),stopped);
});
test('save completion preserves the other field draft and errors without a fake user edit',()=>{
  const both=cases.get('editingBoth');const waiting=step(both,'saveTrusted',{id:'save'});
  const failed=step(waiting,'saveFailed',{id:'save',message:'Conflict'});
  assert.equal(failed.kind,'editingBoth');assert.equal(failed.data.drafts.limit,'100');assert.equal(failed.data.saveErrors.trusted,'Conflict');
});
test('unknown event and unknown state are programming errors rather than accidental transitions',()=>{
  assert.throws(()=>step(cases.get('readyEmpty'),'typo'),/Unknown event/);
  assert.throws(()=>assertState({kind:'impossible',data:{}}),/Unknown review state/);
  assert.equal(can(cases.get('readyEmpty'),'typo'),false);
});
