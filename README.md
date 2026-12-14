# Safari Cookie Auditor

A macOS prototype for reviewing Safari cookies against recorded browsing-history frequency, protecting trusted logins, and deleting explicitly reviewed cookies through Safari's WebExtensions API.

**Prototype, not a production cleanup utility.** History is a site-usage estimate, not a measure of individual cookie use. Zero recorded visits can still represent an important login. Nothing is selected, trusted or deleted automatically.

## Review workflow

The review opens in a persistent Safari tab and shows three collapsible groups, including empty groups. Sites sort alphabetically within each group:

| Group | Rule | Available actions |
| --- | --- | --- |
| **Trusted** | Matches a saved trusted-domain rule | Always protected; not selectable |
| **Protected** | Non-trusted, visits at or above the configured limit | Select for bulk **Add selected sites to trusted**; deletion blocked |
| **Rarely visited** | Non-trusted, visits below the same limit | Select for bulk trust or explicit deletion review, subject to targeting checks |

“Rarely visited” is relative to **Protect sites with at least**, which defaults to 5. Lowering the limit moves qualifying sites into Protected; raising it moves them back. Trusted sites remain protected at any limit. A limit of 0 protects every site.

To work gradually, start with a high limit, select wanted sites from Protected and use the single bulk trust button. Lower the limit and repeat. Changing settings clears selection and pending deletion approval. Each cookie shows its site's visit count, not a fictional per-cookie usage count.

## Architecture

```mermaid
flowchart LR
    History[Safari History.db] -->|read-only SQLite backup| Host[Sandboxed macOS host]
    Host -->|host totals and dates| Shared[Encrypted App Group summary and status]
    Shared --> Handler[Sandboxed native messaging handler]
    Handler --> Review[Safari extension review tab]
    Cookies[Safari cookies API] -->|metadata only| Review
    Settings[Extension-local trusted rules and visit limit] --> Review
    Review -->|confirmed and revalidated removal| Cookies
```

The native host reads a consistent in-memory SQLite backup, including committed WAL data, and publishes only hostname totals and dates. Safari routes native messages to the containing app extension; its native-message application argument is ignored. The extension handler never opens Safari's history database. The extension groups domains using an offline Public Suffix List and removes cookies only through `browser.cookies.remove()`.

Safari's `History.db` schema is private and can change. This is not a documented Apple history API. Missing or invalid data blocks cleanup. Cookie operations and native messaging use the WebExtensions surface; see Apple's [native messaging](https://developer.apple.com/documentation/safariservices/messaging-between-the-app-and-javascript-in-a-safari-web-extension) and [browser compatibility](https://developer.apple.com/documentation/safariservices/assessing-your-safari-web-extension-s-browser-compatibility) documentation.

| Location | Responsibility |
| --- | --- |
| `Host/HistoryReader.swift` | Read-only SQLite backup and validated hostname aggregation |
| `Host/HostWorkflow.swift` | Native app states and allowed user intents |
| `Host/HistorySourceAccess.swift` | Read-only selected-file grants and encrypted bookmarks |
| `Shared/AuditStore.swift` | Encrypted, durable operation journal and retention |
| `Shared/AuditBridge.swift` | Strict, profile-bound audit/native protocol |
| `Extension/Resources/audit.js` | Mandatory intent/outcome gate around browser I/O |
| `Extension/Resources/activity.js` | Activity, redacted export and interrupted-operation recovery |
| `Shared/HistorySnapshot.swift` | Typed summaries and atomic publication status |
| `Extension/SafariWebExtensionHandler.swift` | Profile-aware, versioned native messaging |
| `Extension/Resources/core.js` | Domain grouping, protection, targeting and immutable plans |
| `Extension/Resources/review-machine.js` | Closed review states, transition guards and invariants |
| `Extension/Resources/review-controller.js` | I/O effects and operation ownership |
| `Extension/Resources/review-view.js` | Stable rows, disclosure state, focus and scroll retention |
| `Extension/Resources/settings.js` | Persistent settings, independent drafts and conflict handling |
| `Extension/Resources/coordination.js` | Web Locks coordination between review tabs |
| `Extension/Resources/safari.js` | Safari API adapter; cookie values discarded at the boundary |
| `Extension/Resources/cleanup.js` | Sequential revalidation, removal, verification and read-only diagnostics |

The review has 31 semantic states and 20 user intents. UI availability and command execution share the same guards. Late asynchronous completions cannot revive invalidated approval. The native host has a separate nine-state workflow; publication status is persisted separately from the last successful summary. See [STATE_MACHINE.md](STATE_MACHINE.md) for the graph, invariants and shutdown limits.

## Build and configure

Requirements: macOS, full Xcode with Safari extension support, an Apple development team able to provision the configured App Group, Python 3 and Node.js 24 or later for tests. Run `npm ci --ignore-scripts` to install the pinned development-only DOM test dependency. The project targets macOS 15 or later; this minimum target is not a claim that every supported OS/Safari combination has been integration-tested.

1. Clone the repository and open `SafariCookieAuditor.xcodeproj`.
2. Copy the signing template:

   ```sh
   cp Config/Developer.example.xcconfig Config/Developer.xcconfig
   ```

3. Set your `DEVELOPMENT_TEAM`, unique `AUDIT_BUNDLE_ID` and registered `AUDIT_APP_GROUP` in `Config/Developer.xcconfig`. This file is ignored by Git. Shared defaults live in `Config/Local.xcconfig`.
4. Check **Signing & Capabilities** for both targets. Both must use the same team and App Group, with provisioning that authorizes it. Keep **App Sandbox enabled on both targets**, with User Selected Files **Read Only** and app-scoped bookmarks on the host. Both targets must share the configured Keychain access group. Native network access is not enabled. This prototype is for local/direct distribution, not an App Store submission.
5. Select the **SafariCookieAuditor** scheme and **My Mac**, then build and run. The shared Run scheme uses Release without debugger attachment; base debugging entitlements are disabled. Verify the signed entitlements before using real data.
6. Enable the extension for the intended Safari profile and allow access to all websites. Open **Audit cookies → Open cookie review**.
7. Copy the profile key shown in the review to the native host. Click **Choose history files…**. The usual folder is `~/Library/Safari/`: press **Shift–Command–G** in the picker, paste this folder path and press Return. Command-click **History.db**, **History.db-wal** and **History.db-shm**, then click **Open**. Do not select `History.db-lock`. For a consistent standalone SQLite backup, select only its `.db` file. Other profiles can use different locations; choose the database belonging to the profile shown in Safari. The native app also displays these instructions and the paths of files just selected. Folders, symlinks, unrelated files and oversized sources are rejected.
8. The app does **not** request Full Disk Access. If macOS denies live history access, select a consistent standalone SQLite backup instead. Do not copy a live database and its sidecars one after another. The target-Mac selected-file and scan check passed; other environments and the remaining sandbox-denial checks still need verification. See [VALIDATION.txt](VALIDATION.txt).
9. Click **Read History & Publish Summary** in the host, then **Scan cookies & history** in Safari.
10. Review trusted rules, adjust the visit limit, and select sites. To delete, select only eligible Rarely visited sites, acknowledge the profile/trust check, inspect the deletion review and explicitly confirm. Keep the tab open until results appear.

For an upgrade from 0.1, choose the source files again: old path-only preferences do not grant access. The old plaintext shared summary is retired during host startup; publish a new encrypted summary. Revoke the previous app's Full Disk Access grant in System Settings after switching to this build. No new FDA grant is needed.

Only one manually bound profile summary is retained at a time. History expires for cleanup after 24 hours and the encrypted summary is removed on the next read. Publish fresh history and scan again when it expires. The host can close after publication and remembers the last successful source/profile pair. **Forget Summary** removes shared evidence and publication status. **Forget Source Access** removes saved bookmarks separately. Trust settings remain in extension-local storage.

For command-line builds with Xcode selected:

```sh
xcodebuild -project SafariCookieAuditor.xcodeproj \
  -scheme SafariCookieAuditor -configuration Release \
  -destination 'platform=macOS' build
```

If Xcode is installed elsewhere, set `DEVELOPER_DIR` to that Xcode application's `Contents/Developer` directory for the command.

## Private activity and recovery

Every application data operation goes through an audit gateway: its intent must be durably recorded before sensitive I/O begins, and its outcome must be recorded before success returns. Audit failure blocks further work. Cookie values, cookie names/paths and full history URLs are excluded from records; typed local domain labels are encrypted. Reads, writes, skipped lookups, policy changes, permissions and workflow transitions are traceable by operation/session/run IDs.

Open **Activity & recovery** in the review for recorded outcomes, older pages, redacted export, completed-record clearing and retention (1–365 days; default 30). The host also has **Show Activity**. An interrupted removal blocks another deletion until a fresh scan and explicit acknowledgment; recovery never retries the removal or claims it succeeded. Clearing/retention preserves unfinished operations. Export displays the current page as redacted text for deliberate copying.

Summary/status files and saved source grants are also encrypted, with keys in the shared local Keychain group. Activity and private file creation use restrictive permissions. [SECURITY.md](SECURITY.md) documents the implemented plan, operation coverage, bootstrap exceptions, remaining limits and verification steps. This is application-level traceability, not an independent record of every Safari or macOS syscall.

## Cleanup safeguards and limitations

- Trusted domains and sites at or above the visit limit cannot be deleted. A mixed Protected/Rarely visited selection cannot silently delete a subset.
- Every candidate is rechecked against current permissions, profile, history revision, saved trust rules and visit limit. Changed policy stops the batch.
- Safari removes by URL and name, not an exact domain/path tuple. Before removal, exactly one targeted lookup result must match the reviewed metadata. Empty or ambiguous lookups and changed metadata are skipped.
- Partitioned/first-party-isolated cookies, unknown store IDs and paths that URL construction would normalize are excluded before confirmation. Unsupported sites can still be trusted when policy permits.
- Removal is sequential and never retried automatically. Absence must be verified in both targeted lookup and broad inventory. Uncertain results stop the batch.
- Every completed or blocked cleanup refreshes the inventory. If refresh fails, the previous evidence remains explicitly labeled and deletion is disabled. Results identify their run, time, profile and site scope.
- Browsers provide no atomic check-and-remove transaction. A cookie may change between calls. Metadata comparison cannot detect a replacement that changes only the secret value. Closing selected sites reduces recreation and races but does not eliminate them.
- The extension discards cookie values at its API boundary. Values are not rendered, logged, saved or sent to the native host. There are no content scripts, telemetry, runtime list downloads or remote dependencies.
- The app never reads or rewrites `Cookies.binarycookies`, kills Safari processes, or deletes cache, local storage, IndexedDB or passwords.
- A scan covers the extension's visible cookie context. Other profiles, private browsing and web-app stores may be outside it. Each removal preserves the returned store ID.
- Browser/process shutdown is a nontransactional boundary. The app warns during mutations and starts with a fresh scan when reopened; it cannot reliably cancel an underlying browser operation after page destruction.

### Diagnosing skips

Select sites and click **Check selected cookie lookups**. This read-only action compares broad inventory before/after, URL/name/store, name/store and URL/store queries. Reports contain metadata and counts, never cookie values.

`lookup-empty`, `lookup-ambiguous` and `metadata-changed` are distinct outcomes. Safari has been observed returning a stable cookie in broad inventory while omitting it from URL-filtered queries. The prototype keeps its exact-target guard in that situation; it does not claim successful deletion or silently weaken the check. The underlying Safari implementation cause is not established by this observation.

For a stable empty URL lookup, the diagnostic report shows manual-removal instructions beside that cookie. A cleanup result skipped for `lookup-empty` also shows them: use **Safari → Settings → Privacy → Manage Website Data**, search for the cookie’s domain, select the matching website and click **Remove**. Safari removes that website’s cookies and other website data, and may sign you out. Close its tabs first to reduce cookie recreation, then scan again in Cookie Auditor. The app does not open Settings or perform this broader removal automatically. See [Apple’s instructions](https://support.apple.com/guide/safari/manage-cookies-sfri11471/mac).

## Tests

Run JavaScript tests:

```sh
npm ci --ignore-scripts
npm test
```

Run the complete local suite with full Xcode selected:

```sh
zsh Scripts/test.sh
```

The full suite covers JavaScript policy, state transitions and async regressions; SQLite/WAL reads; publication and host states; Swift-to-JavaScript response contracts; native type checks; project synchronization; and syntax/plist checks. Tests use synthetic data, not personal history or live cookies.

For rendered UI checks:

```sh
python3 -m http.server 8766 --bind 127.0.0.1
```

Open `http://127.0.0.1:8766/Tests/view.html`. Thirteen checks exercise the real view/controller with synthetic storage and cookie metadata, including grouping, alphabetical sorting, bulk trust, focus/scroll, repair, diagnosis, expiry, reconciliation and conflict display. The fixture never calls the live browser cookie API.

After adding a source or resource file, synchronize project references:

```sh
python3 Scripts/generate_project.py
python3 Scripts/generate_project.py --check
```

The synchronizer preserves existing settings and the shared scheme. After deliberately removing or renaming a managed file, `--prune` removes its generated references while preserving or reporting custom references.

See [VALIDATION.txt](VALIDATION.txt) for recorded checks and their limits. Integration testing in a disposable Safari profile is still needed for permissions, provisioning and browser-specific behavior on each intended environment.

## License

Application code is available under the [MIT License](LICENSE).

The bundled Public Suffix List remains under **MPL-2.0**, with its original notices intact. The MIT license does not replace that third-party license. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
