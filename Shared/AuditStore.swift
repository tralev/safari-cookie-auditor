import Foundation
import SQLite3
import CryptoKit
import Security
import Darwin

enum AuditFailure: Error, LocalizedError, Equatable {
    case storage, key, invalid, unavailable, interrupted
    var errorDescription: String? {
        switch self {
        case .key: return "The private activity key is unavailable. Unlock the login keychain and reopen the app. No new sensitive operation was started."
        case .invalid: return "The activity request or stored record is invalid. Sensitive operations are blocked."
        case .interrupted: return "An earlier cookie removal has an unknown outcome. Open Activity, scan, and acknowledge the uncertainty before another deletion."
        default: return "Activity could not be recorded. Further sensitive operations are blocked. An operation already started may have completed; inspect Activity after restoring storage access."
        }
    }
}

enum AuditOperation: String, Codable, CaseIterable {
    case startup, shutdown, historyRead, snapshotRead, snapshotWrite, snapshotDelete
    case sourceRead, sourceWrite, sourceForget, sourceGrant, sourceRelease
    case cookieRead, cookieRemove, permissionRead, settingsRead, settingsWrite
    case nativeMessage, suffixRead, uiIntent, cookieChange, permissionChange, subscription
    case activityRead, activityExport, activityClear, activityRetention, recovery, tabOpen
    static let browserAllowed: Set<AuditOperation> = [.cookieRead,.cookieRemove,.permissionRead,.settingsRead,.settingsWrite,.nativeMessage,.suffixRead,.uiIntent,.cookieChange,.permissionChange,.subscription,.tabOpen]
}

struct AuditContext: Codable, Equatable {
    var domain: String? = nil
    var resource: String? = nil
    var runID: String? = nil
    var snapshotID: String? = nil
    var policyRevision: String? = nil
    var intent: String? = nil
    var code: String? = nil
    var count: Int? = nil
    var durationMs: Int? = nil
    func validate() throws {
        if let domain, domain.count > 253 || domain.range(of: "^[a-z0-9.-]+$", options: .regularExpression) == nil { throw AuditFailure.invalid }
        for token in [resource,runID,snapshotID,policyRevision] {
            if let token, token.count > 128 || token.range(of: "^[a-zA-Z0-9_-]+$", options: .regularExpression) == nil { throw AuditFailure.invalid }
        }
        for token in [intent,code] {
            if let token, token.count > 64 || token.range(of: "^[a-zA-Z0-9_-]+$", options: .regularExpression) == nil { throw AuditFailure.invalid }
        }
        for value in [count,durationMs] { if let value, !(0...9_007_199_254_740_991).contains(value) { throw AuditFailure.invalid } }
    }
}

struct AuditEvent: Codable {
    let schemaVersion: Int
    let eventID: String
    let operationID: String
    let sessionID: String
    let actor: String
    let operation: AuditOperation
    let stage: String
    let time: Double
    let profileToken: String
    let build: String
    let context: AuditContext
    var sequence: Int64? = nil
}

/// Durable logical-operation journal. AES-GCM protects record contents; this is
/// not an independent observer or a tamper-proof ledger. SQLite serializes writers
/// across host/extension processes. No cookie object or arbitrary error is accepted.
final class AuditStore: @unchecked Sendable {
    private var db: OpaquePointer?
    private let lock = NSRecursiveLock()
    private let key: SymmetricKey
    private let now: () -> Double
    let actor: String
    let sessionID: String
    let profileToken: String
    private let build: String
    private let runID: String?
    private var failed = false
    var blocked: Bool {lock.lock();defer {lock.unlock()};return failed}
    private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    static func sharedDirectory() throws -> URL {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "AuditAppGroup") as? String,
              !group.contains("$("), let root = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else { throw AuditFailure.storage }
        let directory = root.appendingPathComponent("PrivateActivity", isDirectory: true)
        try PrivateFiles.directory(directory)
        return directory
    }
    static func production(actor: String, sessionID: String = UUID().uuidString, profile: String = "default", runID: String? = nil) throws -> AuditStore {
        try AuditStore(url: sharedDirectory().appendingPathComponent("activity.db"), key: localKey(), actor: actor, sessionID: sessionID, profile: profile, runID: runID)
    }
    private static func localKey() throws -> SymmetricKey {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "AuditKeychainGroup") as? String, !group.contains("$(") else { throw AuditFailure.key }
        let query: [String: Any] = [kSecClass as String:kSecClassGenericPassword,
            kSecAttrService as String:"SafariCookieAuditor.PrivateActivity.v1", kSecAttrAccount as String:"encryption-key",
            kSecAttrAccessGroup as String:group, kSecUseDataProtectionKeychain as String:true]
        func readKey() throws -> SymmetricKey? {
            var value: CFTypeRef?
            var read = query; read[kSecReturnData as String] = true
            let result = SecItemCopyMatching(read as CFDictionary, &value)
            if result == errSecItemNotFound { return nil }
            guard result == errSecSuccess, let bytes = value as? Data, bytes.count == 32 else { throw AuditFailure.key }
            return SymmetricKey(data: bytes)
        }
        if let existing = try readKey() { return existing }
        var bytes = Data(count: 32)
        guard bytes.withUnsafeMutableBytes({ SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }) == errSecSuccess else { throw AuditFailure.key }
        var add = query; add[kSecValueData as String] = bytes
        add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let result = SecItemAdd(add as CFDictionary, nil)
        guard result == errSecSuccess || result == errSecDuplicateItem, let existing = try readKey() else { throw AuditFailure.key }
        return existing
    }
    init(url: URL, key: SymmetricKey, actor: String, sessionID: String = UUID().uuidString, profile: String = "default", runID: String? = nil, now: @escaping () -> Double = { Date().timeIntervalSince1970 }) throws {
        guard ["host","extension"].contains(actor), UUID(uuidString: sessionID) != nil else { throw AuditFailure.invalid }
        self.runID = runID; self.key = key; self.actor = actor; self.sessionID = sessionID; self.now = now
        self.profileToken = Self.token(profile, key: key)
        self.build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "tests"
        let fd = open(url.path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw AuditFailure.storage }
        var info = stat()
        let safe = fstat(fd, &info) == 0 && info.st_mode & S_IFMT == S_IFREG && info.st_uid == getuid() && info.st_nlink == 1
        let privateMode = fchmod(fd, 0o600) == 0
        close(fd)
        guard safe, privateMode else { throw AuditFailure.storage }
        guard sqlite3_open_v2(try PrivateFiles.canonicalPath(url), &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX | SQLITE_OPEN_NOFOLLOW, nil) == SQLITE_OK else { throw AuditFailure.storage }
        do {
            sqlite3_busy_timeout(db, 5000)
            try sql("PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA secure_delete=ON; PRAGMA max_page_count=32768;")
            try sql("CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE NOT NULL, op_id TEXT NOT NULL, time REAL NOT NULL, payload BLOB NOT NULL); CREATE INDEX IF NOT EXISTS events_op ON events(op_id); CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, session TEXT NOT NULL, actor TEXT NOT NULL, name TEXT NOT NULL, profile TEXT NOT NULL, started REAL NOT NULL, finished INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS policy(id INTEGER PRIMARY KEY CHECK(id=1), retention INTEGER NOT NULL); INSERT OR IGNORE INTO policy VALUES(1,30);")
            let tail = try statement("SELECT payload FROM events ORDER BY seq DESC LIMIT 1")
            defer { sqlite3_finalize(tail) }
            let code = sqlite3_step(tail)
            if code == SQLITE_ROW {
                let size = sqlite3_column_bytes(tail,0)
                guard size > 0, size <= 8192, let bytes = sqlite3_column_blob(tail,0) else { throw AuditFailure.invalid }
                let record = try JSONDecoder().decode(AuditEvent.self,from:unseal(Data(bytes:bytes,count:Int(size))))
                guard record.schemaVersion == 1 else { throw AuditFailure.invalid }
                try record.context.validate()
            } else if code != SQLITE_DONE { throw AuditFailure.storage }
        } catch { sqlite3_close(db); db = nil; throw error }
    }
    deinit { if let db { sqlite3_close(db) } }
    private static func token(_ text: String, key: SymmetricKey) -> String {
        HMAC<SHA256>.authenticationCode(for: Data(text.utf8), using: key).map { String(format: "%02x", $0) }.joined()
    }
    func token(_ text: String) -> String { Self.token(text, key: key) }
    func seal(_ data: Data) throws -> Data { guard let data = try AES.GCM.seal(data, using: key).combined else { throw AuditFailure.storage }; return data }
    func unseal(_ data: Data) throws -> Data { try AES.GCM.open(AES.GCM.SealedBox(combined: data), using: key) }
    private func statement(_ query: String, _ values: [String] = []) throws -> OpaquePointer {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, query, -1, &stmt, nil) == SQLITE_OK, let stmt else { throw AuditFailure.storage }
        for (index,value) in values.enumerated() {
            guard sqlite3_bind_text(stmt, Int32(index + 1), value, -1, transient) == SQLITE_OK else { sqlite3_finalize(stmt); throw AuditFailure.storage }
        }
        return stmt
    }
    private func sql(_ query: String) throws { guard sqlite3_exec(db, query, nil, nil, nil) == SQLITE_OK else { throw AuditFailure.storage } }
    private func update(_ query: String, _ values: [String]) throws {
        let stmt = try statement(query, values); defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_DONE else { throw AuditFailure.storage }
    }
    private func transaction<T>(_ body: () throws -> T) throws -> T {
        lock.lock(); defer { lock.unlock() }
        guard !blocked else { throw AuditFailure.unavailable }
        do {
            try sql("BEGIN IMMEDIATE")
            do { let result = try body(); try sql("COMMIT"); return result }
            catch { try? sql("ROLLBACK"); throw error }
        } catch { if !(error is AuditFailure) || (error as? AuditFailure) != .interrupted { failed = true }; throw error }
    }
    private func append(_ event: AuditEvent) throws {
        try event.context.validate()
        let encrypted = try seal(JSONEncoder().encode(event))
        guard encrypted.count <= 8192 else { throw AuditFailure.invalid }
        let stmt = try statement("INSERT INTO events(event_id,op_id,time,payload) VALUES(?,?,?,?)", [event.eventID,event.operationID,String(event.time)])
        defer { sqlite3_finalize(stmt) }
        _ = encrypted.withUnsafeBytes { sqlite3_bind_blob(stmt, 4, $0.baseAddress, Int32(encrypted.count), transient) }
        guard sqlite3_step(stmt) == SQLITE_DONE else { throw AuditFailure.storage }
    }
    private func event(_ id: String, _ operation: AuditOperation, _ stage: String, _ context: AuditContext) -> AuditEvent {
        var detail = context; if detail.runID == nil { detail.runID = runID }
        return AuditEvent(schemaVersion: 1, eventID: UUID().uuidString, operationID: id, sessionID: sessionID, actor: actor, operation: operation, stage: stage, time: now(), profileToken: profileToken, build: build, context: detail)
    }
    func begin(_ operation: AuditOperation, context: AuditContext = .init()) throws -> String {
        try context.validate()
        return try transaction {
            let capacity = try statement("SELECT COUNT(*) FROM events")
            guard sqlite3_step(capacity) == SQLITE_ROW else { sqlite3_finalize(capacity); throw AuditFailure.storage }
            let count = sqlite3_column_int64(capacity,0); sqlite3_finalize(capacity)
            // Reserve room for recovery/retention instead of filling the journal
            // so completely that a logged cleanup becomes impossible.
            if count > 20_000 && ![.activityRead,.activityExport,.activityClear,.activityRetention,.recovery,.startup].contains(operation) { throw AuditFailure.unavailable }
            if operation == .cookieRemove { if !(try pendingMutations()).isEmpty { throw AuditFailure.interrupted } }
            let id = UUID().uuidString
            try update("INSERT INTO operations(id,session,actor,name,profile,started) VALUES(?,?,?,?,?,?)", [id,sessionID,actor,operation.rawValue,profileToken,String(now())])
            try append(event(id,operation,"started",context)); return id
        }
    }
    func finish(_ id: String, operation: AuditOperation, stage: String = "succeeded", context: AuditContext = .init()) throws {
        guard UUID(uuidString: id) != nil, ["succeeded","failed","skipped","unknown"].contains(stage) else { throw AuditFailure.invalid }
        try context.validate()
        try transaction {
            let stmt = try statement("SELECT finished FROM operations WHERE id=? AND session=? AND actor=? AND name=? AND profile=?", [id,sessionID,actor,operation.rawValue,profileToken])
            defer { sqlite3_finalize(stmt) }
            guard sqlite3_step(stmt) == SQLITE_ROW, sqlite3_column_int(stmt,0) == 0 else { throw AuditFailure.invalid }
            try append(event(id,operation,stage,context))
            try update("UPDATE operations SET finished=1 WHERE id=?", [id])
        }
    }
    func perform<T>(_ operation: AuditOperation, context: AuditContext = .init(), _ body: () throws -> T) throws -> T {
        let id = try begin(operation, context: context)
        let value: T
        let started = ProcessInfo.processInfo.systemUptime
        do { value = try body() }
        catch { try finish(id, operation: operation, stage: "failed", context: .init(code: "operation-failed")); throw error }
        try finish(id, operation: operation, context:.init(durationMs:Int((ProcessInfo.processInfo.systemUptime-started)*1000))); return value
    }
    func note(_ operation: AuditOperation, context: AuditContext = .init()) throws { try perform(operation, context: context) {} }
    func pendingMutations() throws -> [String] {
        lock.lock(); defer { lock.unlock() }
        let stmt = try statement("SELECT id FROM operations WHERE finished=0 AND name='cookieRemove' AND profile=? ORDER BY started LIMIT 1000", [profileToken])
        defer { sqlite3_finalize(stmt) }
        var result: [String] = []; var code = sqlite3_step(stmt)
        while code == SQLITE_ROW { result.append(String(cString: sqlite3_column_text(stmt,0))); code = sqlite3_step(stmt) }
        guard code == SQLITE_DONE else { throw AuditFailure.storage }; return result
    }
    /// Explicit user acknowledgment after a new scan. Records uncertainty, never
    /// claims deletion success and never replays the original operation.
    func acknowledge(_ ids: [String]) throws {
        guard ids.count <= 1000, ids.allSatisfy({UUID(uuidString:$0) != nil}) else { throw AuditFailure.invalid }
        try perform(.recovery, context: .init(code:"user-acknowledged-uncertainty",count:ids.count)) {
            try transaction {
                for id in ids {
                    let stmt = try statement("SELECT id FROM operations WHERE id=? AND finished=0 AND name='cookieRemove' AND profile=?", [id,profileToken])
                    let found = sqlite3_step(stmt) == SQLITE_ROW; sqlite3_finalize(stmt)
                    if found {
                        try append(event(id,.cookieRemove,"unknown",.init(code:"acknowledged-not-retried")))
                        try update("UPDATE operations SET finished=1 WHERE id=?", [id])
                    }
                }
            }
        }
    }
    func activity(before: Int64? = nil) throws -> [AuditEvent] {
        try perform(.activityRead) {
            lock.lock(); defer { lock.unlock() }
            let cutoff = String(before ?? Int64.max)
            let stmt = try actor == "host" ? statement("SELECT seq,payload FROM events WHERE seq < ? ORDER BY seq DESC LIMIT 500", [cutoff]) : statement("SELECT seq,payload FROM events WHERE seq < ? AND op_id IN (SELECT id FROM operations WHERE profile=?) ORDER BY seq DESC LIMIT 500", [cutoff,profileToken])
            defer { sqlite3_finalize(stmt) }
            var result: [AuditEvent] = []; var code = sqlite3_step(stmt)
            while code == SQLITE_ROW {
                let bytes = sqlite3_column_bytes(stmt,1)
                guard bytes > 0, bytes <= 8192, let ptr = sqlite3_column_blob(stmt,1) else { throw AuditFailure.invalid }
                var record = try JSONDecoder().decode(AuditEvent.self, from: unseal(Data(bytes:ptr,count:Int(bytes))))
                try record.context.validate(); record.sequence = sqlite3_column_int64(stmt,0); result.append(record); code = sqlite3_step(stmt)
            }
            guard code == SQLITE_DONE else { throw AuditFailure.storage }; return result
        }
    }
    func retentionDays() throws -> Int {
        lock.lock(); defer { lock.unlock() }
        let stmt = try statement("SELECT retention FROM policy WHERE id=1"); defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW else { throw AuditFailure.storage }; return Int(sqlite3_column_int(stmt,0))
    }
    func retain(days: Int) throws {
        guard (1...365).contains(days) else { throw AuditFailure.invalid }
        try perform(.activityRetention, context:.init(count:days)) { try transaction { try update("UPDATE policy SET retention=? WHERE id=1", [String(days)]) } }
        try prune()
    }
    func prune(clear: Bool = false) throws {
        let cutoff = clear ? now() : now() - Double(try retentionDays()) * 86400
        try perform(.activityClear, context:.init(code:clear ? "user-cleared-completed" : "retention")) {
            try transaction {
                let filter = actor == "host" ? "" : " AND profile=?"
                let parameters = actor == "host" ? [String(cutoff)] : [String(cutoff),profileToken]
                try update("DELETE FROM events WHERE op_id IN (SELECT id FROM operations WHERE finished=1 AND started < ?" + filter + ")", parameters)
                try update("DELETE FROM operations WHERE finished=1 AND started < ?" + filter, parameters)
            }
        }
    }
}
