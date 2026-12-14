import Foundation

struct HostStatistics: Codable {
    var visits: Int64 = 0
    var uniquePages: Int = 0
    var firstVisit: Double?
    var lastVisit: Double?
}

struct HistorySnapshot: Codable {
    let schemaVersion: Int
    let id: String
    let generatedAt: Double
    let profileID: String
    let sourceLabel: String
    let hosts: [String: HostStatistics]

    static func normalizedProfileID(_ value: String) throws -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == "default" { return trimmed }
        if let uuid = UUID(uuidString: trimmed) { return uuid.uuidString }
        throw AuditError.message("Copy the profile key from the Safari extension: default or its profile UUID.")
    }

    func validate() throws {
        guard schemaVersion == 1, !id.isEmpty, generatedAt.isFinite, generatedAt > 0,
              try Self.normalizedProfileID(profileID) == profileID, !hosts.isEmpty else {
            throw AuditError.message("History summary is invalid or unsupported.")
        }
        for (host, stats) in hosts {
            guard !host.isEmpty, stats.visits >= 0, stats.visits <= 9_007_199_254_740_991,
                  stats.uniquePages >= 0, stats.uniquePages <= 9_007_199_254_740_991,
                  [stats.firstVisit, stats.lastVisit].allSatisfy({ $0?.isFinite ?? true }) else {
                throw AuditError.message("History summary contains invalid statistics.")
            }
        }
    }
}

enum AuditError: LocalizedError {
    case message(String)
    var errorDescription: String? {
        if case .message(let message) = self { return message }
        return nil
    }
}

enum SnapshotStore {
    static let maximumBytes = 10_000_000

    static func location() throws -> URL {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "AuditAppGroup") as? String,
              !group.isEmpty, !group.contains("$("),
              let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
            throw AuditError.message("App Group unavailable. Configure the same signed App Group in both targets.")
        }
        return container.appendingPathComponent("history-snapshot-v1.json")
    }

    static func save(_ snapshot: HistorySnapshot) throws { try save(snapshot, to: location()) }
    static func load() throws -> HistorySnapshot { try load(from: location()) }

    // URL overloads make storage validation testable without a signed App Group.
    static func save(_ snapshot: HistorySnapshot, to url: URL) throws {
        try snapshot.validate()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(snapshot)
        guard data.count <= maximumBytes else { throw AuditError.message("History summary exceeds the size limit.") }
        try data.write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    static func load(from url: URL) throws -> HistorySnapshot {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        // Bound the actual read, including when a file changes after being opened.
        var data = Data()
        while data.count <= maximumBytes {
            let chunk = try handle.read(upToCount: min(65_536, maximumBytes + 1 - data.count)) ?? Data()
            if chunk.isEmpty { break }
            data.append(chunk)
        }
        guard data.count <= maximumBytes else { throw AuditError.message("History summary exceeds the size limit.") }
        let result = try JSONDecoder().decode(HistorySnapshot.self, from: data)
        try result.validate()
        return result
    }

    static func clear() throws {
        try clear(at: location())
    }
}

/// Publication status is separate from the last successful evidence.
struct PublicationRecord: Codable, Equatable {
    enum State: String, Codable { case publishing, ready, failed }
    let schemaVersion: Int
    let attemptID: String
    let profileID: String
    var state: State
    var snapshotID: String?
    var message: String?
}

/// Versioned native envelope. Profile identity remains available when data is not ready.
struct HistoryReply: Encodable {
    let protocolVersion: Int = 1
    let profileID: String
    let ok: Bool
    let historyStatus: String
    let snapshot: HistorySnapshot?
    let error: String?
}

extension SnapshotStore {
    private static func statusURL(for url: URL) -> URL { url.deletingPathExtension().appendingPathExtension("status.json") }

    static func publicationStatus(at url: URL) throws -> PublicationRecord? {
        let status = statusURL(for: url)
        guard FileManager.default.fileExists(atPath: status.path) else { return nil }
        let handle = try FileHandle(forReadingFrom: status)
        defer { try? handle.close() }
        let data = try handle.read(upToCount: 65_537) ?? Data()
        guard data.count <= 65_536 else { throw AuditError.message("Publication status exceeds the size limit.") }
        let result = try JSONDecoder().decode(PublicationRecord.self, from: data)
        guard result.schemaVersion == 1, !result.attemptID.isEmpty,
              try HistorySnapshot.normalizedProfileID(result.profileID) == result.profileID else {
            throw AuditError.message("Publication status is invalid.")
        }
        return result
    }

    private static func writeStatus(_ record: PublicationRecord, at url: URL) throws {
        let status = statusURL(for: url)
        try JSONEncoder().encode(record).write(to: status, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: status.path)
    }

    static func beginPublication(profileID: String, at url: URL) throws -> PublicationRecord {
        let record = PublicationRecord(schemaVersion: 1, attemptID: UUID().uuidString,
            profileID: try HistorySnapshot.normalizedProfileID(profileID), state: .publishing)
        try writeStatus(record, at: url)
        return record
    }

    static func publish(_ snapshot: HistorySnapshot, attempt: PublicationRecord, at url: URL) throws {
        guard try publicationStatus(at: url)?.attemptID == attempt.attemptID,
              snapshot.profileID == attempt.profileID else { throw AuditError.message("History publication was superseded. Retry the refresh.") }
        try save(snapshot, to: url)
        var ready = attempt; ready.state = .ready; ready.snapshotID = snapshot.id
        try writeStatus(ready, at: url)
    }

    static func failPublication(_ attempt: PublicationRecord, message: String, at url: URL) throws {
        guard try publicationStatus(at: url)?.attemptID == attempt.attemptID else { return }
        var failed = attempt; failed.state = .failed; failed.message = message
        try writeStatus(failed, at: url)
    }

    static func reply(profileID: String, at url: URL) -> HistoryReply {
        do {
            let before = try publicationStatus(at: url)
            let snapshot = try load(from: url)
            let after = try publicationStatus(at: url)
            guard before == after else { throw AuditError.message("History changed during the read. Scan again.") }
            guard snapshot.profileID == profileID else {
                throw AuditError.message("Summary belongs to a different profile. Publish this profile’s history using the key shown here.")
            }
            if let status = after {
                if status.state == .ready {
                    guard status.snapshotID == snapshot.id, status.profileID == profileID else {
                        throw AuditError.message("History publication is incomplete. Publish again.")
                    }
                } else {
                    return HistoryReply(profileID: profileID, ok: false, historyStatus: status.state.rawValue,
                        snapshot: snapshot, error: status.message ?? "History is refreshing. Prior evidence is available for inspection; cleanup is disabled.")
                }
            }
            return HistoryReply(profileID: profileID, ok: true, historyStatus: "ready", snapshot: snapshot, error: nil)
        } catch {
            return HistoryReply(profileID: profileID, ok: false, historyStatus: "unavailable", snapshot: nil,
                error: "\(error.localizedDescription) Open the Mac app to publish a summary.")
        }
    }

    static func clear(at url: URL) throws {
        // Remove evidence first. A remaining status can never authorize missing data.
        for item in [url, statusURL(for: url)] {
            if FileManager.default.fileExists(atPath: item.path) { try FileManager.default.removeItem(at: item) }
        }
    }
}
