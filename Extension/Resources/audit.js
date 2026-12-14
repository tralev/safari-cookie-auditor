// A separate audit lifecycle composes with the review machine. All sensitive
// effects wait for durable intent; a failed outcome append blocks further work.
export class AuditClient {
  #send;
  #queue = Promise.resolve();
  #queued = 0;
  constructor(send,{timeout=15_000,uuid=()=>crypto.randomUUID()}={}) {
    this.#send=send; this.timeout=timeout; this.uuid=uuid; this.sessionID=uuid();
    this.state='opening'; this.pending=[]; this.context={}; this.onBlocked=()=>{};
  }
  block() {
    if(this.state==='blocked') return;
    this.state='blocked'; this.onBlocked();
  }
  async request(type,fields={}) {
    let timer;
    try {
      const reply=await Promise.race([this.#send({type,sessionID:this.sessionID,...fields}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Activity service timed out.')),this.timeout);})]);
      if(reply?.auditOK!==true || reply.protocolVersion!==1) {
        if(reply?.code==='interrupted-removal') {this.pending=['unknown'];throw new Error('An interrupted removal needs review in Activity.');}
        throw new Error('Activity recording is unavailable. Reopen the review after restoring access; an already-started operation may have completed.');
      }
      return reply;
    } catch(error) { this.block(); throw error; }
    finally {clearTimeout(timer);}
  }
  async open() {
    const reply=await this.request('audit.open'); this.pending=reply.pending??[]; this.state='ready'; return reply;
  }
  assertReady() { if(this.state!=='ready') throw new Error('Activity recording is blocked. Reopen this review after restoring access.'); }
  bind(context) { this.context={...context}; }
  async flush() { await this.#queue;this.assertReady(); }
  async run(operation,context,effect,{outcome=()=>({}),mutation=false,authorize,beforeEffect}={}) {
    await this.flush();
    if(mutation && this.pending.length) throw new Error('Review interrupted removals in Activity before deleting more cookies.');
    const merged={...this.context,...context};
    const {operationID}=await this.request('audit.begin',{operation,context:merged});
    // Logging may have failed in a concurrent read while this request was pending.
    this.assertReady();
    if(authorize || beforeEffect) {
      try {if(authorize)await authorize();this.assertReady();beforeEffect?.();}
      catch(error){await this.request('audit.finish',{operation,operationID,stage:'skipped',context:{code:'guard-rejected'}});throw error;}
    }
    let value;const started=performance.now();
    try { value=await effect(); }
    catch(error) {
      await this.request('audit.finish',{operation,operationID,stage:'failed',context:{code:'api-failed'}});
      throw error;
    }
    await this.request('audit.finish',{operation,operationID,stage:'succeeded',context:{code:'api-returned',durationMs:Math.round(performance.now()-started),...outcome(value)}});
    this.assertReady(); return value;
  }
  // Pure UI state may change immediately. The next data operation waits for this
  // queue, so no data access can outrun its corresponding intent record.
  note(operation,context={}) {
    if(this.state!=='ready') return;
    if(++this.#queued>1000) {this.block();return;}
    const captured={...this.context,...context};
    this.#queue=this.#queue.then(async()=>{
      this.assertReady();
      const {operationID}=await this.request('audit.begin',{operation,context:captured});
      await this.request('audit.finish',{operation,operationID,stage:'succeeded',context:{}});
    }).catch(()=>this.block()).finally(()=>{this.#queued--;});
  }
  async activity(exportRedacted=false,before) {await this.flush();return this.request(exportRedacted?'audit.export':'audit.activity',before?{before}:{});}
  async clear() {await this.flush();return this.request('audit.clear');}
  async retention(days) {await this.flush();return this.request('audit.retention',{days});}
  async acknowledge(ids) {await this.flush();await this.request('audit.recover',{operationIDs:ids});this.pending=[];}
}
