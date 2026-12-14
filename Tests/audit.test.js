import test from 'node:test';
import assert from 'node:assert/strict';
import {AuditClient} from '../Extension/Resources/audit.js';
import {SafariGateway,bounded} from '../Extension/Resources/safari.js';
import {representatives,step} from './machine-fixtures.js';
import {can} from '../Extension/Resources/review-machine.js';
function fixture() {
  const messages=[];let fail='';let pending=[];
  const audit=new AuditClient(async message=>{
    messages.push(structuredClone(message));
    if(message.type===fail)throw new Error('SYNTHETIC_SECRET_ERROR');
    return {auditOK:true,protocolVersion:1,profileID:'default',operationID:crypto.randomUUID(),pending};
  },{timeout:100});
  return {audit,messages,setFailure:type=>{fail=type;},setPending:value=>{pending=value;}};
}
test('no data effect is possible before the audit service opens',async()=>{
  const f=fixture();let calls=0;
  await assert.rejects(f.audit.run('cookieRead',{},()=>calls++));assert.equal(calls,0);
});
test('durable start precedes effect and durable outcome precedes returning success',async()=>{
  const f=fixture();await f.audit.open();
  const result=await f.audit.run('cookieRemove',{},()=>{assert.equal(f.messages.at(-1).type,'audit.begin');return 42;});
  assert.equal(result,42);assert.equal(f.messages.at(-1).type,'audit.finish');
});
test('failed intent append prevents the effect and blocks all future operations',async()=>{
  const f=fixture();await f.audit.open();f.setFailure('audit.begin');let calls=0;
  await assert.rejects(f.audit.run('cookieRemove',{},()=>calls++));
  assert.equal(calls,0);assert.equal(f.audit.state,'blocked');
  await assert.rejects(f.audit.run('cookieRead',{},()=>calls++));assert.equal(calls,0);
});
test('failed outcome append cannot return success or retry a performed effect',async()=>{
  const f=fixture();await f.audit.open();f.setFailure('audit.finish');let calls=0;
  await assert.rejects(f.audit.run('cookieRemove',{},()=>calls++));
  assert.equal(calls,1);assert.equal(f.audit.state,'blocked');
});
test('policy and cookie canaries never reach native journal messages',async()=>{
  const f=fixture();await f.audit.open();let change;
  const raw={domain:'example.test',name:'SECRET_NAME',value:'SECRET_VALUE',path:'/SECRET_PATH',storeId:'default',secure:true,hostOnly:true};
  const gateway=new SafariGateway({cookies:{getAll:async()=>[raw],remove:async()=>null,onChanged:{addListener:fn=>{change=fn;},removeListener:()=>{}}}},f.audit);
  const cookies=await gateway.cookies.getAll({});assert.equal('value' in cookies[0],false);
  let received;const unsubscribe=await gateway.watchCookies((...args)=>{received=args;});change({cookie:raw});await f.audit.flush();
  assert.deepEqual(received,[]);unsubscribe();await f.audit.flush();
  await assert.rejects(f.audit.run('cookieRead',{},()=>{throw new Error('SECRET_ERROR');}));
  assert.doesNotMatch(JSON.stringify(f.messages),/SECRET/);
});
test('UI intent records are flushed before a following data effect',async()=>{
  const f=fixture();await f.audit.open();f.audit.note('uiIntent',{intent:'confirmDeletion'});
  await f.audit.run('cookieRemove',{},()=>{
    assert.equal(f.messages.filter(m=>m.type==='audit.finish').length,1);
    assert.equal(f.messages.at(-1).operation,'cookieRemove');
  });
});
test('a browser read that completes after caller timeout still records its outcome',async()=>{
  const f=fixture();await f.audit.open();let finish;
  const slow=new Promise(resolve=>{finish=resolve;});
  const operation=f.audit.run('cookieRead',{},()=>slow);
  await assert.rejects(bounded(()=>operation,'Fixture read',2),/timed out/);
  assert.equal(f.messages.filter(m=>m.type==='audit.finish').length,0);
  finish([]);await operation;assert.equal(f.messages.at(-1).type,'audit.finish');
});
test('reopened session requires explicit acknowledgment before new deletion',async()=>{
  const f=fixture();f.setPending(['interrupted']);await f.audit.open();let calls=0;
  await f.audit.run('cookieRead',{},()=>calls++);
  await assert.rejects(f.audit.run('cookieRemove',{},()=>calls++,{mutation:true}),/interrupted/);
  assert.equal(calls,1);await f.audit.acknowledge(['interrupted']);
  await f.audit.run('cookieRemove',{},()=>calls++,{mutation:true});assert.equal(calls,2);
});
test('audit failure revokes approval in every reachable nonclosed workflow state',()=>{
  for(const state of representatives().values()) {
    if(state.kind==='closed')continue;
    const blocked=step(state,'auditUnavailable');assert.equal(blocked.kind,'auditBlocked');assert.equal(blocked.data.plan,null);
    for(const intent of ['scan','confirmDeletion','saveTrusted','applyLimit','select'])assert.equal(can(blocked,intent),false);
  }
});
test('learning about an interrupted removal cancels a visible approval',()=>{
  const state=representatives().get('reviewingDeletion');const next=step(state,'auditRecoveryChanged',{pending:true});
  assert.equal(next.data.plan,null);assert.equal(can(next,'confirmDeletion'),false);
});
test('a delayed journal start cannot authorize an effect after another append failed',async()=>{
  let resolve;const start=new Promise(r=>{resolve=r;});
  const audit=new AuditClient(async msg=>msg.type==='audit.begin'?start:{auditOK:true,protocolVersion:1,pending:[]});
  await audit.open();let calls=0;const work=audit.run('cookieRead',{},()=>calls++);
  await new Promise(r=>setTimeout(r,0));audit.block();resolve({auditOK:true,protocolVersion:1,operationID:crypto.randomUUID()});
  await assert.rejects(work);assert.equal(calls,0);
});

test('authority is rechecked after the durable removal intent, before calling Safari',async()=>{
  const f=fixture();await f.audit.open();let calls=0;
  const gateway=new SafariGateway({cookies:{remove:()=>calls++}},f.audit);
  await assert.rejects(gateway.cookies.remove({url:'https://example.test/',name:'session',storeId:'default'},{authorize:async()=>{throw new Error('Review changed');}}));
  assert.equal(calls,0);assert.equal(f.messages.at(-1).stage,'skipped');assert.equal(f.messages.at(-1).context.code,'guard-rejected');
});
test('the synchronous authority guard closes the gap after asynchronous revalidation',async()=>{
  const f=fixture();await f.audit.open();let calls=0;
  await assert.rejects(f.audit.run('cookieRemove',{},()=>calls++,{authorize:async()=>{},beforeEffect:()=>{throw new Error('Changed');}}));
  assert.equal(calls,0);
});
