import Foundation

struct LibraryNode: Identifiable, Equatable, Sendable {
    var id: URL { url }
    let url: URL
    let name: String
    let isDirectory: Bool
    var children: [LibraryNode]?

    mutating func setChildren(_ children: [LibraryNode], at directory: URL) -> Bool {
        if url.path == directory.path {
            self.children = children
            return true
        }
        for index in self.children?.indices ?? 0..<0 {
            if self.children?[index].setChildren(children, at: directory) == true { return true }
        }
        return false
    }

    static func supportsDocument(_ url: URL) -> Bool {
        ["md", "markdown", "txt"].contains(url.pathExtension.lowercased())
    }
}

final class CoordinatedFileService: @unchecked Sendable {
    static let maxDocumentBytes = 10 * 1024 * 1024
    static let maxImageBytes = 30 * 1024 * 1024

    enum SaveResult {
        case saved(DocumentCodec.Snapshot)
        case conflict(disk: DocumentCodec.Snapshot, recovery: URL)
    }

    private let queue = DispatchQueue(label: "ai.marswave.colamd.files", qos: .userInitiated)
    private let fileManager: FileManager
    private let recoveryDirectory: URL

    init(fileManager: FileManager = .default, recoveryDirectory: URL? = nil) {
        self.fileManager = fileManager
        self.recoveryDirectory = recoveryDirectory ?? fileManager
            .urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Recovered", isDirectory: true)
    }

    func read(_ lease: SecurityScopeLease) async throws -> DocumentCodec.Snapshot {
        try await downloadIfNeeded(at: lease.url)
        return try await perform {
            try withExtendedLifetime(lease) {
                try self.coordinateRead(at: lease.url) { try self.readSnapshot(at: $0) }
            }
        }
    }

    func save(
        _ text: String, matching baseline: DocumentCodec.Snapshot, to lease: SecurityScopeLease,
        presenter: DocumentFilePresenter? = nil, backupReplacement: Bool = false,
        draftFormat: DocumentCodec.Snapshot? = nil
    ) async throws -> SaveResult {
        try await downloadIfNeeded(at: lease.url)
        return try await perform {
            try withExtendedLifetime(lease) {
                let data = try DocumentCodec.encode(text, matching: draftFormat ?? baseline)
                guard data.count <= Self.maxDocumentBytes else { throw ReaderError.documentTooLarge }
                return try self.coordinateWrite(at: lease.url, options: .forReplacing, presenter: presenter) { url in
                    let disk = try self.readSnapshot(at: url)
                    if disk.digest != baseline.digest {
                        let recovery = try self.writeRecovery(data, fileName: url.lastPathComponent)
                        return .conflict(disk: disk, recovery: recovery)
                    }
                    guard !disk.text.utf8.elementsEqual(text.utf8) else { return .saved(disk) }
                    let replacement = try DocumentCodec.decode(data)
                    guard replacement.text.utf8.elementsEqual(DocumentCodec.normalize(text).0.utf8) else {
                        throw ReaderError.unsupportedEncoding
                    }
                    if backupReplacement {
                        _ = try self.writeRecovery(disk.data, fileName: url.lastPathComponent)
                        // File presenters coordinate cooperative writers. Check again after the backup
                        // so a writer that bypasses coordination cannot sneak in during disk I/O.
                        let latest = try self.readSnapshot(at: url)
                        if latest.digest != disk.digest {
                            let recovery = try self.writeRecovery(data, fileName: url.lastPathComponent)
                            return .conflict(disk: latest, recovery: recovery)
                        }
                    }
                    try data.write(to: url, options: .atomic)
                    let saved = try self.readSnapshot(at: url)
                    guard saved.digest == replacement.digest else { throw ReaderError.saveVerificationFailed }
                    return .saved(saved)
                }
            }
        }
    }

    func recover(_ text: String, matching baseline: DocumentCodec.Snapshot, fileName: String) async throws -> URL {
        try await perform {
            let data = try DocumentCodec.encode(text, matching: baseline)
            return try self.writeRecovery(data, fileName: fileName)
        }
    }

    func create(in directory: URL, name: String, contents: String, unique: Bool) async throws -> URL {
        try await perform {
            try self.fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
            let stem = (name as NSString).deletingPathExtension
            let ext = (name as NSString).pathExtension
            for number in 1...10_000 {
                let name = number == 1 ? name : "\(stem) \(number).\(ext)"
                let url = directory.appendingPathComponent(name)
                let created = try self.coordinateWrite(at: url) { coordinatedURL in
                    if self.fileManager.fileExists(atPath: coordinatedURL.path) { return false }
                    try Data(contents.utf8).write(to: coordinatedURL, options: .withoutOverwriting)
                    return true
                }
                if created || !unique { return url }
            }
            throw CocoaError(.fileWriteFileExists)
        }
    }

    func canonicalURL(for url: URL) async -> URL {
        (try? await perform { url.standardizedFileURL.resolvingSymlinksInPath() }) ?? url
    }

    func contains(_ url: URL, in directory: URL) async -> Bool {
        (try? await perform { DocumentPaths.contains(url, in: directory) }) ?? false
    }

    func canonicalRelativePath(of url: URL, under directory: URL) async -> [String]? {
        try? await perform {
            DocumentPaths.relativeComponents(
                of: url.resolvingSymlinksInPath(), under: directory.resolvingSymlinksInPath()
            )
        }
    }

    func libraryURL(for url: URL, granted: DocumentPaths.Directory) async throws -> URL {
        try await perform { try granted.libraryURL(for: url) }
    }

    func libraryChildren(in directory: URL, granted: DocumentPaths.Directory) async throws -> [LibraryNode] {
        try await perform {
            let directory = try granted.libraryURL(for: directory)
            return try self.coordinateRead(at: directory) { coordinatedURL in
                let url = try granted.libraryURL(for: coordinatedURL)
                let keys: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey]
                return try self.fileManager.contentsOfDirectory(
                    at: url, includingPropertiesForKeys: Array(keys), options: [.skipsHiddenFiles]
                ).compactMap { item -> LibraryNode? in
                    guard let values = try? item.resourceValues(forKeys: keys),
                          values.isSymbolicLink != true else { return nil }
                    let isDirectory = values.isDirectory == true
                    guard isDirectory || (values.isRegularFile == true && LibraryNode.supportsDocument(item)) else {
                        return nil
                    }
                    return LibraryNode(url: item, name: item.lastPathComponent, isDirectory: isDirectory)
                }.sorted {
                    if $0.isDirectory != $1.isDirectory { return $0.isDirectory }
                    let order = $0.name.localizedStandardCompare($1.name)
                    return order == .orderedSame ? $0.name < $1.name : order == .orderedAscending
                }
            }
        }
    }

    func createLibraryItem(
        named name: String, in directory: URL, isDirectory: Bool, granted: DocumentPaths.Directory
    ) async throws -> URL {
        try await perform {
            let parent = try granted.libraryURL(for: directory)
            let item = try self.libraryDestination(named: name, in: parent, isDirectory: isDirectory)
            return try self.coordinateWrite(at: item) { coordinatedURL in
                let url = try granted.libraryURL(for: coordinatedURL)
                if isDirectory {
                    guard !self.fileManager.fileExists(atPath: url.path) else { throw CocoaError(.fileWriteFileExists) }
                    try self.fileManager.createDirectory(at: url, withIntermediateDirectories: false)
                } else {
                    try Data().write(to: url, options: .withoutOverwriting)
                }
                return item
            }
        }
    }

    func renameLibraryItem(
        at url: URL, to name: String, granted: DocumentPaths.Directory, presenter: DocumentFilePresenter?
    ) async throws -> URL {
        try await perform {
            let source = try granted.libraryURL(for: url)
            let isDirectory = try self.isLibraryDirectory(source)
            let destination = try self.libraryDestination(
                named: name, in: source.deletingLastPathComponent(), isDirectory: isDirectory,
                defaultExtension: source.pathExtension
            )
            guard source.path != destination.path else { return destination }
            let coordinator = NSFileCoordinator(filePresenter: presenter)
            var coordinationError: NSError?
            var result: Result<Void, Error>?
            coordinator.coordinate(
                writingItemAt: source, options: .forMoving,
                writingItemAt: destination, options: [], error: &coordinationError
            ) { oldURL, newURL in
                result = Result {
                    let oldURL = try granted.libraryURL(for: oldURL)
                    let newURL = try granted.libraryURL(for: newURL)
                    guard try self.isLibraryDirectory(oldURL) == isDirectory else { throw ReaderError.forbiddenPath }
                    coordinator.item(at: oldURL, willMoveTo: newURL)
                    try self.fileManager.moveItem(at: oldURL, to: newURL)
                    coordinator.item(at: oldURL, didMoveTo: newURL)
                }
            }
            if let coordinationError { throw coordinationError }
            guard let result else { throw CocoaError(.fileWriteUnknown) }
            try result.get()
            return destination
        }
    }

    func deleteLibraryItem(
        at url: URL, granted: DocumentPaths.Directory, presenter: DocumentFilePresenter?
    ) async throws {
        try await perform {
            let source = try granted.libraryURL(for: url)
            try self.coordinateWrite(at: source, options: .forDeleting, presenter: presenter) { coordinatedURL in
                let item = try granted.libraryURL(for: coordinatedURL)
                _ = try self.isLibraryDirectory(item)
                try self.fileManager.removeItem(at: item)
            }
        }
    }

    func resolveLibraryDocument(
        _ components: [String], from source: URL, granted: DocumentPaths.Directory
    ) async throws -> URL {
        let target = try await perform {
            let source = try granted.libraryURL(for: source)
            let target = try DocumentPaths.relativeDocumentURL(components, from: source, in: granted.root)
            guard LibraryNode.supportsDocument(target) else { throw ReaderError.forbiddenPath }
            return try granted.libraryURL(for: target)
        }
        try await downloadIfNeeded(at: target)
        return try await perform {
            try self.coordinateRead(at: target) { url in
                let coordinatedURL = try granted.libraryURL(for: url)
                // Check readability without loading the document. The descriptor walk rejects symlinks.
                _ = try granted.readRegularFile(coordinatedURL, limit: Self.maxDocumentBytes, probeOnly: true)
                return target
            }
        }
    }

    func recoveryMatches(_ url: URL, text: String) async throws -> Bool {
        try await perform {
            try self.coordinateRead(at: url) {
                try DocumentCodec.decode(Data(contentsOf: $0)).text.utf8.elementsEqual(text.utf8)
            }
        }
    }

    private func isLibraryDirectory(_ url: URL) throws -> Bool {
        let values = try url.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey])
        guard values.isSymbolicLink != true else { throw ReaderError.forbiddenPath }
        if values.isDirectory == true { return true }
        guard values.isRegularFile == true, LibraryNode.supportsDocument(url) else {
            throw ReaderError.forbiddenPath
        }
        return false
    }

    private func libraryDestination(
        named name: String, in directory: URL, isDirectory: Bool, defaultExtension: String = "md"
    ) throws -> URL {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !name.hasPrefix("."), !name.contains("/"), !name.contains("\\"),
              !name.utf8.contains(0) else { throw ReaderError.invalidItemName }
        let destination = directory.appendingPathComponent(name, isDirectory: isDirectory)
        if isDirectory { return destination }
        if destination.pathExtension.isEmpty { return destination.appendingPathExtension(defaultExtension) }
        guard LibraryNode.supportsDocument(destination) else { throw ReaderError.invalidItemName }
        return destination
    }

    func bookmark(for lease: SecurityScopeLease) async throws -> Data {
        try await perform { try lease.bookmark() }
    }

    func resolveBookmark(_ data: Data) async throws -> (lease: SecurityScopeLease, stale: Bool) {
        try await perform { try SecurityScopeLease.resolve(data) }
    }

    func directory(for lease: SecurityScopeLease) async throws -> DocumentPaths.Directory {
        try await perform {
            try withExtendedLifetime(lease) {
                try self.coordinateRead(at: lease.url) { url in
                    let values = try url.resourceValues(forKeys: [.isDirectoryKey])
                    guard values.isDirectory == true else { throw ReaderError.forbiddenPath }
                    return try DocumentPaths.Directory(lease)
                }
            }
        }
    }

    func readResource(
        _ path: String, relativeTo directory: URL, granted: DocumentPaths.Directory, limit: Int
    ) async throws -> Data {
        let url = try await perform {
            try DocumentPaths.resolve(path, relativeTo: directory, granted: granted)
        }
        try await downloadIfNeeded(at: url)
        return try await perform {
            try self.coordinateRead(at: url) { coordinatedURL in
                try granted.readRegularFile(coordinatedURL, limit: limit)
            }
        }
    }

    private func readSnapshot(at url: URL) throws -> DocumentCodec.Snapshot {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let data = try handle.read(upToCount: Self.maxDocumentBytes + 1) ?? Data()
        guard data.count <= Self.maxDocumentBytes else { throw ReaderError.documentTooLarge }
        return try DocumentCodec.decode(data)
    }

    private func writeRecovery(_ data: Data, fileName: String) throws -> URL {
        try fileManager.createDirectory(at: recoveryDirectory, withIntermediateDirectories: true)
        let extensionText = (fileName as NSString).pathExtension
        let suffix = extensionText.isEmpty || extensionText.utf8.count > 16 ? "md" : extensionText
        let identifier = "-\(UUID().uuidString).\(suffix)"
        // Leave headroom for normalization by the local filesystem.
        let maxStemBytes = 200 - identifier.utf8.count
        var stem = ""
        var bytes = 0
        for character in (fileName as NSString).deletingPathExtension {
            let length = String(character).decomposedStringWithCanonicalMapping.utf8.count
            guard bytes + length <= maxStemBytes else { break }
            stem.append(character)
            bytes += length
        }
        let url = recoveryDirectory.appendingPathComponent((stem.isEmpty ? "Recovered" : stem) + identifier)
        try data.write(to: url, options: .atomic)
        return url
    }

    private func downloadIfNeeded(at url: URL) async throws {
        let deadline = ContinuousClock.now + .seconds(15)
        var started = false
        while true {
            try Task.checkCancellation()
            let requested = started
            let downloading = try await perform {
                var freshURL = url
                freshURL.removeAllCachedResourceValues()
                // A URL for a moved/deleted local file is handled by the coordinated read.
                let values = try? freshURL.resourceValues(forKeys: [
                    .isUbiquitousItemKey, .ubiquitousItemDownloadingStatusKey,
                    .ubiquitousItemDownloadingErrorKey
                ])
                guard values?.isUbiquitousItem == true else { return false }
                if let error = values?.ubiquitousItemDownloadingError { throw error }
                guard values?.ubiquitousItemDownloadingStatus == .notDownloaded else { return false }
                if !requested { try self.fileManager.startDownloadingUbiquitousItem(at: freshURL) }
                return true
            }
            guard downloading else { return }
            guard ContinuousClock.now < deadline else { throw ReaderError.downloadTimeout }
            started = true
            try await Task.sleep(for: .milliseconds(250))
        }
    }

    private func coordinateRead<T>(at url: URL, _ access: (URL) throws -> T) throws -> T {
        let coordinator = NSFileCoordinator()
        var coordinationError: NSError?
        var result: Result<T, Error>?
        coordinator.coordinate(readingItemAt: url, options: [], error: &coordinationError) { url in
            result = Result { try access(url) }
        }
        if let coordinationError { throw coordinationError }
        guard let result else { throw CocoaError(.fileReadUnknown) }
        return try result.get()
    }

    private func coordinateWrite<T>(
        at url: URL, options: NSFileCoordinator.WritingOptions = [],
        presenter: DocumentFilePresenter? = nil, _ access: (URL) throws -> T
    ) throws -> T {
        let coordinator = NSFileCoordinator(filePresenter: presenter)
        var coordinationError: NSError?
        var result: Result<T, Error>?
        coordinator.coordinate(writingItemAt: url, options: options, error: &coordinationError) { url in
            result = Result { try access(url) }
        }
        if let coordinationError { throw coordinationError }
        guard let result else { throw CocoaError(.fileWriteUnknown) }
        return try result.get()
    }

    private func perform<T>(_ work: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async { continuation.resume(with: Result { try work() }) }
        }
    }
}

final class DocumentFilePresenter: NSObject, NSFilePresenter, @unchecked Sendable {
    enum Change: Sendable {
        case content
        case moved(URL)
        case deleted
    }

    let presentedItemOperationQueue: OperationQueue = {
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        return queue
    }()

    private let lock = NSLock()
    private var url: URL
    private let change: @Sendable (Change) -> Void

    var presentedItemURL: URL? { lock.withLock { url } }

    init(url: URL, change: @escaping @Sendable (Change) -> Void) {
        self.url = url
        self.change = change
        super.init()
    }

    func presentedItemDidChange() { change(.content) }

    func presentedItemDidMove(to newURL: URL) {
        lock.withLock { url = newURL }
        change(.moved(newURL))
    }

    func accommodatePresentedItemDeletion(completionHandler: @escaping (Error?) -> Void) {
        change(.deleted)
        completionHandler(nil)
    }
}
