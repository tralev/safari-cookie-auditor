export class ActivityView {
  constructor(document,audit,controller,locks) {
    this.document=document;this.audit=audit;this.controller=controller;this.locks=locks;
    const el=id=>document.getElementById(id);this.el=el;
    el('activity').querySelectorAll('button,input,textarea').forEach(control=>control.disabled=false);
    el('activityRestore').addEventListener('click',()=>this.execute(async()=>{await audit.open();await this.refresh();el('activityStatus').textContent='Activity access restored. Clear completed activity if needed, then reload the review before continuing.';}));
    el('activityRefresh').addEventListener('click',()=>this.execute(()=>this.refresh()));
    el('activityOlder').addEventListener('click',()=>this.execute(()=>this.refresh(this.nextBefore)));
    el('activityExport').addEventListener('click',()=>this.execute(async()=>{
      const reply=await audit.activity(true,this.before),field=el('activityExportText');
      field.value=JSON.stringify(reply.events,null,2);field.hidden=false;
      el('activityStatus').textContent='Redacted export for this page is ready. Select and copy it to save. Use Older activity to inspect earlier records.';
    }));
    el('activityClear').addEventListener('click',()=>this.execute(async()=>{await audit.clear();await this.refresh();}));
    el('activityRetention').addEventListener('click',()=>this.execute(async()=>{
      const days=Number(el('activityDays').value);if(!Number.isInteger(days)||days<1||days>365)throw new Error('Use 1–365 days.');
      await audit.retention(days);await this.refresh();
    }));
    el('activityRecover').addEventListener('click',()=>this.execute(()=>locks.run('cleanup',async()=>{
      const before=await audit.activity();
      // A fresh scan logs reads only. Acknowledgment records uncertainty, not
      // deletion success. The cleanup lock excludes a still-running page batch.
      await controller.scan();
      if(!controller.state.scanReady)throw new Error('A successful fresh scan is required before acknowledging interrupted removals.');
      await audit.acknowledge(before.pending);controller.auditRecovery(false);await this.refresh();
      el('activityStatus').textContent='Interrupted removals acknowledged as unknown. Nothing was retried. Review a new selection before any further deletion.';
    })));
    el('activity').addEventListener('toggle',()=>{if(el('activity').open)this.execute(()=>this.refresh());});
    if(audit.pending.length){el('activity').open=true;el('activityRecover').hidden=false;}
  }
  async execute(body) {
    if(this.working)return;
    if(this.controller.isMutating){this.el("activityStatus").textContent="Wait for the current operation to finish.";return;}
    this.working=true;
    const buttons=this.el('activity').querySelectorAll('button');buttons.forEach(b=>b.disabled=true);
    try {await body();}catch(error){this.el('activityStatus').textContent=error.message;}
    finally {this.working=false;buttons.forEach(b=>b.disabled=this.audit.state!=='ready'&&b.id!=='activityRestore');}
  }
  async refresh(before) {
    this.before=before;
    const reply=await this.audit.activity(false,before);this.nextBefore=reply.nextBefore;this.el("activityOlder").hidden=!reply.nextBefore;this.audit.pending=reply.pending;this.controller.auditRecovery(reply.pending.length>0);
    this.el('activityRecover').hidden=!reply.pending.length;this.el('activityDays').value=reply.retentionDays;
    this.el('activityStatus').textContent=`${reply.events.length} records on this page. ${reply.pending.length} removal operations need acknowledgment. Started records are intents; match their operation ID to an outcome.`;
    this.el('activityRows').replaceChildren(...reply.events.map(event=>{
      const row=this.document.createElement('li');row.textContent=`${new Date(event.time*1000).toLocaleString()} · ${event.actor} · ${event.operation} · ${event.stage}${event.context.domain?' · '+event.context.domain:''}${event.context.code?' · '+event.context.code:''}${event.context.count!==undefined?' · count '+event.context.count:''}${event.context.durationMs!==undefined?' · '+event.context.durationMs+' ms':''} · ${event.operationID}`;return row;
    }));
  }
}
