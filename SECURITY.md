# Security design and implemented modification plan

This prototype handles browsing metadata and access to login cookies. Its security boundaries and its activity history are separate controls. A truthful audit trail does not grant safe filesystem access by itself.

## Plan and implementation

| Stage | Implemented change | Verification |
| --- | --- | --- |
| 1 — Restrict source access | Both native targets sandboxed; host has selected-file read-only access and scoped bookmarks, no network entitlement or folder grant. | Source validation tests; signed entitlement inspection. Live picker grants require the manual smoke test below. |
| 2 — Minimize and protect data | Raw cookie change payloads do not leave the gateway. Summary/status, source bookmarks and journal details use AES-GCM with a local shared Keychain key. Files are created privately and replaced atomically. | Canary, cipher round-trip, symlink, permission and input-boundary tests. |
| 3 — Record effects | SQLite transactions commit intent before application data I/O and outcome afterward. Native messages have bounded allowlisted schemas and Safari-derived profile identity. | Fault-injected pre/post-effect journal failures; ownership and rejected-message tests. |
| 4 — Recover explicitly | Journal failure blocks further work. Unfinished removals block new deletion; fresh scan plus explicit acknowledgment records uncertainty without retry. | State/intent matrix, browser gateway and recovery UI tests. |
| 5 — Make activity usable | Local Activity view, older pages, redacted page export, retention and clearing of completed operations. Three site groups and bulk trust are preserved. | DOM tests for activity, recovery, grouping, thresholds and bulk trust. |
| 6 — Harden runtime | Default-deny CSP, no remote scripts, non-debuggable local Run/Release configuration, bounded history processing. | Configuration tests, compiler checks, signed Release build and codesign verification. |

## Allowed data access

The host may read only user-selected history `.db` files and the explicitly selected matching SQLite `-wal`/`-shm` sidecars. It does not write those sources, modify Safari's cookie files, request FDA, run a privileged helper, or accept filesystem paths from JavaScript. File extensions are input validation; **App Sandbox and read-only grants** are the access boundary. A selected database is still untrusted input.

The app needs normal runtime/system resources and private writable storage. Its declared application storage is:

- Host container: encrypted `source.sealed` containing read-only bookmarks and profile binding. Legacy source preference removal is a logged migration/forget operation.
- App Group: encrypted `history-snapshot-v2.sealed` and publication status; private `PrivateActivity/activity.db` and SQLite journal files.
- Shared local Keychain group: a 256-bit encryption key, available only while unlocked and not migrated to another device.
- Safari extension-local storage: trusted-domain rules, visit limit and schema version. These preferences remain local to Safari and are not uploaded or copied wholesale into the activity journal.

The old plaintext v1 summary is removed during host startup. Summaries expire after 24 hours and are removed on their next read, rather than by a background daemon. There is one manually bound profile summary at a time. An idle, closed app does not execute retention timers.

A literal “only .db files anywhere” rule would exclude SQLite sidecars, executable resources, settings and the audit log's own supporting files. This implementation restricts **external user data** and documents app-owned/system exceptions. Selecting a file does not override other macOS access controls. If live history access fails, use a consistent standalone snapshot; do not broaden permissions or copy changing DB/WAL files independently.

## Operation journal

`AuditStore` records typed encrypted events with event/operation/session/run IDs, actor, profile token, build, time, operation, stage and bounded context. Cookie reads record counts; targeting/removal records use opaque resource references and optional encrypted domain labels. Policy writes have revision identifiers. Outcomes record elapsed time where measured. The native handler derives profile identity from Safari; clients cannot choose actor, key, storage path or SQL.

The JavaScript gateway owns cookie, settings, permission, native-message, bundled PSL and review-tab I/O. Host source grants, reads, bookmark storage, publication, forgetting and activity access are recorded. Workflow intents and transitions are also recorded. Source/query or multi-file publication spans are logical operations, not individual filesystem page accesses. Teardown/revocation of subscriptions and file grants must still run if logging fails; it cannot be held hostage by a failed logger.

Journal bootstrap opens app-owned storage and accesses its Keychain key before the logger can operate. Journal-internal SQL, encryption, key access and transport of log records are not recursively logged. Neither bootstrap nor recovery silently reads cookies or browsing history. Source/path validation occurs inside the recorded source operation. An unreadable key or journal prevents new sensitive operations. The review exposes Restore activity access for a deliberate maintenance attempt; it never restores deletion approval. Reload the review after resolving storage/key issues or clearing completed activity.

Durability uses SQLite transactions, `synchronous=FULL` and macOS full-fsync configuration. Journal writes are serialized across processes; SQLite is not assumed to be single-process. The journal has a page cap and an event budget with maintenance headroom. Normal appends stop before that headroom is exhausted. Retention and clear preserve unfinished operations. Completion of a logged API call is distinct from verified cookie absence; verification reads and cleanup outcome codes remain separate records.

Never serialize raw API payloads or exceptions into a log. The journal excludes cookie values, cookie names/paths, authentication headers, full history URLs and query strings, database rows and bookmark blobs. Domain labels and timing still constitute private activity. Exports remove domain/resource/profile detail and show only a deliberate current page of bounded records. Stored metadata is not anonymous merely because it uses tokens.

## Recovery and concurrency

An intent committed before a crash may or may not have reached Safari. A native journal write and a Safari cookie mutation cannot share one transaction. Reopening therefore never repeats deletion. Interrupted removals in the current profile block a new removal until the user obtains a fresh scan and acknowledges the unknown outcome under the cleanup lock. Current presence or absence does not prove which actor changed the cookie.

The gate checks authority again after logging latency and immediately before removal. A blocked logger revokes review approval, stops subscriptions and prevents further sensitive I/O. A read timeout does not cancel the underlying Safari promise; its eventual result can still be recorded while the page exists. Browser termination can prevent that final record, leaving the durable intent as evidence of uncertainty.

## Limits and threat model

- This is application-level traceability, not an independent system monitor. It cannot attest every Safari/OS syscall or prove that compromised application code did not bypass the logger.
- AES-GCM detects corrupted/tampered record contents, but does not prevent deletion, rollback or replacement of an entire database by an attacker with the app's storage/key authority. App Group membership is shared write authority, not append-only isolation. No “tamper-proof” claim is made.
- Cookie/all-websites permissions remain powerful. Trusted/protected rules are application policy, not separate Safari permission boundaries. CSP restricts extension content but cannot make arbitrary malicious extension code harmless.
- History processing accepts at most 64 MiB per selected source file, 100,000 rows per history table and 20,000 hosts, with bounded text and time. SQLite memory usage is monitored during query progress at a 128 MiB budget with a 96 MiB soft limit. Apple's runtime does not expose a hard per-allocation limit here; transient overshoot is possible. Large sources fail closed rather than silently producing partial rankings.
- Key loss makes encrypted records unavailable. A locked/unavailable key blocks operation; there is no plaintext fallback. App encryption is not protection against the running authorized app itself.
- The history schema is private and may change. The minimum deployment target does not establish integration support for every Safari/macOS version.

## Validation and manual smoke test

Run `npm ci --ignore-scripts`, `npm test` and `zsh Scripts/test.sh`. `VALIDATION.txt` separates completed checks from the remaining live check.

For the target Mac's manual smoke test, first use synthetic standalone and WAL fixtures. With FDA absent, choose just the fixture DB (plus exactly its sidecars in WAL mode), publish, inspect Activity and reopen to exercise bookmark resolution. Confirm the sandbox denies writing the selected file and reading an unselected sibling using a dedicated signed test harness. Then test the intended Safari source; if access is denied, use a consistent snapshot. Verify the browser and host share the same activity key and that a real harmless cleanup generates intent, API outcome, verification and reconciliation records. Do not use valuable login cookies for this check.

Before distributing, archive/export using Apple's standard signing and notarization workflow. Inspect each executable's final entitlements: sandbox enabled, selected-file access read-only where needed, no `get-task-allow`, no native network entitlements. A local development signature is not notarization.
