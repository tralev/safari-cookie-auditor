import {DEFAULT_WHITELIST, DEFAULT_VISIT_LIMIT, parseWhitelist, validateVisitLimit, trustedDomainsStamp} from "./core.js";

export const SETTINGS_SCHEMA_VERSION = 1;
export const settingsStamp = settings => JSON.stringify([trustedDomainsStamp(settings.trustedDomains), settings.visitLimit]);
const rawStamp = value => `invalid:${JSON.stringify(value)}`;

/** Validated storage and deliberate field repair. All readers wait for pending writes. */
export class SettingsStore {
  constructor({storage, changes, locks, psl, pendingMilliseconds = 15_000}) {
    Object.assign(this, {storage, changes, locks, psl, pendingMilliseconds});
  }
  async inspectUnlocked() {
    const raw = await this.storage.get(["trustedDomains", "visitLimit", "settingsSchemaVersion"]);
    const values = {}, errors = {};
    if (raw.settingsSchemaVersion !== undefined && raw.settingsSchemaVersion !== SETTINGS_SCHEMA_VERSION)
      errors.schema = "This settings version is unsupported. Cleanup and editing are disabled.";
    try {
      const trusted = raw.trustedDomains === undefined ? DEFAULT_WHITELIST : raw.trustedDomains;
      if (!Array.isArray(trusted) || !trusted.every(value => typeof value === "string")) throw new Error("Use one valid domain per line.");
      values.trustedDomains = parseWhitelist(trusted.join("\n"), this.psl);
    } catch (error) { errors.trustedDomains = `Repair the trusted list: ${error.message}`; }
    try { values.visitLimit = validateVisitLimit(raw.visitLimit === undefined ? DEFAULT_VISIT_LIMIT : raw.visitLimit); }
    catch (error) { errors.visitLimit = `Repair the saved visit limit: ${error.message}`; }
    return {
      raw, values, errors, valid: !Object.keys(errors).length,
      trustedStamp: errors.trustedDomains ? rawStamp(raw.trustedDomains) : trustedDomainsStamp(values.trustedDomains)
    };
  }
  inspect() { return this.locks.run("settings", () => this.inspectUnlocked()); }
  async read() {
    const inspection = await this.inspect();
    if (!inspection.valid) throw new Error(Object.values(inspection.errors).join(" "));
    return inspection.values;
  }
  async subscribe(listener) {
    const changed = (changes, area) => {
      if (area === "local" && ["trustedDomains", "visitLimit", "settingsSchemaVersion"].some(key => key in changes)) listener(changes);
    };
    await this.changes.addListener(changed);
    return () => this.changes.removeListener(changed);
  }
  async update(makePatch, {onPending = () => {}, onLock = () => {}} = {}) {
    return this.locks.run("settings", async () => {
      onLock();
      const current = await this.inspectUnlocked();
      if (current.errors.schema) throw new Error(current.errors.schema);
      const patch = {...makePatch(current), settingsSchemaVersion: SETTINGS_SCHEMA_VERSION};
      // A notice is not cancellation. The lock remains held until the actual write settles.
      const timer = setTimeout(onPending, this.pendingMilliseconds);
      try { await this.storage.set(patch); }
      finally { clearTimeout(timer); }
      const persisted = await this.inspectUnlocked();
      for (const [key, value] of Object.entries(patch)) {
        if (JSON.stringify(persisted.raw[key]) !== JSON.stringify(value))
          throw new Error("Settings changed while saving. Discard edits and reload before continuing.");
      }
      return persisted;
    });
  }
  addTrusted(sites, options) {
    return this.update(current => {
      if (current.errors.trustedDomains) throw new Error(current.errors.trustedDomains);
      return {trustedDomains: parseWhitelist([...current.values.trustedDomains, ...sites].join("\n"), this.psl)};
    }, options);
  }
  replaceTrusted(text, expectedStamp, options) {
    const next = parseWhitelist(text, this.psl);
    return this.update(current => {
      if (current.trustedStamp !== expectedStamp)
        throw new Error("The trusted list changed in another tab. Copy your edits, then use Discard edits & reload.");
      return {trustedDomains: next};
    }, options);
  }
  setVisitLimit(value, options) {
    const visitLimit = validateVisitLimit(value);
    return this.update(() => ({visitLimit}), options);
  }
}
