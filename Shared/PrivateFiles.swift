import Foundation
import Darwin

/// File operations for app-owned storage. Callers must record the logical I/O
/// operation in AuditStore. Journal bootstrap is the documented exception.
enum PrivateFiles {
    // Foundation can standardize /private/var back to /var. SQLite NOFOLLOW
    // rejects symlinked ancestors too, so use POSIX resolution for the parent.
    // Never resolve the final component; open must still reject a replaced link.
    static func canonicalPath(_ url: URL) throws -> String {
        guard let parent = realpath(url.deletingLastPathComponent().path,nil) else { throw AuditFailure.storage }
        defer { free(parent) }
        return String(cString:parent) + "/" + url.lastPathComponent
    }

    static func directory(_ url: URL) throws {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var info = stat()
        guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid() else { throw AuditFailure.storage }
        guard chmod(url.path, 0o700) == 0 else { throw AuditFailure.storage }
    }
    static func read(_ url: URL, maximum: Int) throws -> Data {
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw AuditFailure.storage }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_uid == getuid(), info.st_size <= maximum else { throw AuditFailure.storage }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
        let data = try handle.read(upToCount: maximum + 1) ?? Data()
        guard data.count <= maximum else { throw AuditFailure.storage }
        return data
    }
    static func write(_ data: Data, to url: URL) throws {
        let temporary = url.deletingLastPathComponent().appendingPathComponent(".private-\(UUID().uuidString)")
        let fd = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw AuditFailure.storage }
        defer { close(fd); unlink(temporary.path) }
        try FileHandle(fileDescriptor: fd, closeOnDealloc: false).write(contentsOf: data)
        guard fsync(fd) == 0, rename(temporary.path, url.path) == 0 else { throw AuditFailure.storage }
        let parent = open(url.deletingLastPathComponent().path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
        guard parent >= 0 else { throw AuditFailure.storage }
        defer { close(parent) }
        guard fsync(parent) == 0 else { throw AuditFailure.storage }
    }
    static func remove(_ url: URL) throws {
        if unlink(url.path) != 0 && errno != ENOENT { throw AuditFailure.storage }
    }
}
