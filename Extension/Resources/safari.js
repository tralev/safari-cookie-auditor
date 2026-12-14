import {AuditClient} from "./audit.js";
import {metadata, validateSnapshot, validateSnapshotShape} from "./core.js";

export async function bounded(operation, label, milliseconds = 15_000) {
  let timer;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out. Scan again to check the current state.`)), milliseconds); })
    ]);
  } finally { clearTimeout(timer); }
}

/** All Safari I/O is injected here; raw cookie values never leave this adapter. */
export class SafariGateway {
  #api;
  #references=new Map();
  constructor(api, audit = new AuditClient(message=>api.runtime.sendNativeMessage("com.tralev.SafariCookieAuditor",message))) {
    this.#api = api; this.audit=audit;
    this.storage = {
      get: keys => bounded(() => audit.run("settingsRead",{},()=>api.storage.local.get(keys)), "Reading settings"),
      set: async patch => {
        const bytes=new TextEncoder().encode(JSON.stringify(patch));
        const revision=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');
        // Explicit typed policy records, never raw storage patches.
        if(Number.isSafeInteger(patch.visitLimit))audit.note('uiIntent',{intent:'write-visit-limit',count:patch.visitLimit,policyRevision:revision});
        for(const domain of patch.trustedDomains??[])audit.note('uiIntent',{intent:'write-trusted-rule',domain,policyRevision:revision});
        return audit.run("settingsWrite",{count:Object.keys(patch).length,policyRevision:revision},()=>api.storage.local.set(patch));
      }
    };
    const storageListeners=new Map();
    this.storageChanges={
      addListener:async listener=>{
        const wrapped=(changes,area)=>{
          if(area!=="local")return;
          const filtered=Object.fromEntries(Object.entries(changes).filter(([key])=>["trustedDomains","visitLimit","settingsSchemaVersion"].includes(key)));
          if(!Object.keys(filtered).length)return;
          audit.note("settingsRead",{code:"change-notification",count:Object.keys(filtered).length});listener(filtered,area);
        };
        storageListeners.set(listener,wrapped);await audit.run("subscription",{code:"settings-start"},()=>api.storage.onChanged.addListener(wrapped));
      },
      removeListener:listener=>{const wrapped=storageListeners.get(listener);if(wrapped){api.storage.onChanged.removeListener(wrapped);storageListeners.delete(listener);audit.note("subscription",{code:"settings-stop"});}}
    };
    this.cookies = {
      getAll: details => bounded(() => audit.run("cookieRead",this.cookieContext(details),async () => (await api.cookies.getAll(details)).map(metadata),{outcome:items=>({count:items.length})}), "Reading cookies"),
      remove: (details, guards={}) => audit.run("cookieRemove",this.cookieContext(details),()=>api.cookies.remove(details),{mutation:true,...guards})
    };
  }
  cookieContext(details) {
    const key=JSON.stringify(details);
    if(!this.#references.has(key))this.#references.set(key,crypto.randomUUID());
    if(this.#references.size>10_000)this.#references.clear();
    let domain;
    try {domain=details.url?new URL(details.url).hostname:undefined;}catch{}
    return {resource:this.#references.get(key),...(domain?{domain}:{}),code:details.url?'targeted':'inventory'};
  }
  async watchCookies(listener) {
    const event=this.#api.cookies?.onChanged;
    // No original event or cookie object crosses this boundary.
    const wrapped=()=>{this.audit.note('cookieChange',{code:'invalidation'});listener();};
    await this.audit.run('subscription',{code:'cookies-start'},()=>event?.addListener(wrapped)); return () => {event?.removeListener(wrapped);this.audit.note('subscription',{code:'cookies-stop'});};
  }
  async watchPermissions(listener) {
    const events=[this.#api.permissions?.onAdded,this.#api.permissions?.onRemoved];
    const wrapped=()=>{this.audit.note('permissionChange',{code:'invalidation'});listener();};
    await this.audit.run('subscription',{code:'permissions-start'},()=>events.forEach(event=>event?.addListener(wrapped)));
    return ()=>{events.forEach(event=>event?.removeListener(wrapped));this.audit.note('subscription',{code:'permissions-stop'});};
  }
  permission() { return bounded(() => this.audit.run("permissionRead",{},()=>requireCookieAccess(this.#api)), "Checking website access"); }
  async history({allowStale = false} = {}) {
    const reply = await bounded(() => this.audit.run("nativeMessage",{},()=>this.audit.request("getHistorySummary")), "Reading the history summary");
    const profileID = reply?.profileID;
    try {
      if (reply?.protocolVersion !== undefined && reply.protocolVersion !== 1)
        throw new Error("Unsupported native messaging version.");
      if (typeof profileID !== "string" || !profileID) throw new Error("Safari did not identify this profile.");
      const status = reply.historyStatus ?? (reply.ok ? "ready" : "unavailable");
      if (!reply.snapshot) throw new Error(reply.error ?? "Native helper did not return a summary.");
      const snapshot = validateSnapshotShape(reply.snapshot, profileID);
      if (status !== "ready" || reply.ok !== true) {
        if (allowStale) return {snapshot, profileID, status: status === "ready" ? "unavailable" : status, message: reply.error ?? "History refresh is incomplete. Cleanup is disabled."};
        throw new Error(reply.error ?? "History refresh is incomplete. Cleanup is disabled.");
      }
      try { validateSnapshot(snapshot, profileID); }
      catch (error) {
        if (allowStale) return {snapshot, profileID, status: "stale", message: error.message};
        throw error;
      }
      return {snapshot, profileID, status: "ready"};
    } catch (error) {
      error.profileID = typeof profileID === "string" && profileID ? profileID : "unavailable";
      error.code ??= "history-unavailable";
      throw error;
    }
  }
  async suffixList() {
    return bounded(() => this.audit.run("suffixRead",{},async () => {
      const response = await fetch(this.#api.runtime.getURL("public_suffix_list.dat"));
      if (!response.ok) throw new Error("Could not load the bundled domain list.");
      return response.text();
    }), "Loading the domain list");
  }
  openReview() {return this.audit.run("tabOpen",{},()=>this.#api.tabs.create({url:this.#api.runtime.getURL("review.html"),active:true}));}
}

// Safari may report false for <all_urls> even when all websites are allowed.
// Check the two schemes used by cookie URLs, before scanning and each removal.
export async function requireCookieAccess(api) {
  if (typeof api.cookies?.getAll !== "function" || typeof api.cookies?.remove !== "function")
    throw new Error("Safari’s cookie API is unavailable.");
  if (typeof api.permissions?.contains !== "function")
    throw new Error("Safari’s website permissions cannot be verified. Cleanup is disabled.");
  const allowed = await api.permissions.contains({origins: ["http://*/*", "https://*/*"]});
  if (allowed !== true)
    throw new Error("Allow this extension on all websites in Safari’s settings, then scan again.");
}
