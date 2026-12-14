import Foundation
import SQLite3

/// Safari's SQLite schema is an implementation detail, not a public Apple history API.
/// Only this host target reads history; the sandboxed extension reads aggregates.
enum HistoryReader {
    static var standardLocations: [URL] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return ["Library/Safari/History.db",
                "Library/Containers/com.apple.Safari/Data/Library/Safari/History.db"]
            .map { home.appendingPathComponent($0) }
    }

    static func read(source: URL, profileID: String) throws -> HistorySnapshot {
        let profile = try HistorySnapshot.normalizedProfileID(profileID)
        var sourceDB: OpaquePointer?
        var snapshotDB: OpaquePointer?
        // READONLY deliberately omits CREATE. A wrong path must not make an empty database.
        let opened = sqlite3_open_v2(source.path, &sourceDB, SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX, nil)
        defer { if let sourceDB { sqlite3_close(sourceDB) } }
        guard opened == SQLITE_OK, let sourceDB else {
            throw AuditError.message("Cannot read the selected History.db. Check its location and grant Full Disk Access to this app, then relaunch it.")
        }
        sqlite3_busy_timeout(sourceDB, 1000)
        guard sqlite3_open(":memory:", &snapshotDB) == SQLITE_OK, let snapshotDB else {
            if let snapshotDB { sqlite3_close(snapshotDB) }
            throw AuditError.message("Cannot create the in-memory history snapshot.")
        }
        defer { sqlite3_close(snapshotDB) }

        // SQLite's backup API reads a consistent view, including committed WAL data.
        // Never copy the live db/-wal/-shm files one after another; never use immutable=1.
        guard let backup = sqlite3_backup_init(snapshotDB, "main", sourceDB, "main") else {
            throw AuditError.message("Cannot start a consistent history snapshot.")
        }
        let deadline = ProcessInfo.processInfo.systemUptime + 8
        var code = SQLITE_OK
        repeat {
            code = sqlite3_backup_step(backup, 256)
            if code == SQLITE_BUSY || code == SQLITE_LOCKED { Thread.sleep(forTimeInterval: 0.05) }
        } while [SQLITE_OK, SQLITE_BUSY, SQLITE_LOCKED].contains(code) && ProcessInfo.processInfo.systemUptime < deadline
        let finished = sqlite3_backup_finish(backup)
        guard code == SQLITE_DONE, finished == SQLITE_OK else {
            throw AuditError.message("History snapshot was busy or incomplete. Close Safari and retry.")
        }

        // Bound aggregation too: a large or incompatible database must not hang the host.
        let queryBudget = QueryBudget(seconds: 15)
        sqlite3_progress_handler(snapshotDB, 10_000, { context in
            guard let context else { return 1 }
            let budget = Unmanaged<QueryBudget>.fromOpaque(context).takeUnretainedValue()
            return ProcessInfo.processInfo.systemUptime >= budget.deadline ? 1 : 0
        }, Unmanaged.passUnretained(queryBudget).toOpaque())
        defer { sqlite3_progress_handler(snapshotDB, 0, nil, nil); withExtendedLifetime(queryBudget) {} }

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
        while step == SQLITE_ROW {
            if let raw = sqlite3_column_text(statement, 0),
               let url = URL(string: String(cString: raw)),
               ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
               let host = url.host()?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")),
               !host.isEmpty {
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
        guard step == SQLITE_DONE, !hosts.isEmpty else {
            throw AuditError.message("History is empty or could not be fully read. No cleanup ranking is available.")
        }
        return HistorySnapshot(schemaVersion: 1, id: UUID().uuidString,
                               generatedAt: Date().timeIntervalSince1970 * 1000,
                               profileID: profile,
                               sourceLabel: source.lastPathComponent, hosts: hosts)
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
