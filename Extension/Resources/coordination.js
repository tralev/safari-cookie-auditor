/** Coordinate this extension's review tabs without storing credentials or cookie values. */
export class ReviewLocks {
  constructor(manager, waitMilliseconds = 10_000) {
    this.manager = manager;
    this.waitMilliseconds = waitMilliseconds;
  }
  async run(name, action) {
    if (typeof this.manager?.request !== "function")
      throw new Error("Safari cannot coordinate review tabs. Settings changes and cleanup are disabled.");
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.waitMilliseconds);
    try {
      return await this.manager.request(`cookie-auditor:${name}`, {signal: abort.signal}, async () => {
        clearTimeout(timer);
        return action();
      });
    } catch (error) {
      if (abort.signal.aborted) throw new Error("Another review tab is busy. Wait for it to finish, then try again.");
      throw error;
    } finally { clearTimeout(timer); }
  }
}
