import Foundation

/// The host remembers only a successfully read source/profile pair, never cookies.
struct HistorySourcePreferences {
    struct Choice { let source: URL; let profileID: String }
    let defaults: UserDefaults
    private let key = "confirmedHistorySource.v1"

    func load() -> Choice? {
        guard let saved = defaults.dictionary(forKey: key),
              let path = saved["path"] as? String, path.hasPrefix("/"),
              let rawProfile = saved["profileID"] as? String,
              let profile = try? HistorySnapshot.normalizedProfileID(rawProfile) else { return nil }
        return Choice(source: URL(fileURLWithPath: path), profileID: profile)
    }

    func save(source: URL, profileID: String) throws {
        guard source.isFileURL else { throw AuditError.message("Select a local History.db folder.") }
        let profile = try HistorySnapshot.normalizedProfileID(profileID)
        defaults.set(["path": source.path, "profileID": profile], forKey: key)
    }
}
