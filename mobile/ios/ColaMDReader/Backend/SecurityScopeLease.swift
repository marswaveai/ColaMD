import Darwin
import Foundation

final class SecurityScopeLease: @unchecked Sendable {
    let url: URL
    let isScoped: Bool

    init(_ url: URL) {
        self.url = url
        isScoped = url.startAccessingSecurityScopedResource()
    }

    deinit {
        if isScoped { url.stopAccessingSecurityScopedResource() }
    }

    func bookmark() throws -> Data {
        try url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
    }

    static func resolve(_ data: Data) throws -> (lease: SecurityScopeLease, stale: Bool) {
        var stale = false
        let url = try URL(
            resolvingBookmarkData: data, options: [.withoutUI], relativeTo: nil,
            bookmarkDataIsStale: &stale
        )
        return (SecurityScopeLease(url), stale)
    }
}

enum DocumentPaths {
    final class Directory: @unchecked Sendable {
        let lease: SecurityScopeLease
        let root: URL
        private let descriptor: Int32

        init(_ lease: SecurityScopeLease) throws {
            self.lease = lease
            root = lease.url.standardizedFileURL.resolvingSymlinksInPath()
            descriptor = try DocumentPaths.openDirectory(root)
        }

        deinit { close(descriptor) }

        func contains(_ url: URL) -> Bool {
            DocumentPaths.contains(url, in: root)
        }

        func libraryURL(for url: URL) throws -> URL {
            let path = DocumentPaths.relativeComponents(of: url, under: root)
                ?? DocumentPaths.relativeComponents(of: url, under: lease.url)
            guard let path else { throw ReaderError.forbiddenPath }
            let target = path.reduce(root) { $0.appendingPathComponent($1) }
            guard target.resolvingSymlinksInPath().path == target.path else {
                throw ReaderError.forbiddenPath
            }
            return target
        }

        func readRegularFile(_ url: URL, limit: Int, probeOnly: Bool = false) throws -> Data {
            try DocumentPaths.readRegularFile(url, in: root, descriptor: descriptor, limit: limit, probeOnly: probeOnly)
        }
    }

    static func contains(_ url: URL, in directory: URL) -> Bool {
        guard url.isFileURL, directory.isFileURL else { return false }
        let root = directory.standardizedFileURL.resolvingSymlinksInPath().pathComponents
        let target = url.standardizedFileURL.resolvingSymlinksInPath().pathComponents
        return target.starts(with: root)
    }

    static func relativeComponents(of url: URL, under directory: URL) -> [String]? {
        guard url.isFileURL, directory.isFileURL else { return nil }
        let prefix = directory.standardizedFileURL.pathComponents
        let path = url.standardizedFileURL.pathComponents
        guard path.starts(with: prefix) else { return nil }
        return Array(path.dropFirst(prefix.count))
    }

    static func relativeDocumentComponents(_ reference: String) throws -> [String] {
        let path = reference.prefix { $0 != "#" && $0 != "?" }
        let components = path.split(separator: "/", omittingEmptySubsequences: false)
        guard let first = components.first, !first.isEmpty, !first.contains(":") else {
            throw ReaderError.forbiddenPath
        }
        return try components.map { component in
            guard let decoded = component.removingPercentEncoding, !decoded.isEmpty,
                  !decoded.contains("/"), !decoded.contains("\\"), !decoded.utf8.contains(0) else {
                throw ReaderError.forbiddenPath
            }
            return decoded
        }
    }

    static func relativeDocumentURL(_ components: [String], from source: URL, in directory: URL) throws -> URL {
        guard var path = relativeComponents(of: source, under: directory), !path.isEmpty else {
            throw ReaderError.forbiddenPath
        }
        path.removeLast()
        for component in components {
            switch component {
            case "..":
                guard !path.isEmpty else { throw ReaderError.forbiddenPath }
                path.removeLast()
            case ".":
                break
            default:
                path.append(component)
            }
        }
        return path.reduce(directory) { $0.appendingPathComponent($1) }
    }

    static func components(of path: String) throws -> [String] {
        let components = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard !components.isEmpty else { throw ReaderError.forbiddenPath }

        return try components.compactMap { component in
            guard !component.isEmpty, component != "..",
                  !component.contains("\\"),
                  !component.utf8.contains(0) else {
                throw ReaderError.forbiddenPath
            }
            return component == "." ? nil : component
        }
    }

    static func resolve(_ path: String, relativeTo directory: URL, granted: Directory) throws -> URL {
        let relative = try components(of: path)
        guard !relative.isEmpty, granted.contains(directory) else { throw ReaderError.forbiddenPath }
        let base = directory.standardizedFileURL.resolvingSymlinksInPath()
        let url = relative.reduce(base) { $0.appendingPathComponent($1) }
        guard granted.contains(url), contains(url, in: base) else {
            throw ReaderError.forbiddenPath
        }
        return url
    }

    // Walk relative to the open directory, refusing symlinks even if they change
    // after validation or during file-provider coordination.
    static func readRegularFile(_ url: URL, in directory: URL, limit: Int) throws -> Data {
        let descriptor = try openDirectory(directory)
        defer { close(descriptor) }
        return try readRegularFile(url, in: directory, descriptor: descriptor, limit: limit)
    }

    private static func openDirectory(_ url: URL) throws -> Int32 {
        let descriptor = open(url.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
        guard descriptor >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        return descriptor
    }

    private static func readRegularFile(
        _ url: URL, in directory: URL, descriptor: Int32, limit: Int, probeOnly: Bool = false
    ) throws -> Data {
        let target = url.standardizedFileURL.pathComponents
        let prefix = directory.standardizedFileURL.pathComponents
        guard target.starts(with: prefix), target.count > prefix.count else {
            throw ReaderError.forbiddenPath
        }

        var directoryFD = descriptor
        defer { if directoryFD != descriptor { close(directoryFD) } }

        let path = target.dropFirst(prefix.count)
        for component in path.dropLast() {
            let child = openat(directoryFD, component, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
            guard child >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
            if directoryFD != descriptor { close(directoryFD) }
            directoryFD = child
        }
        guard let last = path.last else { throw ReaderError.forbiddenPath }
        let fd = openat(directoryFD, last, O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
            throw ReaderError.forbiddenPath
        }
        guard info.st_size <= limit else { throw ReaderError.documentTooLarge }
        if probeOnly { return Data() }
        let data = try handle.read(upToCount: limit + 1) ?? Data()
        guard data.count <= limit else { throw ReaderError.documentTooLarge }
        return data
    }
}
