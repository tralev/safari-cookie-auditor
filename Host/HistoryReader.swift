import Foundation
import SQLite3
import Darwin

/// Safari's SQLite schema is an implementation detail, not a public Apple history API.
/// Only this host target reads history; the sandboxed extension reads aggregates.
enum HistoryReader {
    static let maximumSourceBytes = 64 * 1024 * 1024
    static func validateFile(_ source: URL, maximum: Int = maximumSourceBytes) throws {
        guard source.isFileURL, source.pathExtension.lowercased() == "db" else { throw AuditError.message("Choose a .db history database.") }
        let fd = open(source.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw AuditError.message("The selected file is unavailable or is a symbolic link. Choose the actual database file.") }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
              info.st_size > 0, info.st_size <= maximum else { throw AuditError.message("Choose a regular database no larger than 64 MB.") }
    }

    static func read(source: URL, profileID: String) throws -> HistorySnapshot {
        let profile = try HistorySnapshot.normalizedProfileID(profileID)
        try validateFile(source)
        var sourceDB: OpaquePointer?
        var snapshotDB: OpaquePointer?
        // READONLY deliberately omits CREATE. A wrong path must not make an empty database.
        let opened = sqlite3_open_v2(try PrivateFiles.canonicalPath(source), &sourceDB, SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX | SQLITE_OPEN_NOFOLLOW, nil)
        defer { if let sourceDB { sqlite3_close(sourceDB) } }
        guard opened == SQLITE_OK, let sourceDB else {
            throw AuditError.message("macOS denied the selected history source. Select the database and required sidecars explicitly, or choose a consistent standalone SQLite backup. This app does not require Full Disk Access.")
        }
        sqlite3_busy_timeout(sourceDB, 1000)
        // Apple's system SQLite does not expose hard_heap_limit on every build.
        // Bound input/rows and interrupt at a measured SQLite memory budget;
        // this is not a per-allocation OS memory limit.
        sqlite3_soft_heap_limit64(96 * 1024 * 1024)
        sqlite3_exec(sourceDB, "PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;", nil, nil, nil)
        guard sqlite3_open(":memory:", &snapshotDB) == SQLITE_OK, let snapshotDB else {
            if let snapshotDB { sqlite3_close(snapshotDB) }
            throw AuditError.message("Cannot create the in-memory history snapshot.")
        }
        defer { sqlite3_close(snapshotDB) }
        sqlite3_limit(snapshotDB, SQLITE_LIMIT_LENGTH, 16_384)
        sqlite3_limit(snapshotDB, SQLITE_LIMIT_COLUMN, 100)
        sqlite3_limit(snapshotDB, SQLITE_LIMIT_ATTACHED, 0)
        guard sqlite3_exec(snapshotDB, "PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA max_page_count=16384;", nil, nil, nil) == SQLITE_OK else { throw AuditError.message("Cannot configure bounded history processing.") }
        var sizeStatement: OpaquePointer?
        guard sqlite3_prepare_v2(sourceDB,"PRAGMA page_size",-1,&sizeStatement,nil) == SQLITE_OK,
              sqlite3_step(sizeStatement) == SQLITE_ROW else { sqlite3_finalize(sizeStatement); throw AuditError.message("Cannot determine database page size.") }
        let pageSize = Int64(sqlite3_column_int(sizeStatement,0)); sqlite3_finalize(sizeStatement)


        // SQLite's backup API reads a consistent view, including committed WAL data.
        // Never copy the live db/-wal/-shm files one after another; never use immutable=1.
        guard let backup = sqlite3_backup_init(snapshotDB, "main", sourceDB, "main") else {
            throw AuditError.message("Cannot start a consistent history snapshot.")
        }
        let deadline = ProcessInfo.processInfo.systemUptime + 8
        var code = SQLITE_OK
        repeat {
            code = sqlite3_backup_step(backup, 256)
            if Int64(sqlite3_backup_pagecount(backup)) * pageSize > maximumSourceBytes { code = SQLITE_TOOBIG; break }
            if code == SQLITE_BUSY || code == SQLITE_LOCKED { Thread.sleep(forTimeInterval: 0.05) }
        } while [SQLITE_OK, SQLITE_BUSY, SQLITE_LOCKED].contains(code) && ProcessInfo.processInfo.systemUptime < deadline
        let finished = sqlite3_backup_finish(backup)
        guard code == SQLITE_DONE, finished == SQLITE_OK else {
            throw AuditError.message("History snapshot was busy or incomplete. Close Safari and retry.")
        }

        sqlite3_exec(snapshotDB, "PRAGMA query_only=ON;", nil, nil, nil)
        var schema: OpaquePointer?
        let schemaSQL = "SELECT COUNT(*) FROM sqlite_schema WHERE name IN ('history_items','history_visits') AND type='table' AND upper(sql) NOT LIKE '%VIRTUAL%'"
        guard sqlite3_prepare_v2(snapshotDB,schemaSQL,-1,&schema,nil) == SQLITE_OK,
              sqlite3_step(schema) == SQLITE_ROW, sqlite3_column_int(schema,0) == 2 else { sqlite3_finalize(schema); throw AuditError.message("History requires ordinary tables with the supported schema.") }
        sqlite3_finalize(schema)

        // Bound aggregation too: a large or incompatible database must not hang the host.
        let queryBudget = QueryBudget(seconds: 15)
        sqlite3_progress_handler(snapshotDB, 1_000, { context in
            guard let context else { return 1 }
            let budget = Unmanaged<QueryBudget>.fromOpaque(context).takeUnretainedValue()
            return ProcessInfo.processInfo.systemUptime >= budget.deadline || sqlite3_memory_used() > 128 * 1024 * 1024 ? 1 : 0
        }, Unmanaged.passUnretained(queryBudget).toOpaque())
        defer { sqlite3_progress_handler(snapshotDB, 0, nil, nil); withExtendedLifetime(queryBudget) {} }

        for table in ["history_items", "history_visits"] {
            var count: OpaquePointer?
            guard sqlite3_prepare_v2(snapshotDB,"SELECT COUNT(*) FROM "+table,-1,&count,nil) == SQLITE_OK,
                  sqlite3_step(count) == SQLITE_ROW, sqlite3_column_int64(count,0) <= 100_000 else { sqlite3_finalize(count); throw AuditError.message("History exceeds the 100,000 rows per table processing limit.") }
            sqlite3_finalize(count)
        }

        // Group visit timestamps BEFORE joining, avoiding multiplication of visit_count.
        let sql = """
        SELECT i.url, i.visit_count, v.first_visit, v.last_visit
        FROM history_items AS i
        LEFT JOIN (
            SELECT history_item, MIN(visit_time) AS first_visit, MAX(visit_time) AS last_visit
            FROM history_visits GROUP BY history_item
        ) AS v ON v.history_item = i.id
        """
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(snapshotDB, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
            if let statement { sqlite3_finalize(statement) }
            throw AuditError.message("History schema is not supported. No summary was published; do not treat this as zero visits.")
        }
        defer { sqlite3_finalize(statement) }
        var hosts: [String: HostStatistics] = [:]
        var step = sqlite3_step(statement)
        var rows = 0
        while step == SQLITE_ROW {
            rows += 1
            guard rows <= 100_000, hosts.count <= 20_000, sqlite3_column_bytes(statement,0) <= 8192 else { throw AuditError.message("History exceeds the supported processing limits.") }
            if let raw = sqlite3_column_text(statement, 0),
               let url = URL(string: String(cString: raw)),
               ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
               let host = url.host()?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")),
               !host.isEmpty, host.utf8.count <= 253 {
                guard sqlite3_column_type(statement, 1) == SQLITE_INTEGER else {
                    throw AuditError.message("History contains missing or non-integer visit counts. No summary was published.")
                }
                let count = sqlite3_column_int64(statement, 1)
                guard count >= 0 else { throw AuditError.message("History contains invalid visit counts.") }
                var stats = hosts[host, default: HostStatistics()]
                let (total, overflow) = stats.visits.addingReportingOverflow(count)
                guard !overflow, total <= 9_007_199_254_740_991 else {
                    throw AuditError.message("History count is outside the supported range.")
                }
                stats.visits = total
                stats.uniquePages += 1
                if let first = timestamp(statement, 2) { stats.firstVisit = min(stats.firstVisit ?? first, first) }
                if let last = timestamp(statement, 3) { stats.lastVisit = max(stats.lastVisit ?? last, last) }
                hosts[host] = stats
            }
            step = sqlite3_step(statement)
        }
        guard step == SQLITE_DONE, !hosts.isEmpty, hosts.count <= 20_000 else {
            throw AuditError.message("History is empty or could not be fully read. No cleanup ranking is available.")
        }
        return HistorySnapshot(schemaVersion: 1, id: UUID().uuidString,
                               generatedAt: Date().timeIntervalSince1970 * 1000,
                               profileID: profile,
                               sourceLabel: "Selected history database", hosts: hosts)
    }

    private final class QueryBudget {
        let deadline: TimeInterval
        init(seconds: TimeInterval) { deadline = ProcessInfo.processInfo.systemUptime + seconds }
    }

    private static func timestamp(_ statement: OpaquePointer, _ column: Int32) -> Double? {
        guard sqlite3_column_type(statement, column) != SQLITE_NULL else { return nil }
        let cocoa = sqlite3_column_double(statement, column)
        guard cocoa.isFinite else { return nil }
        return (cocoa + 978_307_200) * 1000
    }
}
