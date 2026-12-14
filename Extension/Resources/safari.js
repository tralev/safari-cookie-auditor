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
  constructor(api) {
    this.api = api;
    this.storage = {
      get: keys => bounded(() => api.storage.local.get(keys), "Reading settings"),
      set: patch => api.storage.local.set(patch)
    };
    this.storageChanges = api.storage?.onChanged;
    this.cookies = {
      getAll: details => bounded(async () => (await api.cookies.getAll(details)).map(metadata), "Reading cookies"),
      remove: details => api.cookies.remove(details)
    };
  }
  watchCookies(listener) {
    const event=this.api.cookies?.onChanged;
    event?.addListener(listener); return () => event?.removeListener(listener);
  }
  watchPermissions(listener) {
    const events=[this.api.permissions?.onAdded,this.api.permissions?.onRemoved];
    events.forEach(event=>event?.addListener(listener));
    return ()=>events.forEach(event=>event?.removeListener(listener));
  }
  permission() { return bounded(() => requireCookieAccess(this.api), "Checking website access"); }
  async history({allowStale = false} = {}) {
    const reply = await bounded(() => this.api.runtime.sendNativeMessage("com.tralev.SafariCookieAuditor", {type: "getHistorySummary"}), "Reading the history summary");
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
    return bounded(async () => {
      const response = await fetch(this.api.runtime.getURL("public_suffix_list.dat"));
      if (!response.ok) throw new Error("Could not load the bundled domain list.");
      return response.text();
    }, "Loading the domain list");
  }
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
