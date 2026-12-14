import {metadata, parseVisitLimit, rankCookies, trustedDomainsStamp, assertDeletionAllowed, validateSnapshot} from './core.js';
import {executePlan, diagnoseCookies} from './cleanup.js';
import {initialState, transition, project, can} from './review-machine.js';

/** Effects runner. Only the pure machine may change workflow state. */
export class ReviewController {
  #machine;
  constructor({gateway,settings,locks,psl,onChange=()=>{},pendingMilliseconds=15_000,now=()=>Date.now()}) {
    Object.assign(this,{gateway,settings,locks,psl,onChange,pendingMilliseconds,now});
    this.#machine=initialState(); this.sequence=0; this.expiryTimer=null;
  }
  get state() { return project(this.#machine); }
  get disposed() { return this.#machine.kind==='closed'; }
  get isMutating() { return ['saving','deleting','reconciling'].includes(this.state.phase); }
  id() { return crypto.randomUUID(); }
  send(event) {
    const next=transition(this.#machine,event,this.psl);
    if(next===this.#machine) return;
    this.#machine=next;
    if(event.type!=='auditUnavailable') this.gateway.audit?.note('uiIntent',{intent:event.type,code:next.kind,...(event.result?.code?{code:event.result.code}:{}),...(/^[a-z0-9.-]+$/.test(event.result?.domain??'')?{domain:event.result.domain.replace(/^\./,'')}:{})});
    if(!this.disposed) this.onChange(this.state);
    this.scheduleExpiry();
  }
  scheduleExpiry() {
    clearTimeout(this.expiryTimer);
    const evidence=this.#machine.data.evidence;
    if(!evidence || evidence.status!=='current' || this.disposed) return;
    const delay=Math.max(1,evidence.scan.snapshot.generatedAt+86_400_001-this.now());
    this.expiryTimer=setTimeout(()=>this.checkFreshness(),Math.min(delay,2_147_483_647));
    this.expiryTimer.unref?.();
  }
  checkFreshness() {
    const evidence=this.#machine.data.evidence;
    if(!evidence || evidence.status!=='current') return;
    try { validateSnapshot(evidence.scan.snapshot,evidence.scan.profileID,this.now()); }
    catch(error) { this.send({type:'historyExpired',message:`${error.message} Publish fresh history and scan again. The deletion review was cancelled.`}); }
  }
  intent(type,payload={}) {
    this.checkFreshness();
    const allowed=can(this.#machine,type);
    this.gateway.audit?.note('uiIntent',{intent:type,code:allowed?'accepted':'denied',...(type==='select'?{domain:payload.site}:{})});
    this.send({type,...payload});
    return allowed;
  }
  settingsChanged(changes) {
    const inspection=this.#machine.data.inspection;
    if(inspection && Object.entries(changes).every(([key,change])=>JSON.stringify(change.newValue)===JSON.stringify(inspection.raw[key]))) return;
    this.send({type:'settingsChanged',message:'Saved settings changed. Reload before continuing; the previous view is retained.'});
  }
  auditRecovery(pending) {this.send({type:"auditRecoveryChanged",pending});}
  async initialize() {
    if(this.gateway.audit){this.gateway.audit.onBlocked=()=>{this.unsubscribe?.();this.unsubscribeCookies?.();this.unsubscribePermissions?.();this.send({type:"auditUnavailable"});};this.auditRecovery(this.gateway.audit.pending.length>0);await this.gateway.audit.flush();}
    this.unsubscribe=await this.settings.subscribe(changes=>this.settingsChanged(changes));
    // Cookie notifications during our own batch are reconciled by its mandatory
    // final inventory read. They must not cancel the remove that produced them.
    this.unsubscribeCookies=await this.gateway.watchCookies?.(()=>{
      if(!['deleting','reconciling','scanning'].includes(this.state.phase))
        this.send({type:'cookieInventoryChanged',message:'Safari cookies changed. Scan again before deletion; the previous inventory is retained.'});
    });
    this.unsubscribePermissions=await this.gateway.watchPermissions?.(()=>this.send({type:'contextInvalidated',message:'Website permissions changed. Scan again before deletion.'}));
    await this.scan();
  }
  dispose() { this.send({type:'pageDestroyed'}); clearTimeout(this.expiryTimer); this.unsubscribe?.(); this.unsubscribeCookies?.(); this.unsubscribePermissions?.(); }
  async readEvidence() {
    const prior=this.#machine.data;
    const [saved,history,inventory]=await Promise.allSettled([
      this.settings.inspect(),this.gateway.history({allowStale:true}),
      (async()=>{await this.gateway.permission();const cookies=(await this.gateway.cookies.getAll({})).map(metadata);await this.gateway.permission();return cookies;})()
    ]);
    const errors=[];
    const inspection=saved.status==='fulfilled'?saved.value:null;
    if(inspection) errors.push(...Object.values(inspection.errors)); else errors.push(saved.reason.message);
    let profileID=prior.profileID,evidence=prior.evidence?{...prior.evidence,status:'retained'}:null;
    if(history.status==='fulfilled') {
      const {snapshot,profileID:profile,status='ready',message}=history.value;
      profileID=profile;
      if(evidence?.scan.profileID!==profileID) evidence=null;
      if(inventory.status==='fulfilled' && inspection?.valid) {
        const latest=await this.settings.read();
        if(trustedDomainsStamp(latest.trustedDomains)!==trustedDomainsStamp(inspection.values.trustedDomains)||latest.visitLimit!==inspection.values.visitLimit)
          throw new Error('Settings changed during the scan. Reload before continuing.');
        let current=status==='ready';
        try { validateSnapshot(snapshot,profileID,this.now()); } catch(error) { current=false;errors.push(error.message); }
        evidence={status:current?'current':'retained',scan:{snapshot,profileID,cookies:inventory.value,observedAt:this.now(),settings:inspection.values,
          rows:rankCookies(inventory.value,snapshot,inspection.values.trustedDomains,this.psl,inspection.values.visitLimit)}};
      }
      if(status!=='ready') errors.push(message??'History is unavailable for cleanup. Publish a fresh summary.');
    } else {
      profileID=history.reason.profileID??profileID;
      if(evidence?.scan.profileID!==profileID) evidence=null;
      errors.push(history.reason.message);
    }
    if(inventory.status==='rejected') errors.push(inventory.reason.message);
    if(errors.length && evidence) evidence={...evidence,status:'retained'};
    return {inspection,policyCurrent:!!inspection,profileID,evidence,
      message:errors.length?`${errors.join(' ')} ${evidence?'Previous evidence remains visible; deletion is disabled.':'Deletion is disabled.'}`
        :`Scanned ${evidence.scan.cookies.length} visible cookies across ${evidence.scan.rows.length} sites. Nothing selected.`};
  }
  async load(id,reconcile=false,successMessage) {
    let payload;
    try { payload=await this.readEvidence(); if(successMessage && payload.evidence?.status==='current') payload.message=successMessage; }
    catch(error) { const d=this.#machine.data;payload={evidence:d.evidence?{...d.evidence,status:'retained'}:null,policyCurrent:false,message:`${error.message} Previous evidence, if available, remains visible; deletion is disabled.`}; }
    if(reconcile) {
      const run=this.#machine.data.run;
      const removed=run?.items.filter(r=>r.status==='removed').length??0,skipped=run?.items.filter(r=>r.status==='skipped').length??0;
      payload.message=`Cleanup: ${removed} verified removals, ${skipped} skipped. ${run?.error??''} ${payload.evidence?.status==='current'?'Inventory refreshed.':payload.message}`;
    }
    this.send({type:reconcile?'inventoryRefreshed':'scanCompleted',id,payload,now:this.now()});
  }
  async scan(successMessage) { const id=this.id();this.gateway.audit?.bind({runID:id});if(this.intent('scan',{id})) await this.load(id,false,successMessage); }
  canReviewDeletion() { this.checkFreshness();const s=this.state;return !s.busy&&!s.dirty&&!s.limitDirty&&s.scanReady; }
  editTrusted(value) { this.intent('editTrusted',{value}); }
  editLimit(value) { this.intent('editLimit',{value}); }
  async discardEdits() { const id=this.id();if(this.intent('discardEdits',{id})) await this.load(id); }
  select(site,checked) { this.intent('select',{site,checked}); }
  acknowledge(value) { this.intent(value?'checkAcknowledgment':'uncheckAcknowledgment'); }
  clearSelection() { this.intent('clearSelection'); }
  cancelReview() { this.intent('cancelReview'); }
  present(type,payload) { this.intent(type,payload); }
  async save(type,action,message) {
    const id=this.id(),wasValid=!!this.state.settings;
    this.gateway.audit?.bind({runID:id,snapshotID:this.#machine.data.evidence?.scan.snapshot.id});
    if(!this.intent(type,{id})) return;
    try {
      const inspection=await action({onLock:()=>this.send({type:'saveLockGranted',id}),onPending:()=>this.send({type:'pendingNotice',id,message:'Safari is still saving. Keep this tab open; other changes and cleanup wait for the result.'})});
      this.send({type:'saveSucceeded',id,inspection,message:`${message} Selection cleared.`});
      if(!wasValid && inspection.valid && !this.state.dirty&&!this.state.limitDirty&&!this.disposed) await this.scan(message);
    } catch(error) { this.send({type:'saveFailed',id,message:error.message}); }
  }
  async applyLimit() {
    if(!can(this.#machine,'applyLimit')) {this.intent('applyLimit');return;}
    try { const limit=parseVisitLimit(this.state.limitDraft);await this.save('applyLimit',options=>this.settings.setVisitLimit(limit,options),`Visit limit saved: ${limit}. Protection updated.`); }
    catch(error) { this.send({type:'commandFailed',field:'limit',message:error.message}); }
  }
  async saveTrusted() {
    const s=this.state;
    await this.save('saveTrusted',options=>this.settings.replaceTrusted(s.trustedDraft,s.inspection.trustedStamp,options),'Trusted domains saved. Protection updated.');
  }
  async trustSelected() {
    const sites=this.#machine.data.selected;
    await this.save('addSelectedToTrusted',options=>this.settings.addTrusted(sites,options),`Added ${sites.length<=3?sites.join(', '):sites.length+' selected sites'} to trusted domains. Protection updated.`);
  }
  review() { this.intent('reviewDeletion'); }
  async confirm() {
    const id=this.id();
    this.gateway.audit?.bind({runID:id,snapshotID:this.#machine.data.plan?.snapshotID});
    if(!this.intent('confirmDeletion',{id,now:this.now()})) return;
    const approved=this.#machine.data.plan;
    this.gateway.audit?.bind({runID:id,snapshotID:approved.snapshotID??approved.snapshot?.id});
    const timer=setTimeout(()=>this.send({type:'pendingNotice',id,message:'Safari is still processing cleanup. Keep this tab open; no retry will be made.'}),this.pendingMilliseconds);
    const assertCurrent=()=>{
      this.checkFreshness();
      const d=this.#machine.data;
      if(this.disposed||d.operation?.id!==id||d.operation.aborted||d.plan!==approved||!this.state.scanReady)
        throw new Error('Review changed; cleanup stopped.');
    };
    let error;
    try {
      await this.locks.run('cleanup',async()=>{
        assertCurrent();this.send({type:'cleanupLockGranted',id});
        await executePlan({api:this.gateway.cookies,plan:approved.cookies,assertCurrent,
          onEvent:event=>this.send({...event,id}),authorize:async cookie=>{
            assertCurrent();await this.gateway.permission();
            const [settings,{snapshot,profileID}]=await Promise.all([this.settings.read(),this.gateway.history()]);
            assertCurrent();
            if(profileID!==approved.profileID) throw new Error('Safari profile changed; cleanup stopped.');
            assertDeletionAllowed(cookie,snapshot,settings.trustedDomains,this.psl,settings.visitLimit,approved);
          }});
      });
    } catch(failure) { error=failure.message; }
    finally { clearTimeout(timer); }
    if(this.disposed) return;
    this.send({type:'batchFinished',id,error});
    await this.load(id,true);
  }
  async diagnoseSelected() {
    const s=this.state,expected=s.scan?.rows.filter(r=>s.selected.has(r.site)).flatMap(r=>r.cookies)??[],id=this.id();
    if(!this.intent('diagnoseSelected',{id})) return;
    try {
      await this.gateway.permission();
      const {profileID}=await this.gateway.history({allowStale:true});
      if(profileID!==s.profileID) throw new Error('Safari profile changed. Scan again.');
      const results=await diagnoseCookies(this.gateway.cookies,expected);
      await this.gateway.permission();
      this.send({type:'diagnosisCompleted',id,results,message:`Lookup check finished for ${results.length} cookies. This read-only check removed nothing.`});
    } catch(error) { this.send({type:'diagnosisCompleted',id,results:[],message:`Lookup check failed: ${error.message}`}); }
  }
}
