import Foundation
import SQLite3
import CryptoKit
import Darwin

@main
struct SecurityTests {
    static func main() throws {
        let files=FileManager.default
        let root=files.temporaryDirectory.appendingPathComponent("auditor-security-\(UUID().uuidString)")
        try files.createDirectory(at:root,withIntermediateDirectories:true)
        defer {try? files.removeItem(at:root)}
        let key=SymmetricKey(size:.bits256), path=root.appendingPathComponent("activity.db")
        let session=UUID().uuidString
        func journal() throws -> AuditStore {try AuditStore(url:path,key:key,actor:"extension",sessionID:session)}
        func sql(_ text:String, at url:URL=path) {
            var db:OpaquePointer?;precondition(sqlite3_open(url.path,&db)==SQLITE_OK);defer {sqlite3_close(db)}
            precondition(sqlite3_exec(db,text,nil,nil,nil)==SQLITE_OK)
        }
        func check(_ value: @autoclosure () throws -> Bool) throws { let result = try value(); precondition(result) }
        func rejects(_ body:() throws -> Void) {do {try body();fatalError("Expected rejection")}catch{}}
        let first=try journal()
        let id=try first.begin(.cookieRemove,context:.init(domain:"private-canary.test",resource:UUID().uuidString))
        try check(try first.pendingMutations()==[id])
        let restarted=try journal()
        rejects {_=try restarted.begin(.cookieRemove)}
        try restarted.acknowledge([id]);try check(try restarted.pendingMutations().isEmpty)
        let recovered=try restarted.activity();try check(recovered.contains {$0.operationID==id && $0.stage=="unknown"})
        let bytes=try Data(contentsOf:path)
        precondition(bytes.range(of:Data("private-canary.test".utf8))==nil)
        try check((try files.attributesOfItem(atPath:path.path)[.posixPermissions] as? NSNumber)?.intValue==0o600)
        print("PASS: encrypted records, private permissions and durable interrupted-removal recovery.")

        let trigger="CREATE TRIGGER fail_journal BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'fixture failure'); END;"
        sql(trigger)
        let before=try journal();var effect=false
        rejects {try before.perform(.cookieRemove){effect=true}}
        precondition(!effect && before.blocked)
        sql("DROP TRIGGER fail_journal")
        let after=try journal()
        rejects {try after.perform(.cookieRemove){effect=true;sql(trigger)}}
        precondition(effect && after.blocked)
        sql("DROP TRIGGER fail_journal")
        let recovery=try journal();try check(try recovery.pendingMutations().count==1)
        try recovery.acknowledge(recovery.pendingMutations())
        print("PASS: failed pre-effect commit prevents work; failed post-effect commit preserves uncertainty.")

        let rpc=try journal()
        rejects {_=try AuditBridge.respond(["type":"audit.begin","operation":"historyRead"],profile:"default",audit:rpc)}
        rejects {_=try AuditBridge.respond(["type":"audit.begin","operation":"cookieRead","path":"/secret"],profile:"default",audit:rpc)}
        rejects {_=try AuditBridge.context(["value":"CANARY"])}
        rejects {_=try AuditBridge.context(["domain":"https://private.test/?token=CANARY"])}
        rejects {_=try AuditBridge.context(["count":-1])}
        let owner=try journal();let ownerID=try owner.begin(.cookieRead)
        let stranger=try AuditStore(url:path,key:key,actor:"extension",profile:"other-profile")
        rejects {try stranger.finish(ownerID,operation:.cookieRead)}
        try owner.finish(ownerID,operation:.cookieRead)
        let exported=try AuditBridge.respond(["type":"audit.export"],profile:"default",audit:owner)
        try check(!String(decoding:try JSONSerialization.data(withJSONObject:exported),as:UTF8.self).contains("private-canary"))
        print("PASS: narrow native schemas, actor/session/profile ownership and redacted export.")

        let keep=try journal();let unfinished=try keep.begin(.cookieRemove)
        try keep.prune(clear:true);try check(try keep.pendingMutations()==[unfinished])
        try keep.acknowledge([unfinished]);try keep.retain(days:7);try check(try keep.retentionDays()==7)
        rejects {try keep.retain(days:0)}
        print("PASS: retention and clear preserve unfinished operations.")

        let source=root.appendingPathComponent("History.db")
        sql("CREATE TABLE history_items(id INTEGER PRIMARY KEY,url TEXT,visit_count INTEGER); CREATE TABLE history_visits(history_item INTEGER,visit_time REAL); INSERT INTO history_items VALUES(1,'https://fixture.test/?CANARY',5);",at:source)
        try HistorySourceAccess.validateSelection([source])
        let original=try Data(contentsOf:source)
        let snapshot=try HistoryReader.read(source:source,profileID:"default")
        precondition(snapshot.hosts["fixture.test"]?.visits==5)
        try check(try Data(contentsOf:source)==original)
        let text=root.appendingPathComponent("history.txt");try original.write(to:text)
        rejects {_=try HistoryReader.read(source:text,profileID:"default")}
        let link=root.appendingPathComponent("link.db");try files.createSymbolicLink(at:link,withDestinationURL:source)
        rejects {_=try HistoryReader.read(source:link,profileID:"default")}
        rejects {try HistorySourceAccess.validateSelection([root])}
        rejects {try HistorySourceAccess.validateSelection([source,text])}
        let huge=root.appendingPathComponent("oversize.db");files.createFile(atPath:huge.path,contents:nil)
        let handle=try FileHandle(forWritingTo:huge);try handle.truncate(atOffset:UInt64(HistoryReader.maximumSourceBytes+1));try handle.close()
        rejects {_=try HistoryReader.read(source:huge,profileID:"default")}
        let encrypted=root.appendingPathComponent("summary.sealed")
        let cipher=try journal()
        let attempt=try SnapshotStore.beginPublication(profileID:"default",at:encrypted,cipher:cipher)
        try SnapshotStore.publish(snapshot,attempt:attempt,at:encrypted,cipher:cipher)
        precondition(SnapshotStore.reply(profileID:"default",at:encrypted,cipher:cipher).ok)
        try check(try Data(contentsOf:encrypted).range(of:Data("fixture.test".utf8))==nil)
        print("PASS: encrypted history summary and publication status round-trip.")
        let missingSummary=root.appendingPathComponent("missing.sealed")
        let missingReply=SnapshotStore.reply(profileID:"default",at:missingSummary,cipher:cipher)
        precondition(!missingReply.ok && missingReply.historyStatus=="unavailable" && missingReply.snapshot==nil)
        precondition(missingReply.error=="History summary is missing, unreadable, or invalid. Open the Mac app to publish a summary.")
        try PrivateFiles.write(Data("invalid-encrypted-summary".utf8),to:missingSummary)
        let corruptReply=SnapshotStore.reply(profileID:"default",at:missingSummary,cipher:cipher)
        precondition(corruptReply.error==missingReply.error && !cipher.blocked)
        try cipher.note(.uiIntent,context:.init(intent:"after-unavailable-history"))
        print("PASS: missing/corrupt history does not misreport or block the activity journal.")
        print("PASS: non-db, symlink, folder, unrelated sidecar and oversized sources rejected; valid source unchanged.")

        let privateFile=root.appendingPathComponent("private.bin")
        try PrivateFiles.write(Data("first".utf8),to:privateFile)
        let alias=root.appendingPathComponent("alias.bin");try files.createSymbolicLink(at:alias,withDestinationURL:privateFile)
        rejects {_=try PrivateFiles.read(alias,maximum:100)}
        try PrivateFiles.write(Data("replacement".utf8),to:alias)
        try check(try PrivateFiles.read(privateFile,maximum:100)==Data("first".utf8))
        print("PASS: private reads reject links and atomic replacement does not follow a link target.")
        let wrongKey=SymmetricKey(size:.bits256)
        rejects {_=try AuditStore(url:path,key:wrongKey,actor:"extension")}
        sql("UPDATE events SET payload=X'00' WHERE seq=(SELECT MAX(seq) FROM events)")
        rejects {_=try journal()}
        print("PASS: wrong key and corrupt journal tail fail closed at bootstrap.")
    }
}
