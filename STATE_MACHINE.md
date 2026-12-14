# Executable state machines

The production review workflow is `Extension/Resources/review-machine.js`.
It is a closed semantic graph: 30 named states, 20 user intents, and explicit
asynchronous events. `transition()` is the only writer. The controller owns its
immutable machine privately; it runs I/O and sends results tagged with an operation
ID. Late completions cannot revive invalidated operations. `can()` drives both
command guards and visible button availability. `assertState()` checks invariants
on every transition. `project()` is a read-only compatibility view, not another
writable source of flags.

Domain names, counts, filter text, disclosure state, source/profile keys, saved
policy and independent drafts are payloads. Selection classes, acknowledgment,
approval, pending effects, retained evidence, reconciliation and outcomes are
behaviorally distinct states. Unknown events/states are programming errors;
disallowed user commands do no I/O. This is runtime enforcement, not a formal
proof or static JavaScript type system.

Main flow:

```mermaid
stateDiagram-v2
  [*] --> starting
  starting --> scanning: initialize / scan
  scanning --> readyEmpty: valid evidence
  scanning --> inspectionEmpty: retained evidence
  scanning --> settingsRepair: invalid saved fields
  readyEmpty --> protectedSelected: select Protected
  readyEmpty --> rareSelected: select Rarely visited
  protectedSelected --> mixedSelected: also select Rarely visited
  rareSelected --> rareAcknowledged: acknowledge
  rareAcknowledged --> reviewingDeletion: review
  reviewingDeletion --> waitingCleanupLock: confirm / allocate run
  waitingCleanupLock --> checkingCandidate: lock acquired
  checkingCandidate --> removingCandidate: exact metadata + authorization
  checkingCandidate --> checkingCandidate: skip / next candidate
  removingCandidate --> verifyingCandidate: actual removal settles
  verifyingCandidate --> checkingCandidate: verified / next candidate
  removingCandidate --> stoppingRemoval: authority invalidated
  stoppingRemoval --> reconciling: pending mutation settles
  checkingCandidate --> reconciling: batch finished or blocked
  verifyingCandidate --> reconciling: batch finished or uncertain
  reconciling --> resultsCurrent: inventory refreshed
  reconciling --> resultsRetained: refresh failed
  reviewingDeletion --> inspectionEmpty: expiry / permission or cookie change
  protectedSelected --> waitingSettingsLock: bulk Add to trusted
  mixedSelected --> waitingSettingsLock: bulk Add to trusted
  rareSelected --> waitingSettingsLock: bulk Add to trusted
  waitingSettingsLock --> savingSettings: lock acquired
  savingSettings --> readyEmpty: saved + reranked
  rareSelected --> diagnosing: read-only lookup check
  diagnosing --> rareSelected: completed
```

The diagram is a readable main path. `STATES`, `INTENTS`, `can()` and `transition()`
are authoritative for the complete guarded graph, including editing both fields,
repair, unsupported-only selection, missing evidence, failures and closing.
`Tests/machine-fixtures.js` reaches every declared state through real transitions.
`Tests/machine.test.js` executes all 620 state/intent pairs and verifies invariants,
UI guard agreement, stale callback rejection and restricted deletion entry.

Important rules:
- Trusted rows are never selectable. Protected or mixed selections can be bulk
  trusted, never partially deleted. Unsupported-only sites remain trustable.
- Selection changes revoke acknowledgment. Policy edits revoke selection and plan.
- Each draft and its save error has an independent lifetime. Saving one field
  preserves the other draft; external conflicts cannot be hidden by that draft.
- Each confirmation immediately owns a new run ID, time, profile and site scope.
  Lock failure belongs to this run, never the previous run's successful results.
- Every cleanup outcome passes through reconciliation. Fresh inventory replaces
  obsolete rows. Failure retains clearly dated evidence and disables deletion.
- Expiry has a timer and a command-boundary check for throttled background tabs.
- Cookie change notifications invalidate idle evidence. During cleanup, every
  candidate is checked directly and a mandatory final inventory replaces the
  scan; the operation's own cookie notification cannot cancel itself.
- Pending writes/removals hold their locks until the actual API promise settles.
  An invalidated pending removal enters stoppingRemoval; no next removal starts.
- Safari owns before-unload prompts. The app warns during mutations, stays in the
  actual operation while the prompt is open, and enters closed on pagehide. It
  does not invent an observable closeWarning/stay state for browser-owned UI.
  Browser/process termination remains a nontransactional boundary; reopening
  starts a fresh scan. No automatic mutation retries are scheduled.

The native host uses `Host/HostWorkflow.swift`: ready, choosingSource, publishing,
published, failed, forgetting, forgotten, auditBlocked, closed. Controls and handler guards use
the same allowed intents. Operation IDs reject late completions; close/quit waits
for an active publication. The existing separate shared-publication record in
`Shared/HistorySnapshot.swift` remains the durable bridge: publishing / ready /
failed, with attempt and snapshot IDs. An old summary is never promoted to ready
by an incomplete or failed publication.

## Lookup diagnostics

Check selected cookie lookups is read-only. It compares broad inventory before
and after, URL/name/store, name/store and URL/store queries. Reports contain only
metadata, counts, identities and differing field names; never cookie values.
Cleanup records lookup-empty, lookup-ambiguous or metadata-changed distinctly.
An exact target remains mandatory; no weaker API fallback is used. Removal must
be absent from both targeted lookup and broad inventory before being verified.

## Audit lifecycle

The separate `AuditClient` lifecycle (`opening`, `ready`, `blocked`) composes with the review graph. `auditUnavailable` moves any live review state to `auditBlocked`, revokes approval and stops subscriptions. A page reload may restore recording, but it does not replay a mutation. `auditNeedsRecovery` independently blocks deletion entry when this profile has unfinished removal intents.

```mermaid
stateDiagram-v2
  [*] --> opening
  opening --> ready: native journal available
  opening --> blocked: journal or key unavailable
  ready --> recordingIntent: user requests data operation
  recordingIntent --> performing: intent committed and authority rechecked
  recordingIntent --> blocked: append failed
  performing --> recordingOutcome: API settles
  recordingOutcome --> ready: outcome committed
  recordingOutcome --> blocked: append failed / retain uncertainty
  performing --> unknown: page or process terminated
  unknown --> ready: reopen, scan, explicitly acknowledge uncertainty
```

`performing` and recording states above describe per-operation lifecycle; concurrent reads retain separate operation IDs. A pending removal is represented durably in SQLite. Recovery holds the cleanup Web Lock, requires fresh evidence, records an unknown outcome and performs no removal. The audit gate repeats asynchronous authorization and a final synchronous state guard immediately before Safari's removal call; logging latency cannot preserve stale deletion approval. A late read completion may still record its result after the caller times out.

The native host also enters `auditBlocked` on journal failure. The user can close it and restore storage/key access; no operation silently falls back to unlogged I/O. Source/publication and activity operations remain separately recorded. Cookie API effects and native journal commits cannot form one atomic transaction.
