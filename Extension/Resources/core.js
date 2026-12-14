export const DEFAULT_VISIT_LIMIT = 5;
/**
 * Boundary records are validated at runtime before they authorize cleanup.
 * @typedef {{visits:number, uniquePages:number, firstVisit?:number|null, lastVisit?:number|null}} HostStatistics
 * @typedef {{schemaVersion:1, id:string, generatedAt:number, profileID:string, hosts:Object<string,HostStatistics>}} HistorySnapshot
 * @typedef {{trustedDomains:string[], visitLimit:number}} SavedSettings
 * @typedef {ReturnType<typeof metadata>} CookieMetadata
 * @typedef {ReturnType<typeof sitePolicy>} SitePolicy
 * @typedef {ReturnType<typeof createReviewPlan>} DeletionPlan
 */
export const trustedDomainsStamp = list => JSON.stringify([...list].sort());
export function validateVisitLimit(value) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("Enter a whole-number visit limit of 0 or more.");
  return value;
}
export function parseVisitLimit(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim()))
    throw new Error("Enter a whole-number visit limit of 0 or more.");
  return validateVisitLimit(Number(value.trim()));
}

export const MAX_HISTORY_AGE = 24 * 60 * 60 * 1000;
export const DEFAULT_WHITELIST = Object.freeze([
  "google.com", "google.pt", "google.es", "google.co.uk", "youtube.com",
  "microsoft.com", "microsoftonline.com", "live.com", "office.com",
  "office365.com", "outlook.com", "cloud.microsoft", "paypal.com", "paypalobjects.com",
  "amazon.com", "amazon.es", "amazon.co.uk", "discord.com", "steampowered.com",
  "steamcommunity.com", "apple.com", "icloud.com", "github.com", "openai.com", "chatgpt.com"
]);

export function normalizeHost(value) {
  const raw = String(value).trim().replace(/^\./, "").replace(/\.$/, "").toLowerCase();
  if (!raw || /[\s/@?#%\\]/u.test(raw) || (raw.includes(":") && !/^\[[0-9a-f:]+\]$/u.test(raw)))
    throw new Error("Enter a domain only, without a URL, wildcard, or port.");
  const host = new URL(`https://${raw}/`).hostname.toLowerCase();
  if (!host || host.includes("*") || host.includes("..")) throw new Error("Invalid domain.");
  return host;
}

const isIP = host => /^\d+\.\d+\.\d+\.\d+$/u.test(host) || host.startsWith("[");

export class PublicSuffixList {
  constructor(text) {
    this.exact = new Set(); this.wildcards = new Set(); this.exceptions = new Set();
    for (const raw of text.split(/\r?\n/u)) {
      const rule = raw.trim();
      if (!rule || rule.startsWith("//")) continue;
      const target = rule.startsWith("!") ? this.exceptions : rule.startsWith("*.") ? this.wildcards : this.exact;
      target.add(normalizeHost(rule.replace(/^!|^\*\./u, "")));
    }
    if (!this.exact.has("com") || !this.exact.has("co.uk")) throw new Error("Public Suffix List is unavailable.");
  }
  site(value) {
    const host = normalizeHost(value);
    if (isIP(host) || !host.includes(".")) return host;
    const labels = host.split(".");
    let suffixLength = 1;
    for (let i = 0; i < labels.length; i++) {
      const suffix = labels.slice(i).join(".");
      if (this.exceptions.has(suffix)) return labels.slice(-(labels.length - i)).join(".");
      if (this.exact.has(suffix)) suffixLength = Math.max(suffixLength, labels.length - i);
      if (i > 0 && this.wildcards.has(suffix)) suffixLength = Math.max(suffixLength, labels.length - i + 1);
    }
    return labels.length > suffixLength ? labels.slice(-suffixLength - 1).join(".") : null;
  }
  isPublicSuffix(host) {
    const normalized = normalizeHost(host);
    return this.site(normalized) === null || (!normalized.includes(".") && this.exact.has(normalized));
  }
}

export function parseWhitelist(text, psl) {
  return [...new Set(text.split(/\r?\n/u).map(s => s.trim()).filter(s => s && !s.startsWith("#")).map(s => {
    const host = normalizeHost(s);
    if (psl.isPublicSuffix(host)) throw new Error(`“${s}” is a public suffix; enter a specific site.`);
    return host;
  }))].sort();
}

export const isSubdomain = (host, parent) => host === parent || (!isIP(host) && host.endsWith(`.${parent}`));

export function validateSnapshotShape(snapshot, profileID) {
  if (!snapshot || Array.isArray(snapshot) || snapshot.schemaVersion !== 1 || typeof snapshot.id !== "string" || !snapshot.id)
    throw new Error("No valid history summary. Publish one in the Mac app.");
  if (typeof profileID !== "string" || !profileID || snapshot.profileID !== profileID) throw new Error("History profile does not match this Safari profile.");
  if (!Number.isFinite(snapshot.generatedAt) || snapshot.generatedAt <= 0)
    throw new Error("History summary timestamp is invalid.");
  if (!snapshot.hosts || typeof snapshot.hosts !== "object" || Array.isArray(snapshot.hosts) || !Object.keys(snapshot.hosts).length)
    throw new Error("History is empty. Cleanup is disabled.");
  for (const [host, stats] of Object.entries(snapshot.hosts)) {
    normalizeHost(host);
    if (!stats || Array.isArray(stats) || !Number.isSafeInteger(stats.visits) || stats.visits < 0 ||
        !Number.isSafeInteger(stats.uniquePages) || stats.uniquePages < 0 ||
        [stats.firstVisit, stats.lastVisit].some(v => v != null && !Number.isFinite(v)))
      throw new Error("History summary contains invalid statistics.");
  }
  return snapshot;
}

export function validateSnapshot(snapshot, profileID, now = Date.now()) {
  validateSnapshotShape(snapshot, profileID);
  if (snapshot.generatedAt > now + 60_000 || now - snapshot.generatedAt > MAX_HISTORY_AGE) {
    const error = new Error("History summary is stale or its timestamp is invalid. Publish a new summary.");
    error.code = "history-stale";
    throw error;
  }
  return snapshot;
}

export function aggregateHistory(snapshot, psl) {
  const result = new Map();
  for (const [host, stats] of Object.entries(snapshot.hosts)) {
    const site = psl.site(host) ?? normalizeHost(host);
    const row = result.get(site) ?? { visits: 0, lastVisit: null, firstVisit: null, uniquePages: 0 };
    row.visits += stats.visits; row.uniquePages += stats.uniquePages;
    if (!Number.isSafeInteger(row.visits) || !Number.isSafeInteger(row.uniquePages)) throw new Error("History total exceeds the supported range.");
    if (stats.lastVisit != null) row.lastVisit = Math.max(row.lastVisit ?? stats.lastVisit, stats.lastVisit);
    if (stats.firstVisit != null) row.firstVisit = Math.min(row.firstVisit ?? stats.firstVisit, stats.firstVisit);
    result.set(site, row);
  }
  return result;
}

// Keep only metadata. Values returned by Safari never enter UI state, storage, logs, or native messages.
export function metadata(cookie) {
  return {
    domain: cookie.domain, name: cookie.name, path: cookie.path, storeId: cookie.storeId,
    secure: cookie.secure, hostOnly: cookie.hostOnly, httpOnly: cookie.httpOnly,
    session: cookie.session, expirationDate: cookie.expirationDate ?? null,
    sameSite: cookie.sameSite ?? null,
    partitionKey: cookie.partitionKey ?? null, firstPartyDomain: cookie.firstPartyDomain ?? ""
  };
}
export const fingerprint = cookie => JSON.stringify(metadata(cookie));
export const identity = cookie => JSON.stringify([cookie.storeId, cookie.domain, cookie.name, cookie.path,
  cookie.partitionKey ?? null, cookie.firstPartyDomain ?? ""]);

export function removalDetails(cookie) {
  if (cookie.partitionKey != null || cookie.firstPartyDomain) throw new Error("Partitioned cookie: deletion is unsupported in this starter.");
  if (typeof cookie.storeId !== "string" || !cookie.storeId) throw new Error("Cookie store is unknown.");
  if (typeof cookie.name !== "string" || typeof cookie.secure !== "boolean" || typeof cookie.hostOnly !== "boolean")
    throw new Error("Cookie metadata is incomplete.");
  const host = normalizeHost(cookie.domain);
  if (typeof cookie.path !== "string" || !cookie.path.startsWith("/")) throw new Error("Cookie path is invalid.");
  const url = new URL(`${cookie.secure ? "https" : "http"}://${host}${cookie.path}`);
  // Avoid URL normalization selecting a different path (dot segments, ?/#, Unicode, etc.).
  if (url.hostname !== host || url.pathname !== cookie.path || url.search || url.hash)
    throw new Error("Cookie path cannot be targeted exactly by URL.");
  return { url: url.href, name: cookie.name, storeId: cookie.storeId };
}

/** Static targeting support; live ambiguity and changes are checked during cleanup. */
export function assessTargeting(cookie) {
  try { return {supported: true, details: removalDetails(cookie)}; }
  catch (error) { return {supported: false, reason: error.message}; }
}

export function sitePolicy({site, visits, trustedRule}, psl, visitLimit) {
  const trusted = trustedRule !== null;
  const publicSuffix = psl.isPublicSuffix(site);
  const group = trusted ? "trusted" : visits >= visitLimit ? "protected" : "rare";
  const locked = group !== "rare" || publicSuffix;
  return {trusted, protected: group !== "rare", publicSuffix, locked, group,
    canTrust: !trusted && !publicSuffix, policyAllowsDeletion: !locked,
    reason: trusted ? `Trusted (${trustedRule})` : publicSuffix ? "Protected public suffix" : group === "protected"
      ? `Protected (${visitLimit}+ visits)` : "Eligible for deletion review"};
}

export function rankCookies(cookies, snapshot, whitelist, psl, visitLimit = DEFAULT_VISIT_LIMIT) {
  validateVisitLimit(visitLimit);
  const history = aggregateHistory(snapshot, psl);
  const rows = new Map();
  for (const cookie of cookies) {
    const host = normalizeHost(cookie.domain);
    const site = psl.site(host) ?? host;
    const row = rows.get(site) ?? { site, cookies: [], ...(history.get(site) ?? {visits: 0, uniquePages: 0, lastVisit: null}), trustedRule: null };
    row.cookies.push(cookie);
    // Whitelisting a subdomain protects the whole registrable site conservatively.
    // Protect parent-domain cookies too, including across private PSL boundaries.
    row.trustedRule ??= whitelist.find(trusted => psl.site(trusted) === site || isSubdomain(host, trusted) || isSubdomain(trusted, host)) ?? null;
    rows.set(site, row);
  }
  for (const row of rows.values()) {
    Object.assign(row, sitePolicy(row, psl, visitLimit));
    row.supportedCookies = []; row.excludedCookies = [];
    for (const cookie of row.cookies) {
      const targeting = assessTargeting(cookie);
      if (targeting.supported) row.supportedCookies.push(cookie);
      else row.excludedCookies.push({cookie, reason: targeting.reason});
    }
    row.canReviewDeletion = row.policyAllowsDeletion && row.supportedCookies.length > 0;
    if (row.policyAllowsDeletion && !row.canReviewDeletion) row.reason = "No supported cookies for deletion";

  }
  const groupOrder = {trusted: 0, protected: 1, rare: 2};
  return [...rows.values()].sort((a,b) => groupOrder[a.group] - groupOrder[b.group] || a.site.localeCompare(b.site));
}

// Called again for every cookie, using freshly read settings and history.
export function assertDeletionAllowed(cookie, snapshot, whitelist, psl, visitLimit, reviewed) {
  validateVisitLimit(visitLimit);
  if (trustedDomainsStamp(whitelist) !== reviewed.whitelistStamp || snapshot.id !== reviewed.snapshotID || visitLimit !== reviewed.visitLimit)
    throw new Error("History, trusted domains or visit limit changed. Scan and review again.");
  const row = rankCookies([cookie], snapshot, whitelist, psl, visitLimit)[0];
  if (!row || row.locked) throw new Error("This site is protected by the trusted list or visit limit.");
  if (!row.canReviewDeletion) throw new Error("This cookie cannot be targeted safely by Safari’s API.");
}

// Selecting a protected site permits adding trust, never deletion.
export function selectionActions(rows, selectedSites) {
  const selectedRows = rows.filter(row => selectedSites.has(row.site));
  return {
    trustSites: selectedRows.filter(row => row.canTrust).map(row => row.site),
    deletionRows: selectedRows.length && selectedRows.every(row => row.policyAllowsDeletion) && selectedRows.some(row => row.canReviewDeletion) ? selectedRows : [],
    hasProtected: selectedRows.some(row => row.locked)
  };
}

/** Capture a detached, immutable approval record; subsequent evidence cannot edit it. */
export function createReviewPlan(scan, rows) {
  validateSnapshot(scan.snapshot, scan.profileID);
  validateVisitLimit(scan.settings.visitLimit);
  if (!rows.length || !rows.every(row => row.policyAllowsDeletion) || !rows.some(row => row.canReviewDeletion))
    throw new Error("Select eligible Rarely visited sites before reviewing deletion.");
  const plan = structuredClone({
    cookies: rows.flatMap(row => row.supportedCookies.map(metadata)),
    rows: rows.map(row => ({site: row.site, group: row.group, visits: row.visits,
      candidateCount: row.supportedCookies.length, excludedCount: row.excludedCookies.length})),
    excluded: rows.flatMap(row => row.excludedCookies.map(({cookie, reason}) => ({cookie: metadata(cookie), reason}))),
    snapshotID: scan.snapshot.id, profileID: scan.profileID,
    whitelistStamp: trustedDomainsStamp(scan.settings.trustedDomains), visitLimit: scan.settings.visitLimit
  });
  const freeze = value => {
    if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
    return value;
  };
  return freeze(plan);
}
