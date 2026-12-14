import {fingerprint, identity, metadata, removalDetails} from './core.js';

export function compareLookup(expected,rawMatches) {
  const matches=rawMatches.map(metadata),expectedMetadata=metadata(expected);
  const changedFields=matches.length===1?Object.keys(expectedMetadata).filter(key=>JSON.stringify(matches[0][key])!==JSON.stringify(expectedMetadata[key])):[];
  const code=matches.length===0?'lookup-empty':matches.length>1?'lookup-ambiguous':changedFields.length?'metadata-changed':'exact';
  const reason=code==='lookup-empty'?'Safari’s URL/name/store lookup returned no cookies.'
    :code==='lookup-ambiguous'?`Safari’s URL/name/store lookup returned ${matches.length} cookies; a unique target is required.`
    :code==='metadata-changed'?`Reviewed metadata changed: ${changedFields.join(', ')}.`:'Exactly one cookie matches the reviewed metadata.';
  return {code,reason,matchCount:matches.length,changedFields,matches};
}

/** Read-only comparison. Cookie values are stripped even with a non-Safari test adapter. */
export async function diagnoseCookies(api,expectedCookies) {
  const before=(await api.getAll({})).map(metadata),results=[];
  for(const raw of expectedCookies) {
    const expected=metadata(raw);
    try {
      const details=removalDetails(expected);
      const targeted=compareLookup(expected,await api.getAll(details));
      const byName=(await api.getAll({name:details.name,storeId:details.storeId})).map(metadata).filter(c=>identity(c)===identity(expected));
      const urlOnly=(await api.getAll({url:details.url,storeId:details.storeId})).map(metadata).filter(c=>identity(c)===identity(expected));
      results.push({expected,query:details,...targeted,broadBefore:before.filter(c=>identity(c)===identity(expected)),byName,urlOnly});
    } catch(error) { results.push({expected,code:'lookup-error',reason:error.message}); }
  }
  const after=(await api.getAll({})).map(metadata);
  return results.map(result=>{
    const broadAfter=after.filter(c=>identity(c)===identity(result.expected));
    const stable=result.broadBefore?.length===1 && broadAfter.length===1 && fingerprint(result.broadBefore[0])===fingerprint(broadAfter[0]);
    const diagnosis=result.code==='lookup-empty'&&stable?'Stable cookie in broad inventory, absent from URL lookup. Safari cannot safely target this cookie with the documented URL removal API.'
      :!stable?'Cookie inventory changed or the cookie disappeared during the check. Scan again.':result.reason;
    return {...result,broadAfter,stable,diagnosis};
  });
}

/** Recheck authorization across every async boundary; never retry a mutation. */
export async function executePlan({api,plan,authorize,assertCurrent=()=>{},onEvent=()=>{}}) {
  const results=[];
  for(const expected of plan) {
    let result={domain:expected.domain,name:expected.name,status:'skipped',reason:'',code:null};
    let attempted=false,authorizing=false;
    const check=async()=>{authorizing=true;await authorize(expected);authorizing=false;};
    try {
      onEvent({type:'candidateChecking'});
      await check();
      const details=removalDetails(expected),comparison=compareLookup(expected,await api.getAll(details));
      if(comparison.code!=='exact') result={...result,...comparison};
      else {
        await check();
        onEvent({type:'candidateExact'});
        attempted=true;
        await api.remove(details,{authorize:check,beforeEffect:assertCurrent});
        onEvent({type:'removalSettled'});
        await check();
        const remaining=(await api.getAll(details)).map(metadata);
        await check();
        // Broad verification catches Safari disagreements between URL lookup and inventory.
        const inventory=(await api.getAll({})).map(metadata);
        await check();
        if([...remaining,...inventory].some(cookie=>identity(cookie)===identity(expected))) {
          result.status='not verified';result.code='still-present';
          result.reason='Cookie remains or was recreated. No retry was attempted.';
        } else { result.status='removed';result.code='absence-verified';result.reason='Absence verified in both targeted lookup and fresh Safari inventory.'; }
      }
    } catch(error) {
      result.status=attempted?'not verified':authorizing?'stopped':'skipped';
      result.code=attempted?'verification-failed':authorizing?'authorization-changed':'lookup-error';
      result.reason=attempted?`Verification could not finish: ${error.message}`:error.message;
    }
    results.push(result);onEvent({type:'candidateResult',result});
    if(result.status==='not verified'||result.status==='stopped') break;
  }
  return results;
}
