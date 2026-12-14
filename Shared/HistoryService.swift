import Foundation

enum HistoryService {
    static func removeLegacy(audit: AuditStore) throws {
        let old = try SnapshotStore.location().deletingLastPathComponent().appendingPathComponent("history-snapshot-v1.json")
        try audit.perform(.snapshotDelete, context:.init(code:"legacy-plaintext-retired")) { try SnapshotStore.clear(at:old) }
    }

    static func reply(audit: AuditStore, profileID: String) throws -> HistoryReply {
        let location = try SnapshotStore.location()
        let operation = try audit.begin(.snapshotRead)
        let reply = SnapshotStore.reply(profileID:profileID,at:location,cipher:audit)
        try audit.finish(operation,operation:.snapshotRead,stage:reply.ok ? "succeeded":"failed",context:.init(snapshotID:reply.snapshot?.id,code:reply.historyStatus,count:reply.snapshot?.hosts.count))
        if let snapshot = reply.snapshot, Date().timeIntervalSince1970 * 1000 - snapshot.generatedAt > 86_400_000 {
            try audit.perform(.snapshotDelete, context:.init(code:"expired-summary")) { try SnapshotStore.clear(at:location) }
            return HistoryReply(profileID:profileID,ok:false,historyStatus:"stale",snapshot:nil,error:"History expired and was removed. Publish a fresh summary.")
        }
        return reply
    }
}
