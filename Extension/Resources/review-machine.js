import {selectionActions, rankCookies, DEFAULT_VISIT_LIMIT, createReviewPlan} from './core.js';

// Closed workflow: user intents and asynchronous events enter through transition().
// Payloads are immutable. Activity, acknowledgment and readiness are derived, never
// independently writable UI flags. Browser-owned close prompts are not app states.
export const STATES = Object.freeze([
  'starting','startupFailed','auditBlocked','scanning','noEvidence','settingsUnvalidated','settingsRepair',
  'readyEmpty','protectedSelected','mixedSelected','unsupportedSelected','rareSelected','rareAcknowledged',
  'inspectionEmpty','inspectionSelected','editingTrusted','editingLimit','editingBoth',
  'waitingSettingsLock','savingSettings','reviewingDeletion','waitingCleanupLock','checkingCandidate',
  'removingCandidate','verifyingCandidate','stoppingRemoval','reconciling','resultsCurrent','resultsRetained','diagnosing','closed'
]);
export const INTENTS = Object.freeze(['scan','select','clearSelection','checkAcknowledgment','uncheckAcknowledgment',
  'reviewDeletion','confirmDeletion','cancelReview','editTrusted','editLimit','saveTrusted','applyLimit','discardEdits',
  'addSelectedToTrusted','diagnoseSelected','filter','toggleGroup','toggleCookieDetails','close']);
const saves = new Set(['waitingSettingsLock','savingSettings']);
const cleanup = new Set(['waitingCleanupLock','checkingCandidate','removingCandidate','verifyingCandidate','stoppingRemoval']);
const busy = new Set(['starting','auditBlocked','scanning',...saves,...cleanup,'reconciling','diagnosing','closed']);
const selectionStates = new Set(['protectedSelected','mixedSelected','unsupportedSelected','rareSelected','rareAcknowledged','inspectionSelected','reviewingDeletion']);
const freeze = value => { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const clear = data => ({...data, selected:[], plan:null});
const hasDrafts = data => Object.keys(data.drafts).length > 0;
const policyValid = data => data.policyCurrent && data.inspection?.valid;
const fresh = data => policyValid(data) && data.evidence?.status === 'current';
const actions = data => selectionActions(data.evidence?.scan.rows ?? [], new Set(data.selected));
function classify(data) {
  const trust = 'trusted' in data.drafts, limit = 'limit' in data.drafts;
  if (trust || limit) return trust && limit ? 'editingBoth' : trust ? 'editingTrusted' : 'editingLimit';
  if (!data.policyCurrent || !data.inspection) return 'settingsUnvalidated';
  if (!data.inspection.valid) return 'settingsRepair';
  if (!data.evidence) return 'noEvidence';
  if (!data.selected.length) return data.evidence.status === 'current' ? (data.run ? 'resultsCurrent' : 'readyEmpty') : (data.run ? 'resultsRetained' : 'inspectionEmpty');
  if (!fresh(data)) return 'inspectionSelected';
  const selected = data.evidence.scan.rows.filter(row => data.selected.includes(row.site));
  const protectedCount = selected.filter(row => row.group === 'protected').length;
  if (protectedCount) return protectedCount === selected.length ? 'protectedSelected' : 'mixedSelected';
  return actions(data).deletionRows.length ? 'rareSelected' : 'unsupportedSelected';
}
function state(kind, data) { const result = freeze({kind, data}); assertState(result); return result; }
function settled(data) { return state(classify(data), {...data, operation:null, plan:null}); }
export function initialState() {
  return state('starting', {inspection:null, policyCurrent:false, evidence:null, selected:[], plan:null, drafts:{}, saveErrors:{},
    auditNeedsRecovery:false, profileID:'not loaded', message:'Starting…', run:null, diagnostics:null, operation:null,
    ui:{filter:'', groups:['protected'], sites:[]}});
}
export function assertState(s) {
  if (!STATES.includes(s.kind)) throw new Error(`Unknown review state: ${s.kind}`);
  const d = s.data;
  if (d.plan && s.kind !== 'reviewingDeletion' && !cleanup.has(s.kind)) throw new Error('Approval outside deletion workflow');
  if (s.kind === 'reviewingDeletion' && (!d.plan || !fresh(d) || hasDrafts(d) || !actions(d).deletionRows.length)) throw new Error('Invalid deletion approval');
  if (selectionStates.has(s.kind) && !d.selected.length) throw new Error('Selection state without selection');
  if (['rareSelected','rareAcknowledged'].includes(s.kind) && (!fresh(d) || !actions(d).deletionRows.length)) throw new Error('Invalid rare selection');
  if (hasDrafts(d) && (d.selected.length || d.plan)) throw new Error('Drafts cannot retain selection or approval');
  if (d.selected.some(site => !d.evidence?.scan.rows.some(row => row.site === site && (row.canTrust || row.canReviewDeletion)))) throw new Error('Invalid selected site');
  if (cleanup.has(s.kind) && (!d.run || !d.operation || d.operation.type !== 'cleanup')) throw new Error('Cleanup has no owning run');
  if (d.evidence?.status === 'current' && d.evidence.scan.profileID !== d.profileID) throw new Error('Evidence belongs to another profile');
  if (cleanup.has(s.kind) && s.kind !== 'stoppingRemoval' && (!d.plan || !fresh(d) || hasDrafts(d))) throw new Error('Active cleanup lost authorization');
  if (s.kind === 'stoppingRemoval' && (!d.operation.aborted || d.plan)) throw new Error('Stopped cleanup retains approval');
  if (saves.has(s.kind) && d.operation?.type !== 'save') throw new Error('Save has no owner');
  if (s.kind === 'reconciling' && (d.operation?.type !== 'reconcile' || !d.run || d.plan)) throw new Error('Invalid reconciliation');
  if (s.kind === 'closed' && (d.operation || d.plan || d.selected.length)) throw new Error('Closed page retains authority');
  return true;
}
export function can(s, intent) {
  if (!INTENTS.includes(intent) || s.kind === 'closed') return false;
  const d = s.data, idle = !busy.has(s.kind), clean = idle && !hasDrafts(d);
  if (intent === 'close') return true;
  if(s.kind==='auditBlocked')return false;
  if(d.auditNeedsRecovery && ['reviewDeletion','confirmDeletion'].includes(intent))return false;
  if (['filter','toggleGroup','toggleCookieDetails'].includes(intent)) return true;
  switch(intent) {
    case 'scan': return (idle || s.kind === 'starting') && !hasDrafts(d);
    case 'select': return clean && policyValid(d) && !!d.evidence;
    case 'clearSelection': return clean && !!d.selected.length;
    case 'checkAcknowledgment': return s.kind === 'rareSelected';
    case 'uncheckAcknowledgment': return ['rareAcknowledged','reviewingDeletion'].includes(s.kind);
    case 'reviewDeletion': return s.kind === 'rareAcknowledged';
    case 'confirmDeletion': return s.kind === 'reviewingDeletion';
    case 'cancelReview': return s.kind === 'reviewingDeletion';
    case 'editTrusted': case 'editLimit': return idle && !d.inspection?.errors.schema;
    case 'saveTrusted': case 'applyLimit': return idle && !!d.inspection && !d.inspection.errors.schema;
    case 'discardEdits': return idle && (hasDrafts(d) || !d.policyCurrent);
    case 'addSelectedToTrusted': return clean && policyValid(d) && !!actions(d).trustSites.length;
    case 'diagnoseSelected': return clean && policyValid(d) && !!d.selected.length;
    default: return false;
  }
}
function rerank(data, psl) {
  if (!data.evidence || !data.inspection?.valid) return data;
  const settings = data.inspection.values, scan = data.evidence.scan;
  return {...data, evidence:{...data.evidence, scan:{...scan, settings, rows:rankCookies(scan.cookies, scan.snapshot, settings.trustedDomains, psl, settings.visitLimit)}}};
}
// Event IDs bind async completions to their owner; late events have no authority.
export function transition(s, e, psl) {
  const d = s.data;
  if (s.kind === 'closed') return s;
  if(e.type==='auditUnavailable')return state('auditBlocked',{...clear(d),operation:null,evidence:d.evidence?{...d.evidence,status:'retained'}:null,message:'Activity recording failed. Further sensitive operations are blocked. Reopen this review after restoring access; an already-started operation may have completed.'});
  if(e.type==='auditRecoveryChanged')return e.pending&&s.kind==='reviewingDeletion'?settled({...clear(d),auditNeedsRecovery:true}):state(s.kind,{...d,auditNeedsRecovery:e.pending});
  if (e.id !== undefined && !INTENTS.includes(e.type) && e.id !== d.operation?.id) return s;
  if (INTENTS.includes(e.type) && !can(s,e.type)) return state(s.kind,{...d,message:d.message || `${e.type} is unavailable in ${s.kind}. Finish the current step or scan again.`});
  if (['filter','toggleGroup','toggleCookieDetails'].includes(e.type)) {
    const ui = {...d.ui};
    if(e.type==='filter') ui.filter=e.value.trim().toLowerCase();
    else { const key=e.type==='toggleGroup'?'groups':'sites'; ui[key]=e.open?[...new Set([...ui[key],e.value])]:ui[key].filter(x=>x!==e.value); }
    return state(s.kind,{...d,ui});
  }
  switch(e.type) {
    case 'close': return busy.has(s.kind) && (saves.has(s.kind)||cleanup.has(s.kind)||s.kind==='reconciling') ? s : state('closed',{...clear(d),operation:null});
    case 'pageDestroyed': return state('closed',{...clear(d),operation:null});
    case 'scan': case 'discardEdits': return state('scanning',{...clear(d),drafts:{},saveErrors:{},operation:{type:'scan',id:e.id},message:'Reading settings, history and Safari cookie metadata…'});
    case 'scanCompleted': case 'inventoryRefreshed': {
      if (!['scanning','reconciling'].includes(s.kind)) return s;
      const next = {...clear(d),...e.payload,operation:null};
      if (s.kind === 'reconciling') next.run={...d.run,inventory:next.evidence?.status==='current'?'refreshed':'retained',finishedAt:e.now};
      return settled(next);
    }
    case 'initializationFailed': return state('startupFailed',{...clear(d),operation:null,message:e.message});
    case 'select': {
      const row=d.evidence.scan.rows.find(r=>r.site===e.site);
      if (!row || !(row.canTrust || row.canReviewDeletion)) return s;
      const selected=e.checked?[...new Set([...d.selected,e.site])]:d.selected.filter(x=>x!==e.site);
      return settled({...d,selected,plan:null});
    }
    case 'clearSelection': return settled(clear(d));
    case 'checkAcknowledgment': return state('rareAcknowledged',d);
    case 'uncheckAcknowledgment': case 'cancelReview': return settled({...d,plan:null});
    case 'reviewDeletion': return state('reviewingDeletion',{...d,plan:createReviewPlan(d.evidence.scan,actions(d).deletionRows)});
    case 'editTrusted': case 'editLimit': {
      const field=e.type==='editTrusted'?'trusted':'limit';
      return settled({...clear(d),drafts:{...d.drafts,[field]:e.value},message:field==='trusted'?'Save trusted-list edits or discard them before continuing.':'Apply the visit limit to regroup sites, or discard the edit.'});
    }
    case 'saveTrusted': case 'applyLimit': case 'addSelectedToTrusted': {
      const field=e.type==='applyLimit'?'limit':'trusted';
      return state('waitingSettingsLock',{...clear(d),operation:{id:e.id,type:'save',field,wasValid:!!d.inspection?.valid},
        saveErrors:{...d.saveErrors,[field]:null},message:'Waiting to save settings…'});
    }
    case 'saveLockGranted': return s.kind==='waitingSettingsLock'?state('savingSettings',{...d,message:'Saving settings…'}):s;
    case 'saveSucceeded': {
      if (!saves.has(s.kind)) return s;
      const drafts={...d.drafts}; delete drafts[d.operation.field];
      return settled(rerank({...d,inspection:e.inspection,policyCurrent:true,drafts,message:e.message},psl));
    }
    case 'saveFailed': {
      if (!saves.has(s.kind)) return s;
      return settled({...d,saveErrors:{...d.saveErrors,[d.operation.field]:e.message},message:e.message});
    }
    case 'commandFailed': return state(s.kind,{...d,message:e.message,saveErrors:e.field?{...d.saveErrors,[e.field]:e.message}:d.saveErrors});
    case 'confirmDeletion': {
      const run={id:e.id,startedAt:e.now,profileID:d.plan.profileID,sites:d.plan.rows.map(r=>r.site),
        selectedCount:d.plan.cookies.length,excludedCount:d.plan.excluded.length,items:[],status:'pending',inventory:'pending'};
      return state('waitingCleanupLock',{...d,run,operation:{type:'cleanup',id:e.id,aborted:false},message:'Waiting to remove the confirmed cookies…'});
    }
    case 'cleanupLockGranted': return s.kind==='waitingCleanupLock'?state('checkingCandidate',{...d,message:'Checking each confirmed cookie before removal…'}):s;
    case 'candidateChecking': return cleanup.has(s.kind)&&!d.operation.aborted?state('checkingCandidate',d):s;
    case 'candidateExact': return s.kind==='checkingCandidate'&&!d.operation.aborted?state('removingCandidate',d):s;
    case 'removalSettled': return s.kind==='removingCandidate'?state('verifyingCandidate',d):s;
    case 'candidateResult': return cleanup.has(s.kind)?state(s.kind,{...d,run:{...d.run,items:[...d.run.items,e.result]}}):s;
    case 'batchFinished': {
      if (!cleanup.has(s.kind)) return s;
      return state('reconciling',{...clear(d),evidence:d.evidence?{...d.evidence,status:'retained'}:null,
        run:{...d.run,status:e.error?'blocked':'finished',error:e.error??null},
        operation:{type:'reconcile',id:e.id},message:'Refreshing the inventory after cleanup…'});
    }
    case 'diagnoseSelected': return state('diagnosing',{...d,plan:null,diagnostics:null,operation:{id:e.id,type:'diagnose'},message:'Comparing Safari cookie lookups. No cookies are removed by this check…'});
    case 'diagnosisCompleted': return s.kind==='diagnosing'?settled({...d,diagnostics:e.results,message:e.message}):s;
    case 'pendingNotice': return busy.has(s.kind)?state(s.kind,{...d,message:e.message}):s;
    case 'historyExpired': case 'settingsChanged': case 'contextInvalidated': case 'cookieInventoryChanged': {
      let next={...clear(d),evidence:d.evidence?{...d.evidence,status:'retained'}:null,message:e.message};
      if(e.type==='settingsChanged') { next.policyCurrent=false; if(saves.has(s.kind)) next.evidence=d.evidence; }
      if(e.dropEvidence) next.evidence=null;
      if(cleanup.has(s.kind)) return state('stoppingRemoval',{...next,operation:{...d.operation,aborted:true}});
      if(saves.has(s.kind)||s.kind==='reconciling'||s.kind==='diagnosing') return state(s.kind,next);
      return settled(next);
    }
    default: throw new Error(`Unknown event: ${e.type}`);
  }
}
export function project(s) {
  const d=s.data, inspection=d.inspection, raw=inspection?.raw?.trustedDomains;
  const trusted=inspection?.values.trustedDomains?.join('\n') ?? (Array.isArray(raw)&&raw.every(v=>typeof v==='string')?raw.join('\n'):JSON.stringify(raw??'',null,2));
  const phase=saves.has(s.kind)?'saving':cleanup.has(s.kind)?'deleting':['scanning','reconciling','diagnosing','closed'].includes(s.kind)?s.kind:'idle';
  return Object.freeze({kind:s.kind,phase,busy:busy.has(s.kind),inspection,settings:policyValid(d)?inspection.values:null,
    auditNeedsRecovery:d.auditNeedsRecovery,scan:d.evidence?.scan??null,scanReady:fresh(d),selected:new Set(d.selected),plan:d.plan,
    ack:s.kind==='rareAcknowledged'||s.kind==='reviewingDeletion'||(cleanup.has(s.kind)&&!!d.plan),
    trustedDraft:d.drafts.trusted??trusted,limitDraft:d.drafts.limit??String(inspection?.values.visitLimit??inspection?.raw.visitLimit??DEFAULT_VISIT_LIMIT),
    dirty:'trusted' in d.drafts,limitDirty:'limit' in d.drafts,profileID:d.profileID,message:d.message,results:d.run,diagnostics:d.diagnostics,
    saveErrors:d.saveErrors,ui:d.ui,controls:Object.fromEntries(INTENTS.map(intent=>[intent,can(s,intent)]))});
}
