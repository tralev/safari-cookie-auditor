import Foundation
import SQLite3

@main
struct HistoryReaderTests {
    static func tryNormalized(_ value: String) -> String { try! HistorySnapshot.normalizedProfileID(value) }
    static func tryLoad(_ url: URL) -> HistorySnapshot { try! SnapshotStore.load(from: url) }
    static func main() throws {
        var workflow = HostWorkflow()
        let attemptID = UUID()
        precondition(workflow.begin(.publish, id: attemptID))
        for intent in HostWorkflow.Intent.allCases { precondition(!workflow.allows(intent)) }
        workflow.complete(UUID(), succeeded: true)
        precondition(workflow.state == .publishing)
        workflow.complete(attemptID, succeeded: false)
        precondition(workflow.state == .failed && workflow.operationID == nil)
        precondition(workflow.begin(.publish, id: attemptID))
        workflow.complete(attemptID, succeeded: true)
        precondition(workflow.state == .published)
        precondition(workflow.begin(.chooseSource, id: attemptID))
        workflow.complete(attemptID, succeeded: true)
        precondition(workflow.state == .ready)
        precondition(workflow.begin(.forget, id: attemptID))
        workflow.complete(attemptID, succeeded: true)
        precondition(workflow.state == .forgotten)
        precondition(workflow.begin(.close))
        for intent in HostWorkflow.Intent.allCases { precondition(!workflow.allows(intent)) }
        print("Swift host workflow tests passed: legal intents, pending ownership, late completion, failure, retry and close.")
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("cookie-auditor-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = directory.appendingPathComponent("History.db")
        var db: OpaquePointer?
        precondition(sqlite3_open(path.path, &db) == SQLITE_OK)
        defer { sqlite3_close(db) }
        func sql(_ text: String) { precondition(sqlite3_exec(db, text, nil, nil, nil) == SQLITE_OK) }
        sql("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
        sql("CREATE TABLE history_items(id INTEGER PRIMARY KEY, url TEXT, visit_count INTEGER);")
        sql("CREATE TABLE history_visits(history_item INTEGER, visit_time REAL);")
        sql("INSERT INTO history_items VALUES (1,'https://www.example.co.uk/a?private=query',7),(2,'https://www.example.co.uk/b',3),(3,'https://zero.test',0),(4,'file:///private.txt',99);")
        sql("INSERT INTO history_visits VALUES (1,0),(1,100),(2,200),(3,300);")
        // Writer stays open; committed changes remain in the WAL during the read.
        precondition(FileManager.default.fileExists(atPath: path.path + "-wal"))
        let before = try Data(contentsOf: path)
        let beforeWAL = try Data(contentsOf: URL(fileURLWithPath: path.path + "-wal"))
        let snapshot = try HistoryReader.read(source: path, profileID: "default")
        precondition(snapshot.hosts.count == 2)
        let stats = snapshot.hosts["www.example.co.uk"]!
        precondition(stats.visits == 10 && stats.uniquePages == 2)
        precondition(stats.firstVisit == 978_307_200_000)
        precondition(stats.lastVisit == 978_307_400_000)
        precondition(snapshot.hosts["zero.test"]?.visits == 0)
        let encoded = String(data: try JSONEncoder().encode(snapshot), encoding: .utf8)!
        precondition(!encoded.contains("private=query"))
        let after = try Data(contentsOf: path)
        let afterWAL = try Data(contentsOf: URL(fileURLWithPath: path.path + "-wal"))
        precondition(after == before && afterWAL == beforeWAL)
        let missing = directory.appendingPathComponent("absent.db")
        do { _ = try HistoryReader.read(source: missing, profileID: "default"); fatalError("Expected failure") }
        catch is AuditError { precondition(!FileManager.default.fileExists(atPath: missing.path)) }
        for badCount in ["NULL", "'not-a-number'", "1.5", "-1", "9007199254740992"] {
            sql("UPDATE history_items SET visit_count=\(badCount) WHERE id=1;")
            do { _ = try HistoryReader.read(source: path, profileID: "default"); fatalError("Expected count failure: \(badCount)") }
            catch is AuditError {}
        }
        sql("UPDATE history_items SET visit_count=7 WHERE id=1;")
        let uuid = UUID().uuidString
        precondition(tryNormalized(uuid.lowercased()) == uuid)
        do { _ = try HistoryReader.read(source: path, profileID: "wrong-profile"); fatalError("Expected profile failure") }
        catch is AuditError {}

        let stored = directory.appendingPathComponent("summary.json")
        try SnapshotStore.save(snapshot, to: stored)
        precondition(tryLoad(stored).hosts["www.example.co.uk"]?.visits == 10)
        let permissions = try FileManager.default.attributesOfItem(atPath: stored.path)[.posixPermissions] as? NSNumber
        precondition(permissions?.intValue == 0o600)
        let originalSummary = try Data(contentsOf: stored)
        let oversized = HistorySnapshot(schemaVersion: 1, id: "large", generatedAt: snapshot.generatedAt, profileID: "default",
                                        sourceLabel: String(repeating: "x", count: SnapshotStore.maximumBytes), hosts: snapshot.hosts)
        do { try SnapshotStore.save(oversized, to: stored); fatalError("Expected write size failure") } catch is AuditError {}
        let afterRejectedWrite = try Data(contentsOf: stored)
        precondition(afterRejectedWrite == originalSummary)
        try Data(repeating: 32, count: SnapshotStore.maximumBytes + 1).write(to: stored)
        do { _ = try SnapshotStore.load(from: stored); fatalError("Expected read size failure") } catch is AuditError {}
        var malformed = try JSONSerialization.jsonObject(with: originalSummary) as! [String: Any]
        malformed["schemaVersion"] = 2
        try JSONSerialization.data(withJSONObject: malformed).write(to: stored)
        do { _ = try SnapshotStore.load(from: stored); fatalError("Expected schema version failure") } catch is AuditError {}
        try SnapshotStore.save(snapshot, to: stored)
        let legacy = SnapshotStore.reply(profileID: "default", at: stored)
        precondition(legacy.ok && legacy.historyStatus == "ready")
        do { _ = try SnapshotStore.beginPublication(profileID: "wrong", at: stored); fatalError("Expected invalid profile") } catch is AuditError {}
        precondition(SnapshotStore.reply(profileID: "default", at: stored).ok)
        let attempt = try SnapshotStore.beginPublication(profileID: "default", at: stored)
        let publishing = SnapshotStore.reply(profileID: "default", at: stored)
        precondition(!publishing.ok && publishing.historyStatus == "publishing" && publishing.snapshot?.id == snapshot.id)
        try SnapshotStore.failPublication(attempt, message: "Synthetic refresh failure", at: stored)
        let failed = SnapshotStore.reply(profileID: "default", at: stored)
        precondition(!failed.ok && failed.historyStatus == "failed" && failed.snapshot?.id == snapshot.id)
        let replacement = HistorySnapshot(schemaVersion: 1, id: UUID().uuidString, generatedAt: snapshot.generatedAt,
                                          profileID: "default", sourceLabel: snapshot.sourceLabel, hosts: snapshot.hosts)
        let next = try SnapshotStore.beginPublication(profileID: "default", at: stored)
        do { try SnapshotStore.publish(replacement, attempt: attempt, at: stored); fatalError("Expected superseded publication failure") } catch is AuditError {}
        try SnapshotStore.publish(replacement, attempt: next, at: stored)
        let ready = SnapshotStore.reply(profileID: "default", at: stored)
        precondition(ready.ok && ready.snapshot?.id == replacement.id)
        let mismatched = SnapshotStore.reply(profileID: uuid, at: stored)
        precondition(!mismatched.ok && mismatched.profileID == uuid && mismatched.snapshot == nil)

        let suiteName = "cookie-auditor-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let preferences = HistorySourcePreferences(defaults: defaults)
        precondition(preferences.load() == nil)
        try preferences.save(source: path, profileID: uuid.lowercased())
        precondition(preferences.load()?.source == path && preferences.load()?.profileID == uuid)
        do { try preferences.save(source: path, profileID: "wrong"); fatalError("Expected invalid binding") } catch is AuditError {}
        precondition(preferences.load()?.profileID == uuid)

        if CommandLine.arguments.count > 1 {
            let stale = HistorySnapshot(schemaVersion: 1, id: "stale", generatedAt: 1_000,
                                       profileID: "default", sourceLabel: "Synthetic", hosts: snapshot.hosts)
            let fixtures = ["ready": ready, "failed": failed, "mismatched": mismatched,
                            "stale": HistoryReply(profileID: "default", ok: true, historyStatus: "ready", snapshot: stale, error: nil)]
            try JSONEncoder().encode(fixtures).write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
        }
        try SnapshotStore.clear(at: stored)
        precondition(!SnapshotStore.reply(profileID: "default", at: stored).ok)
        sql("DROP TABLE history_visits;")
        do { _ = try HistoryReader.read(source: path, profileID: "default"); fatalError("Expected schema failure") }
        catch is AuditError {}
        print("Swift history, publication, source preference and storage tests passed: strict numeric counts, profile IDs, bounded summary reads/writes, file permissions, committed WAL, no double count, zero preserved, Cocoa epoch, no URLs exported, source unchanged, missing path and schema fail closed.")
    }
}
