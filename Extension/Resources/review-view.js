import {selectionActions, fingerprint} from "./core.js";

/** Stable DOM nodes retain focus, disclosure state and each group's scroll position. */
export class ReviewView {
  constructor(document, controller) {
    this.document = document; this.controller = controller; this.filter = "";
    this.expandedGroups = new Set(["protected"]); this.expandedSites = new Set();
    this.groups = new Map(); this.sites = new Map();
    const on = (id, event, action) => this.el(id).addEventListener(event, action);
    on("scan", "click", () => controller.scan());
    on("whitelist", "input", event => controller.editTrusted(event.target.value));
    on("visitLimit", "input", event => controller.editLimit(event.target.value));
    on("save", "click", () => controller.saveTrusted());
    on("discard", "click", () => controller.discardEdits());
    on("applyVisitLimit", "click", () => controller.applyLimit());
    on("trustSelected", "click", () => controller.trustSelected());
    on("diagnose", "click", () => controller.diagnoseSelected());
    on("clear", "click", () => controller.clearSelection());
    on("ack", "change", event => controller.acknowledge(event.target.checked));
    on("review", "click", () => controller.review());
    on("cancel", "click", () => controller.cancelReview());
    on("confirm", "click", () => controller.confirm());
    on("filter", "input", event => { controller.present("filter", {value:event.target.value}); });
    for (const id of ["trusted", "protected", "rare"]) this.createGroup(id);
  }
  el(id) { return this.document.getElementById(id); }
  node(tag, text) { const result = this.document.createElement(tag); if (text !== undefined) result.textContent = text; return result; }
  text(element, value) { const next = String(value); if (element.textContent !== next) element.textContent = next; }
  date(value) { return value == null ? "No record" : new Date(value).toLocaleDateString(); }
  value(id, text) { if (this.el(id).value !== text) this.el(id).value = text; }
  render(s) {
    this.filter=s.ui.filter; this.expandedGroups=new Set(s.ui.groups); this.expandedSites=new Set(s.ui.sites);
    const intents={scan:'scan',whitelist:'editTrusted',visitLimit:'editLimit',save:'saveTrusted',discard:'discardEdits',applyVisitLimit:'applyLimit',trustSelected:'addSelectedToTrusted',clear:'clearSelection',review:'reviewDeletion',cancel:'cancelReview',confirm:'confirmDeletion',filter:'filter',diagnose:'diagnoseSelected'};
    for(const [id,intent] of Object.entries(intents)) this.el(id).disabled=!s.controls[intent];
    this.el('ack').disabled=!(s.controls.checkAcknowledgment||s.controls.uncheckAcknowledgment);
    this.value("whitelist", s.trustedDraft); this.value("visitLimit", s.limitDraft);
    this.text(this.el("status"), s.message); this.text(this.el("profile"), s.profileID);
    this.text(this.el("scope"), s.scan
      ? `Cookies read: ${new Date(s.scan.observedAt).toLocaleString()}. History: ${new Date(s.scan.snapshot.generatedAt).toLocaleString()}. Stores: ${[...new Set(s.scan.cookies.map(c => c.storeId))].join(", ") || "none"}.${s.scanReady ? "" : " Retained for inspection; deletion is disabled."}`
      : "Current extension cookie store only.");
    const errors = [...Object.values(s.inspection?.errors ?? {}), ...Object.values(s.saveErrors).filter(Boolean)];
    this.el("settingsError").hidden = !errors.length; this.text(this.el("settingsError"), errors.join(" "));
    const limit = s.settings?.visitLimit ?? s.scan?.settings.visitLimit;
    this.text(this.el("visitLimitHelp"), limit === undefined ? "Apply a valid visit limit and load history to classify sites." : `Protected: non-trusted sites with ${limit}+ visits. Rarely visited: non-trusted sites with fewer than ${limit} visits. Select sites from either group to add them to Trusted. Only eligible Rarely visited cookies can enter deletion review.`);
    const actions = selectionActions(s.scan?.rows ?? [], s.selected);
    const deletionReady = !s.busy && !s.dirty && !s.limitDirty && s.scanReady;
    this.el("discard").hidden = !(s.dirty || s.limitDirty);
    this.el("ack").checked = s.ack;
    this.text(this.el("reviewHelp"), s.auditNeedsRecovery ? "Open Activity to review and acknowledge interrupted removals before another deletion." : s.busy ? "Working…" : s.dirty ? "Save or discard your trusted-list edits first."
      : s.limitDirty ? "Apply or discard the visit limit first." : !s.settings ? "Repair the saved settings before selecting sites."
      : !s.scan ? "Load history and cookies before selecting sites." : !deletionReady ? "You can manage trust using the displayed evidence. A successful fresh scan is required before deletion."
      : actions.hasProtected ? "Your selection includes Protected sites. You can add them to Trusted. Deletion review requires only Rarely visited sites."
      : !actions.deletionRows.length ? "Select sites to add them to Trusted. Deletion review also requires supported cookie metadata."
      : !s.ack ? "Tick the acknowledgment above to enable deletion review." : "Ready to review supported cookies and known exclusions.");
    this.renderGroups(s); this.renderPlan(s); this.renderResults(s.results); this.renderDiagnostics(s.diagnostics);
  }
  createGroup(id) {
    const panel = this.node("details"), summary = this.node("summary"), note = this.node("p"), empty = this.node("p");
    const wrapper = this.node("div"), table = this.node("table"), head = this.node("thead"), header = this.node("tr"), body = this.node("tbody");
    panel.className = "site-group"; wrapper.className = "table-scroll"; note.className = empty.className = "muted";
    for (const title of ["Select", "Site / cookie details", "Cookies", "Site visits", "Last recorded visit", "Decision"]) {
      const th = this.node("th", title); th.scope = "col"; header.append(th);
    }
    head.append(header); table.append(head,body); wrapper.append(table); panel.append(summary,note,wrapper,empty);
    const group = {panel,summary,note,wrapper,table,head,body,empty,renderedOpen:false};
    panel.addEventListener("toggle", () => {
      if (!this.filter && panel.open !== group.renderedOpen) {
        group.renderedOpen = panel.open;
        this.controller.present("toggleGroup",{value:id,open:panel.open});
      }
    });
    this.groups.set(id,group); this.el("rows").append(panel);
  }
  createSite(site) {
    const tr = this.node("tr"), cell = this.node("td"), checkbox = this.node("input"), domain = this.node("td");
    const details = this.node("details"), summary = this.node("summary",site), list = this.node("ul");
    tr.dataset.site = site; checkbox.type = "checkbox"; checkbox.setAttribute("aria-label",`Select ${site}`);
    checkbox.addEventListener("change",()=>this.controller.select(site,checkbox.checked));
    cell.append(checkbox); details.append(summary,list); domain.append(details); tr.append(cell,domain);
    const cells = Array.from({length:4},()=>this.node("td")); tr.append(...cells);
    const record = {tr,checkbox,details,list,cells,row:null,detailsToken:null};
    details.open = this.expandedSites.has(site);
    details.addEventListener("toggle",()=>{
      if(details.open !== this.expandedSites.has(site)) this.controller.present("toggleCookieDetails",{value:site,open:details.open});
      if(details.open) this.renderCookies(record);
    });
    this.sites.set(site,record); return record;
  }
  renderCookies(record) {
    if (!record.row || !record.details.open) return;
    const row = record.row, token = JSON.stringify([row.visits,row.cookies.map(fingerprint)]);
    if (token === record.detailsToken) return;
    record.detailsToken = token;
    record.list.replaceChildren(...row.cookies.map(c => {
      const exclusion = row.excludedCookies.find(item => item.cookie === c);
      return this.node("li",`${c.domain} · ${c.name || "(empty name)"} · ${c.path} · ${row.visits} recorded site visits · ${c.session ? "session" : "expires " + this.date(c.expirationDate == null ? null : c.expirationDate * 1000)}${c.httpOnly ? " · HttpOnly" : ""}${c.secure ? " · Secure" : ""}${exclusion ? ` · Excluded: ${exclusion.reason}` : ""}`);
    }));
  }
  captureAnchors() {
    return [...this.groups].map(([id,g])=>{
      const rows = [...g.body.children].filter(tr=>!tr.hidden), top = g.wrapper.getBoundingClientRect().top;
      const anchor = rows.find(tr=>tr.getBoundingClientRect().bottom > top + g.head.getBoundingClientRect().height);
      return {id, scrollTop:g.wrapper.scrollTop, order:rows.map(tr=>tr.dataset.site),
        site:anchor?.dataset.site, delta:anchor ? anchor.getBoundingClientRect().top-top : 0};
    });
  }
  restoreAnchors(anchors) {
    for (const anchor of anchors) {
      const g = this.groups.get(anchor.id), index = anchor.order.indexOf(anchor.site);
      const next = index < 0 ? null : anchor.order.slice(index).map(site=>this.sites.get(site)?.tr).find(tr=>tr?.parentNode === g.body && !tr.hidden);
      if (next && g.panel.open && !g.wrapper.hidden)
        g.wrapper.scrollTop += next.getBoundingClientRect().top-g.wrapper.getBoundingClientRect().top-anchor.delta;
      else g.wrapper.scrollTop = anchor.scrollTop;
    }
  }
  renderGroups(s) {
    const anchors = this.captureAnchors(), focused = this.document.activeElement;
    const focusWasInRows = this.el("rows").contains(focused);
    const rows = s.scan?.rows ?? [], present = new Set(rows.map(row=>row.site));
    for (const [site,record] of this.sites) if (!present.has(site)) { record.tr.remove(); this.sites.delete(site); }
    const limit = s.scan?.settings.visitLimit ?? s.settings?.visitLimit;
    const labels = {trusted:"1. Trusted",protected:`2. Protected${limit === undefined ? "" : ` — ${limit}+ visits`}`,rare:`3. Rarely visited${limit === undefined ? "" : ` — fewer than ${limit} visits`}`};
    const notes = {trusted:"Saved trusted rules protect these sites regardless of the visit limit.",protected:"Select sites here, then use Add selected sites to trusted. Deletion is blocked in this group.",rare:"Relative to the displayed visit limit. Known unsupported cookies are excluded before deletion review."};
    const counts = {};
    for (const [id,g] of this.groups) {
      const all = rows.filter(row=>row.group===id), visible = all.filter(row=>row.site.includes(this.filter)); counts[id]=all.length;
      this.text(g.summary,`${labels[id]} · ${all.length} sites${this.filter ? ` (${visible.length} matching)` : ""}`);
      this.text(g.note,notes[id]); g.table.setAttribute("aria-label",labels[id]);
      g.renderedOpen = this.filter ? visible.length>0 : this.expandedGroups.has(id); g.panel.open=g.renderedOpen;
      for (let index=0;index<all.length;index++) {
        const row=all[index], record=this.sites.get(row.site) ?? this.createSite(row.site);
        record.row=row; record.tr.hidden=!row.site.includes(this.filter);
        record.checkbox.disabled=!s.controls.select || !(row.canTrust || row.canReviewDeletion);
        record.checkbox.checked=s.selected.has(row.site);
        const decision=row.reason+(row.excludedCookies.length ? ` · ${row.excludedCookies.length} unsupported` : "");
        [row.cookies.length,row.visits,this.date(row.lastVisit),decision].forEach((value,i)=>this.text(record.cells[i],value));
        this.renderCookies(record);
        if (g.body.children[index]!==record.tr) g.body.insertBefore(record.tr,g.body.children[index]??null);
      }
      g.wrapper.hidden=!visible.length; g.empty.hidden=!!visible.length;
      this.text(g.empty,!s.scan ? "No classified evidence yet." : this.filter ? "No matching sites in this group." : "No sites in this group.");
    }
    this.restoreAnchors(anchors);
    if (focusWasInRows && focused?.isConnected && !focused.disabled && this.document.activeElement!==focused) focused.focus({preventScroll:true});
    const count=rows.filter(row=>s.selected.has(row.site)).reduce((total,row)=>total+row.cookies.length,0);
    this.text(this.el("summary"),`${counts.trusted} trusted · ${counts.protected} protected · ${counts.rare} rarely visited · ${s.selected.size} selected sites / ${count} cookies (including selections hidden by the filter or collapsed groups).`);
  }
  renderPlan(s) {
    this.el("confirmation").hidden=!s.plan;
    if (s.plan && this.lastPlan!==s.plan) {
      const p=s.plan;
      this.text(this.el("planSummary"),`${p.cookies.length} supported cookie candidates across ${p.rows.length} selected sites; ${p.excluded.length} known exclusions. Visit limit: ${p.visitLimit}. Changed or ambiguous cookies will still be skipped.`);
      this.el("planSites").replaceChildren(...p.rows.map(row=>this.node("li",`${row.site} — ${row.candidateCount} candidates, ${row.excludedCount} excluded; ${row.visits} recorded visits`)));
      this.el("planExcluded").replaceChildren(...p.excluded.map(({cookie,reason})=>this.node("li",`${cookie.domain} / ${cookie.name || "(empty name)"}: ${reason}`)));
      this.el("planExcluded").hidden=!p.excluded.length;
      this.el("confirmation").scrollIntoView({behavior:"smooth"});
    }
    this.lastPlan=s.plan;
  }
  renderDiagnostics(results) {
    this.el("diagnostics").hidden=!results;
    if(this.lastDiagnostics===results) return;
    this.lastDiagnostics=results;
    this.el("diagnosticRows").replaceChildren(...(results??[]).map(r=>{
      const li=this.node('li',`${r.expected.domain} / ${r.expected.name}: ${r.code} — ${r.diagnosis} Broad before/after: ${r.broadBefore?.length??0}/${r.broadAfter?.length??0}; URL/name/store: ${r.matchCount??'failed'}; name/store: ${r.byName?.length??0}; URL/store: ${r.urlOnly?.length??0}.`);
      if(r.code==='lookup-empty' && r.stable) li.append(this.manualRemovalHelp(r.expected.domain));
      const details=this.node('details'),summary=this.node('summary','Metadata details'),pre=this.node('pre',JSON.stringify(r,null,2));
      details.append(summary,pre);li.append(details);return li;
    }));
  }
  manualRemovalHelp(domain) {
    const host=domain.replace(/^\./u,'');
    const help=this.node('p',`You can remove this cookie manually in Safari → Settings → Privacy → Manage Website Data. Search for “${host}”, select the matching website, then click Remove. This removes that website’s cookies and other website data, and may sign you out. Close its tabs first to reduce cookie recreation, then scan again in Cookie Auditor.`);
    help.className='manual-removal-help';
    return help;
  }
  renderResults(results) {
    this.el("results").hidden=!results;
    if (!results || this.lastResults===results) return;
    this.lastResults=results;
    const removed=results.items.filter(result=>result.status==="removed").length;
    this.text(this.el("resultSummary"),`Run ${results.id} · ${new Date(results.startedAt).toLocaleString()} · profile ${results.profileID} · ${results.sites.join(", ")} · ${results.status}. Inventory: ${results.inventory}. ${results.error ?? ""} ${removed} removals verified out of ${results.selectedCount} candidates. ${results.excludedCount ?? 0} known exclusions. ${results.items.length} results recorded; unprocessed cookies were not attempted.`);
    this.el("resultRows").replaceChildren(...results.items.map(r=>{
      const li=this.node("li",`${r.domain} / ${r.name}: ${r.status} [${r.code}] — ${r.reason}`);
      if(r.status==='skipped' && r.code==='lookup-empty') li.append(this.manualRemovalHelp(r.domain));
      return li;
    }));
  }
}
