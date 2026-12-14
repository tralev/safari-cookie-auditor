import test from 'node:test';
import assert from 'node:assert/strict';
import {compareLookup,diagnoseCookies,executePlan} from '../Extension/Resources/cleanup.js';
const cookie={domain:'.example.test',name:'cf_clearance',path:'/',storeId:'default',secure:true,httpOnly:true,hostOnly:false,session:false,expirationDate:2000000000};
test('empty, ambiguous and changed lookups have different metadata-only diagnostics and never remove',async()=>{
  for(const [matches,code] of [[[],'lookup-empty'],[[cookie,cookie],'lookup-ambiguous'],[[{...cookie,httpOnly:false}],'metadata-changed']]) {
    const [result]=await executePlan({plan:[cookie],authorize:async()=>{},api:{getAll:async()=>matches,remove:async()=>assert.fail('Must not remove')}});
    assert.equal(result.code,code);assert.equal(result.matchCount,matches.length);
  }
  assert.deepEqual(compareLookup(cookie,[{...cookie,httpOnly:false,value:'SECRET'}]).changedFields,['httpOnly']);
  assert.ok(!JSON.stringify(compareLookup(cookie,[{...cookie,value:'SECRET'}])).includes('SECRET'));
});
test('read-only diagnosis separates stable URL lookup mismatch from disappearance and has no removal capability',async()=>{
  const api={getAll:async details=>details.url?[]:[{...cookie,value:'SECRET'}]};
  const [result]=await diagnoseCookies(api,[cookie]);
  assert.equal(result.code,'lookup-empty');assert.equal(result.stable,true);assert.equal(result.byName.length,1);assert.equal(result.urlOnly.length,0);
  assert.match(result.diagnosis,/absent from URL/);assert.ok(!JSON.stringify(result).includes('SECRET'));
  let reads=0;const [changed]=await diagnoseCookies({getAll:async()=>reads++?[]:[cookie]},[cookie]);assert.equal(changed.stable,false);assert.match(changed.diagnosis,/changed|disappeared/);
});
