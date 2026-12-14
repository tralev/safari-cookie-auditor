import Foundation
import Darwin

/// Only file-scoped, read-only bookmarks are persisted, encrypted in the host's
/// own sandbox. No path supplied by Safari is ever resolved here.
struct HistorySourceAccess: Codable {
    let bookmarks: [Data]
    let profileID: String
    static func capture(_ urls: [URL], profileID: String) throws -> Self {
        try validateSelection(urls)
        let bookmarks = try urls.map { try $0.bookmarkData(options: [.withSecurityScope,.securityScopeAllowOnlyReadAccess], includingResourceValuesForKeys: nil, relativeTo: nil) }
        return Self(bookmarks: bookmarks, profileID: try HistorySnapshot.normalizedProfileID(profileID))
    }
    static func validateSelection(_ urls: [URL]) throws {
        guard (1...3).contains(urls.count), Set(urls).count == urls.count,
              let main = urls.first(where: {$0.pathExtension.lowercased() == "db"}),
              urls.allSatisfy({ [$0 == main, $0.path == main.path + "-wal", $0.path == main.path + "-shm"].contains(true) }) else {
            throw AuditError.message("Choose one .db file, optionally with its exact adjacent -wal and -shm files. Folders and unrelated files are not allowed.")
        }
        try HistoryReader.validateFile(main)
        for url in urls {
            var info = stat()
            guard lstat(url.path,&info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
                  info.st_size <= HistoryReader.maximumSourceBytes else { throw AuditError.message("Selected sources must be regular files, not links, and at most 64 MB each.") }
        }
        let handle = try FileHandle(forReadingFrom: main); defer { try? handle.close() }
        let header = try handle.read(upToCount: 100) ?? Data()
        guard header.count == 100, header.prefix(16) == Data("SQLite format 3\0".utf8) else { throw AuditError.message("The selected file is not a SQLite database.") }
        if header[18] == 2 || header[19] == 2 {
            guard urls.count == 3 else { throw AuditError.message("This database uses WAL. Select its .db, .db-wal and .db-shm files together, or select a consistent standalone SQLite backup.") }
        } else if urls.count != 1 { throw AuditError.message("A standalone database needs only its .db file.") }
    }
    func withAccess<T>(audit: AuditStore, _ body: (URL) throws -> T) throws -> T {
        try audit.perform(.sourceGrant, context:.init(count:bookmarks.count)) {
            var urls: [URL] = []
            defer { for url in urls { url.stopAccessingSecurityScopedResource() } }
            for bookmark in bookmarks {
                var stale = false
                let url = try URL(resolvingBookmarkData:bookmark, options:[.withSecurityScope,.withoutUI], relativeTo:nil, bookmarkDataIsStale:&stale)
                guard !stale, url.startAccessingSecurityScopedResource() else { throw AuditError.message("Source access expired. Choose the history files again.") }
                urls.append(url)
            }
            try Self.validateSelection(urls)
            guard let main = urls.first(where: {$0.pathExtension.lowercased() == "db"}) else { throw AuditFailure.invalid }
            return try body(main)
        }
    }
    private static func location() throws -> URL {
        let root = try FileManager.default.url(for:.applicationSupportDirectory,in:.userDomainMask,appropriateFor:nil,create:false).appendingPathComponent("CookieAuditor",isDirectory:true)
        return root.appendingPathComponent("source.sealed")
    }
    static func load(audit: AuditStore) throws -> Self? {
        try audit.perform(.sourceRead) {
            let url = try location()
            guard FileManager.default.fileExists(atPath:url.path) else { return nil }
            let choice = try JSONDecoder().decode(Self.self,from:audit.unseal(PrivateFiles.read(url,maximum:262_144)))
            guard (1...3).contains(choice.bookmarks.count), choice.bookmarks.allSatisfy({$0.count <= 65_536}),
                  try HistorySnapshot.normalizedProfileID(choice.profileID) == choice.profileID else { throw AuditFailure.invalid }
            return choice
        }
    }
    func save(audit: AuditStore) throws {
        try audit.perform(.sourceWrite) { let location = try Self.location(); try PrivateFiles.directory(location.deletingLastPathComponent()); try PrivateFiles.write(audit.seal(JSONEncoder().encode(self)),to:location) }
    }
    static func forget(audit: AuditStore) throws {
        try audit.perform(.sourceForget) {
            try PrivateFiles.remove(location())
            UserDefaults.standard.removeObject(forKey:"confirmedHistorySource.v1")
        }
    }
}
