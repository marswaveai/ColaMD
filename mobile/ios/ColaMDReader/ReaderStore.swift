import Combine
import CoreFoundation
import Foundation
import UIKit
import UniformTypeIdentifiers

struct OpenedDocument: Identifiable, Equatable, Sendable {
    let id: UUID
    let fileURL: URL?
    let fileName: String
    let text: String
    let revision: Int
    let isDirty: Bool
    let isDeleted: Bool
    let hasExternalConflict: Bool
    let conflictVersion: Int
    let needsDirectoryAccess: Bool
    let directoryURL: URL?
}

struct DocumentHeading: Identifiable, Equatable {
    let id: String
    let level: Int
    let title: String
}

struct RecentDocument: Codable, Identifiable, Equatable {
    let id: UUID
    let fileName: String
    let relativePath: String
    let openedAt: Date
    var bookmark: Data? = nil
    var fileURL: URL? = nil
    var containerRelativePath: String? = nil

    var parentDirectoryName: String {
        if let fileURL { return fileURL.deletingLastPathComponent().lastPathComponent }
        let path = containerRelativePath ?? relativePath
        let parent = (path as NSString).deletingLastPathComponent
        return parent.isEmpty ? "ColaMDReader" : (parent as NSString).lastPathComponent
    }
}

enum ReaderTheme: String, CaseIterable, Identifiable {
    case system
    case light
    case dark
    case elegant
    case sepia
    case notion
    case bear
    case writer
    case solarizedDark = "solarized-dark"
    case nord
    case gruvbox
    case dracula
    case midnight

    var id: String { rawValue }

    var label: String {
        switch self {
        case .system: "跟随系统"
        case .light: "浅色"
        case .dark: "深色"
        case .elegant: "雅致"
        case .sepia: "羊皮纸"
        case .notion: "简白"
        case .bear: "熊红"
        case .writer: "作家"
        case .solarizedDark: "夜航"
        case .nord: "极地"
        case .gruvbox: "暖木"
        case .dracula: "德古拉"
        case .midnight: "午夜"
        }
    }
}

enum ReaderFontSize: Int, CaseIterable, Identifiable {
    case small = 16
    case standard = 18
    case large = 20
    case extraLarge = 22

    var id: Int { rawValue }

    var label: String {
        switch self {
        case .small: "小"
        case .standard: "标准"
        case .large: "大"
        case .extraLarge: "特大"
        }
    }
}

enum ReaderDocumentType {
    static let markdown = UTType(exportedAs: "ai.marswave.colamd.reader.markdown")
    static let importableTypes: [UTType] = [markdown, .plainText]
}

@MainActor
final class DocumentStore: ObservableObject {
    @Published private(set) var document: OpenedDocument?
    @Published private(set) var recents: [RecentDocument] = []
    @Published private(set) var libraryRoots: [LibraryNode] = []
    @Published var errorMessage: String?
    @Published var theme: ReaderTheme {
        didSet { defaults.set(theme.rawValue, forKey: Keys.theme) }
    }
    @Published var fontSize: ReaderFontSize {
        didSet { defaults.set(fontSize.rawValue, forKey: Keys.fontSize) }
    }
    @Published var keyboardBarEnabled: Bool {
        didSet { defaults.set(keyboardBarEnabled, forKey: Keys.keyboardBarEnabled) }
    }

    var conflictRecoveryURL: URL? { session?.recovery?.url }

    var onBridgeEvent: ((String, [String: Any]) async throws -> [String: Any]?)?
    var requestParentDirectory: ((URL) async -> Bool)?

    private enum Keys {
        static let recents = "colamd.reader.recents"
        static let theme = "colamd.reader.theme"
        static let fontSize = "colamd.reader.font-size"
        static let keyboardBarEnabled = "colamd.editor.keyboard-bar-enabled"
        static let directoryBookmarks = "colamd.editor.directory-bookmarks"
        static let welcomeCreated = "colamd.editor.welcome-created"
    }

    private struct DirectoryBookmark: Codable {
        var url: URL
        var bookmark: Data
    }

    private final class Session {
        let id = UUID()
        let recentID: UUID
        var lease: SecurityScopeLease
        var snapshot: DocumentCodec.Snapshot
        var directory: DocumentPaths.Directory?
        var needsDirectoryAccess = false
        var revision = 1
        var draft: String?
        var dirty = false
        var draftSequence = -1
        var pageText: String?
        var pageGeneration: Int?
        var bridgeID: UUID?
        var conflictVersion = 0
        var pendingSync: DocumentCodec.Snapshot?
        var applyingDisk = false
        var resolvingConflict = false
        var deferredDraft: [String: Any]?
        var pendingDisk: DocumentCodec.Snapshot?
        var recovery: (text: String, url: URL)?
        var deleted = false
        var writing = false
        var mutatingPath = false
        var saving = false
        var writeWaiters: [CheckedContinuation<Void, Never>] = []
        var refreshTask: Task<Void, Never>?
        var changes: [DocumentFilePresenter.Change] = []

        init(recentID: UUID, lease: SecurityScopeLease, snapshot: DocumentCodec.Snapshot, directory: DocumentPaths.Directory?) {
            self.recentID = recentID
            self.lease = lease
            self.snapshot = snapshot
            self.directory = directory
        }

        var parent: URL { lease.url.deletingLastPathComponent() }
        var fileName: String { lease.url.lastPathComponent }
    }

    private let defaults: UserDefaults
    private let files: CoordinatedFileService
    private let documentsDirectory: URL
    private let legacyDirectory: URL
    private let container: URL
    private var directoryBookmarks: [DirectoryBookmark]
    private var session: Session?
    private var presenter: DocumentFilePresenter?
    private var presenterID: UUID?
    private var libraryRefreshID = UUID()
    private var expandedLibraryPaths: Set<String> = []
    private var mutatingLibrary = false
    private var lifecycle: Set<AnyCancellable> = []
    private var background = false
    private var navigationID = UUID()
    private var pageGeneration = 0
    private var flushTask: Task<Bool, Never>?
    private var backgroundSaveTask: Task<Void, Never>?
    private var creatingWelcome = false

    init(
        defaults: UserDefaults = .standard, fileManager: FileManager = .default,
        files: CoordinatedFileService? = nil, documentsDirectory: URL? = nil
    ) {
        self.defaults = defaults
        let documents = documentsDirectory ?? fileManager.urls(for: .documentDirectory, in: .userDomainMask)[0]
        self.files = files ?? CoordinatedFileService(
            fileManager: fileManager, recoveryDirectory: documents.appendingPathComponent("Recovered", isDirectory: true)
        )
        self.documentsDirectory = documents
        legacyDirectory = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("ColaMDReader", isDirectory: true)
        container = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
        theme = ReaderTheme(rawValue: defaults.string(forKey: Keys.theme) ?? "") ?? .system
        fontSize = ReaderFontSize(rawValue: defaults.integer(forKey: Keys.fontSize)) ?? .standard
        keyboardBarEnabled = defaults.object(forKey: Keys.keyboardBarEnabled) as? Bool ?? true
        recents = (Self.decode([RecentDocument].self, defaults: defaults, key: Keys.recents) ?? [])
            .sorted { $0.openedAt > $1.openedAt }
        directoryBookmarks = Self.decode([DirectoryBookmark].self, defaults: defaults, key: Keys.directoryBookmarks) ?? []

        NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)
            .sink { [weak self] _ in self?.startBackgroundSave() }
            .store(in: &lifecycle)
        NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)
            .sink { [weak self] _ in
                self?.startBackgroundSave()
                self?.background = true
                self?.removePresenter()
            }.store(in: &lifecycle)
        NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)
            .sink { [weak self] _ in
                guard let self else { return }
                self.background = false
                if let session = self.session {
                    self.installPresenter(for: session)
                    self.queueChange(.content, for: session)
                }
            }.store(in: &lifecycle)
    }

    deinit {
        if let presenter { NSFileCoordinator.removeFilePresenter(presenter) }
    }

    func open(urls: [URL]) async {
        guard !mutatingLibrary, let url = urls.first, url.isFileURL else { return }
        let request = beginNavigation()
        do {
            try await open(SecurityScopeLease(url), request: request)
        } catch {
            if navigationID == request { errorMessage = error.localizedDescription }
        }
    }

    func openRecent(_ item: RecentDocument) async {
        guard !mutatingLibrary else { return }
        let request = beginNavigation()
        do {
            let lease: SecurityScopeLease
            if let bookmark = item.bookmark, let resolved = try? await files.resolveBookmark(bookmark) {
                lease = resolved.lease
            } else if let path = item.containerRelativePath {
                let url = container.appendingPathComponent(path)
                guard await isLocal(url) else { throw ReaderError.forbiddenPath }
                lease = SecurityScopeLease(url)
            } else if let url = item.fileURL {
                if await isLocal(url) {
                    lease = SecurityScopeLease(url)
                } else if try await directoryAccess(for: url.deletingLastPathComponent()) != nil {
                    lease = SecurityScopeLease(url)
                } else {
                    throw ReaderError.directoryAccessRequired
                }
            } else {
                let url = legacyDirectory.appendingPathComponent(item.relativePath)
                guard !item.relativePath.isEmpty, await files.contains(url, in: legacyDirectory) else {
                    throw ReaderError.forbiddenPath
                }
                lease = SecurityScopeLease(url)
            }
            try await open(lease, recentID: item.id, request: request)
        } catch {
            if navigationID == request { errorMessage = error.localizedDescription }
        }
    }

    func createNewDocument() async {
        let request = beginNavigation()
        do {
            guard await flushAndCloseCurrent(), navigationID == request else { return }
            let url = try await files.create(in: documentsDirectory, name: "未命名.md", contents: "", unique: true)
            try await open(SecurityScopeLease(url), request: request)
            if !libraryRoots.isEmpty { await refreshLibrary() }
        } catch {
            if navigationID == request { errorMessage = error.localizedDescription }
        }
    }

    func ensureWelcomeSampleIfNeeded() async {
        guard !creatingWelcome, !defaults.bool(forKey: Keys.welcomeCreated) else { return }
        creatingWelcome = true
        defer { creatingWelcome = false }
        do {
            let sample = """
            # 欢迎使用 ColaMD

            ColaMD 是一个本地优先的 Markdown 编辑器。你写的每一篇都是普通的 `.md` 文件，存在「文件」App 或 iCloud 里，不用账号，也不经过任何服务器。

            打开一篇文档，直接点哪儿改哪儿。看到的就是排版好的样子，改动会自动存回原文件。

            这篇本身就能编辑，边看边试吧，改乱了也没关系。

            ## 键盘上方那一排

            - **Aa**：切换正文和标题 1–6，还有粗体、斜体、删除线、高亮
            - 待办、引用、代码块 `{}`、链接、表格：点一下就插入
            - 不确定某个键是干什么的？长按它，会冒出一句说明
            - 右上角的 `<>` 可以切到源码，看看每个格式背后的符号，再点一次回来

            ## 标题

            在行首写 1 到 6 个 `#`，再加一个空格：

            # 一级标题
            ## 二级标题
            ### 三级标题
            #### 四级标题
            ##### 五级标题
            ###### 六级标题

            更省事的办法：光标放在这一行，点 **Aa** 选级别。

            ## 让字有点变化

            这是 **粗体**，这是 *斜体*，这是 ~~删除线~~，这是 ==高亮==。

            先选中几个字再点 **Aa** 里的格式，就会套在这几个字上。什么都没选的时候，会先放一个占位词，直接打字就替换掉。

            ## 待办清单

            - [x] 装好 ColaMD
            - [ ] 点一下左边的方框，把这条勾掉
            - [ ] 回车，接着写下一条

            ## 引用

            > 写作就是把脑子里的东西，一句一句搬到纸上。
            >
            > 在引用里回车会继续引用，空着再回车就出来了。

            ## 代码块

            ```
            print("你好，ColaMD")
            ```

            写完代码，在末尾连按两次回车就回到代码块下面；或者点一下键盘上的 `{}`，在代码块里它就是「跳出」。

            ## 链接

            网页链接长这样：[ColaMD 项目主页](https://github.com/marswaveai/colamd)。

            链到同一个文件夹里的另一篇文档，写成 `[读书笔记](./读书笔记.md)`，点一下就打开那一篇，适合把几篇笔记串起来。

            用键盘上的链接键更方便：可以粘贴网址，也可以直接选文件夹里的文档。

            ## 表格

            | 功能 | 怎么用 |
            | --- | --- |
            | 标题 | Aa 里选级别 |
            | 待办 | 点待办键 |
            | 源码 | 右上角 `<>` |

            点表格键会插入一个两列的空表，先填表头就行。

            ---

            准备好了就回到首页，「新建文档」开始写，或者「打开文件」接着改已有的 Markdown。

            """
            let url = try await files.create(
                in: documentsDirectory, name: "欢迎使用 ColaMD.md", contents: sample, unique: false
            )
            if !recents.contains(where: { $0.fileURL == url }) {
                let relative = await containerPath(for: url)
                touchRecent(url: url, id: UUID(), bookmark: nil, containerRelativePath: relative, asMostRecent: false)
            }
            defaults.set(true, forKey: Keys.welcomeCreated)
            if !libraryRoots.isEmpty { await refreshLibrary() }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func closeDocument() async {
        guard !mutatingLibrary else { return }
        _ = beginNavigation()
        _ = await flushAndCloseCurrent()
    }

    func flushAndCloseCurrent() async -> Bool {
        guard !mutatingLibrary else { return false }
        if let flushTask { return await flushTask.value }
        guard let session else { return true }
        guard !session.resolvingConflict else { return false }
        let task = Task {
            await backgroundSaveTask?.value
            return await flush(session, closing: true)
        }
        flushTask = task
        let closed = await task.value
        flushTask = nil
        return closed
    }

    private func flush(_ session: Session, closing: Bool) async -> Bool {
        let generation = session.pageGeneration
        do {
            try await prepareEditor(in: session, generation: generation)
            try await beginWriting(in: session)
            defer { finishWriting(in: session) }
            try checkPage(generation, in: session)
            guard session.pendingDisk == nil else { throw ReaderError.savePaused }
            let text = session.draft ?? session.snapshot.text
            if session.deleted {
                guard !session.dirty else { throw ReaderError.fileDeleted }
            } else if session.dirty {
                session.saving = true
                _ = try await writeDraft(text, in: session)
            } else {
                let disk = try await files.read(session.lease)
                if disk.digest != session.snapshot.digest {
                    await enterConflict(disk, in: session)
                    throw ReaderError.savePaused
                }
            }
            try checkPage(generation, in: session)
            guard !session.dirty, text.utf8.elementsEqual(session.snapshot.text.utf8) else {
                throw ReaderError.saveVerificationFailed
            }
            if closing {
                removePresenter()
                self.session = nil
                document = nil
            } else {
                await resumeEditor(in: session, generation: generation)
            }
            return true
        } catch {
            guard self.session === session else { return false }
            var message = error.localizedDescription
            do {
                try await recoverCurrentDraft(in: session)
                if session.dirty, session.recovery != nil {
                    message += " 草稿副本已保存到「文件」App 中的 ColaMD / Recovered。"
                }
            } catch {
                message += " 恢复副本写入失败：\(error.localizedDescription)"
            }
            errorMessage = message
            await resumeEditor(in: session, generation: generation)
            return false
        }
    }

    private func startBackgroundSave() {
        guard !mutatingLibrary, backgroundSaveTask == nil, flushTask == nil, let session, !session.resolvingConflict,
              session.dirty || session.pageGeneration != nil else { return }
        let application = UIApplication.shared
        var assertion = UIBackgroundTaskIdentifier.invalid
        assertion = application.beginBackgroundTask(withName: "Save Markdown draft") { [weak self] in
            self?.backgroundSaveTask?.cancel()
            if assertion != .invalid { application.endBackgroundTask(assertion); assertion = .invalid }
        }
        backgroundSaveTask = Task {
            defer {
                if assertion != .invalid { application.endBackgroundTask(assertion) }
                backgroundSaveTask = nil
            }
            _ = await flush(session, closing: false)
        }
    }

    func remove(_ recent: RecentDocument) {
        recents.removeAll { $0.id == recent.id }
        persist(recents, forKey: Keys.recents)
    }

    func save(text: String, revision: Int) async -> Int {
        guard let session else { return 0 }
        do {
            return try await saveDraft(text, revision: revision, in: session)
        } catch {
            if self.session === session, session.pendingDisk == nil { errorMessage = error.localizedDescription }
            return session.revision
        }
    }

    func refreshLibrary() async {
        let refreshID = UUID()
        libraryRefreshID = refreshID
        var roots: [LibraryNode] = []
        if let local = try? await files.directory(for: SecurityScopeLease(documentsDirectory)) {
            roots.append(await libraryRoot(local))
        } else {
            roots.append(LibraryNode(url: documentsDirectory, name: documentsDirectory.lastPathComponent, isDirectory: true))
        }
        for item in directoryBookmarks {
            guard let grant = await resolveDirectoryBookmark(item),
                  !roots.contains(where: { $0.url.path == grant.root.path }) else { continue }
            roots.append(await libraryRoot(grant))
        }
        guard libraryRefreshID == refreshID else { return }
        libraryRoots = roots
    }

    @discardableResult
    func loadLibraryChildren(at url: URL) async throws -> [LibraryNode] {
        let refreshID = libraryRefreshID
        guard let grant = await libraryGrant(at: url), !isRecoveryPath(url, in: grant) else {
            throw ReaderError.directoryAccessRequired
        }
        let directory = try await files.libraryURL(for: url, granted: grant)
        expandedLibraryPaths.insert(directory.path)
        let children = try await visibleLibraryChildren(at: directory, granted: grant)
        if libraryRefreshID == refreshID {
            for index in libraryRoots.indices {
                if libraryRoots[index].setChildren(children, at: directory) { break }
            }
        }
        return children
    }

    func createFolder(named name: String, in directory: URL?) async throws {
        _ = try await createLibraryItem(named: name, in: directory, isDirectory: true)
    }

    func createDocument(named name: String, in directory: URL?) async throws -> URL {
        try await createLibraryItem(named: name, in: directory, isDirectory: false)
    }

    func renameItem(at url: URL, to newName: String) async throws {
        try await withLibraryMutation(at: url) { source, grant, session, openedPath in
            if self.isRecoveryPath(source.deletingLastPathComponent().appendingPathComponent(
                newName.trimmingCharacters(in: .whitespacesAndNewlines)
            ), in: grant) { throw ReaderError.invalidItemName }
            let destination = try await self.files.renameLibraryItem(
                at: source, to: newName, granted: grant, presenter: session == nil ? nil : self.presenter
            )
            guard destination.path != source.path else { return }
            if let session, let openedPath {
                let moved = openedPath.reduce(destination) { $0.appendingPathComponent($1) }
                self.removePresenter()
                session.changes.removeAll()
                session.lease = SecurityScopeLease(moved)
                session.directory = grant
                session.needsDirectoryAccess = false
                self.installPresenter(for: session)
                self.publish(session)
                self.queueChange(.content, for: session)
            }
            await self.updateLibraryReferences(from: source, to: destination, granted: grant)
        }
        await refreshLibrary()
    }

    func deleteItem(at url: URL) async throws {
        try await withLibraryMutation(at: url) { source, grant, session, _ in
            if let session { try await self.recoverCurrentDraft(in: session) }
            try await self.files.deleteLibraryItem(
                at: source, granted: grant, presenter: session == nil ? nil : self.presenter
            )
            if let session {
                self.removePresenter()
                session.changes.removeAll()
                session.deleted = true
                session.pendingDisk = nil
                session.pendingSync = nil
                self.publish(session)
            }
            await self.updateLibraryReferences(from: source, to: nil, granted: grant)
        }
        await refreshLibrary()
    }

    func addLibraryFolder(at url: URL) async {
        do {
            let grant = try await accessibleDirectory(at: url)
            try await rememberDirectory(grant)
            await refreshLibrary()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func removeLibraryFolder(at url: URL) async {
        let path = await files.canonicalURL(for: url).path
        directoryBookmarks.removeAll { $0.url.path == path || $0.url.path == url.path }
        expandedLibraryPaths = expandedLibraryPaths.filter {
            DocumentPaths.relativeComponents(of: URL(fileURLWithPath: $0), under: URL(fileURLWithPath: path)) == nil
        }
        persist(directoryBookmarks, forKey: Keys.directoryBookmarks)
        await refreshLibrary()
    }

    func resolveRelativeDocument(from source: URL, relativePath: String) async -> URL? {
        guard source.isFileURL, let components = try? DocumentPaths.relativeDocumentComponents(relativePath) else {
            return nil
        }
        let parent = source.deletingLastPathComponent()
        if let grant = await libraryGrant(at: parent),
           !isRecoveryPath(source, in: grant),
           let target = try? await files.resolveLibraryDocument(components, from: source, granted: grant),
           !isRecoveryPath(target, in: grant) { return target }
        // A file picked on its own grants access to that file only.
        guard let session, !session.deleted, LibraryNode.supportsDocument(source),
              let target = try? DocumentPaths.relativeDocumentURL(components, from: source, in: parent),
              target.standardizedFileURL.path == source.standardizedFileURL.path,
              session.lease.url.standardizedFileURL.path == source.standardizedFileURL.path,
              (try? await files.read(session.lease)) != nil, self.session === session else { return nil }
        return session.lease.url
    }

    func siblingMarkdownFiles(near url: URL?) async -> [URL] {
        let directory = url.map { $0.hasDirectoryPath ? $0 : $0.deletingLastPathComponent() } ?? documentsDirectory
        guard let grant = await libraryGrant(at: directory), !isRecoveryPath(directory, in: grant),
              let children = try? await visibleLibraryChildren(at: directory, granted: grant) else { return [] }
        return children.filter { !$0.isDirectory && $0.url.pathExtension.lowercased() == "md" }.map(\.url)
    }

    func authorizeDirectory(at url: URL) async {
        guard let session else { return }
        do {
            let grant = try await accessibleDirectory(at: url)
            guard await files.contains(session.parent, in: grant.root) else { throw ReaderError.forbiddenPath }
            try await rememberDirectory(grant)
            guard self.session === session else { return }
            session.directory = grant
            session.needsDirectoryAccess = false
            publish(session)
            if !libraryRoots.isEmpty { await refreshLibrary() }
        } catch {
            if self.session === session { errorMessage = error.localizedDescription }
        }
    }

    private func accessibleDirectory(at url: URL) async throws -> DocumentPaths.Directory {
        guard url.isFileURL else { throw ReaderError.forbiddenPath }
        let lease = SecurityScopeLease(url)
        if !lease.isScoped, !(await isLocal(url)) { throw ReaderError.directoryAccessRequired }
        return try await files.directory(for: lease)
    }

    private func rememberDirectory(_ grant: DocumentPaths.Directory) async throws {
        let bookmark = try await files.bookmark(for: grant.lease)
        directoryBookmarks.removeAll { $0.url.path == grant.root.path }
        directoryBookmarks.insert(DirectoryBookmark(url: grant.root, bookmark: bookmark), at: 0)
        directoryBookmarks = Array(directoryBookmarks.prefix(32))
        persist(directoryBookmarks, forKey: Keys.directoryBookmarks)
    }

    private func resolveDirectoryBookmark(_ item: DirectoryBookmark) async -> DocumentPaths.Directory? {
        guard let resolved = try? await files.resolveBookmark(item.bookmark) else { return nil }
        if !resolved.lease.isScoped, !(await isLocal(resolved.lease.url)) { return nil }
        guard let grant = try? await files.directory(for: resolved.lease) else { return nil }
        let refreshed = resolved.stale ? try? await files.bookmark(for: resolved.lease) : nil
        guard let index = directoryBookmarks.firstIndex(where: { $0.bookmark == item.bookmark }) else { return nil }
        if grant.root.path != item.url.path || refreshed != nil {
            directoryBookmarks[index] = DirectoryBookmark(url: grant.root, bookmark: refreshed ?? item.bookmark)
            persist(directoryBookmarks, forKey: Keys.directoryBookmarks)
        }
        return grant
    }

    private func libraryGrant(at url: URL) async -> DocumentPaths.Directory? {
        let canonical = await files.canonicalURL(for: url)
        if let local = try? await files.directory(for: SecurityScopeLease(documentsDirectory)),
           DocumentPaths.relativeComponents(of: canonical, under: local.root) != nil {
            return local
        }
        // Prefer the broadest granted root so a link may reach an authorized sibling of a nested mount.
        let candidates = directoryBookmarks.sorted { $0.url.pathComponents.count < $1.url.pathComponents.count }
        for item in candidates {
            guard DocumentPaths.relativeComponents(of: canonical, under: item.url) != nil,
                  let grant = await resolveDirectoryBookmark(item),
                  DocumentPaths.relativeComponents(of: canonical, under: grant.root) != nil else { continue }
            return grant
        }
        return nil
    }

    private func visibleLibraryChildren(at url: URL, granted: DocumentPaths.Directory) async throws -> [LibraryNode] {
        try await files.libraryChildren(in: url, granted: granted).filter { !isRecoveryPath($0.url, in: granted) }
    }

    private func libraryRoot(_ grant: DocumentPaths.Directory) async -> LibraryNode {
        let root = LibraryNode(url: grant.root, name: grant.root.lastPathComponent, isDirectory: true)
        return await populatedLibraryNode(root, granted: grant)
    }

    private func populatedLibraryNode(
        _ node: LibraryNode, granted: DocumentPaths.Directory
    ) async -> LibraryNode {
        var node = node
        guard let children = try? await visibleLibraryChildren(at: node.url, granted: granted) else { return node }
        node.children = []
        for child in children {
            if child.isDirectory, expandedLibraryPaths.contains(child.url.path) {
                let expanded = await populatedLibraryNode(child, granted: granted)
                node.children?.append(expanded)
            } else {
                node.children?.append(child)
            }
        }
        return node
    }

    private func isRecoveryPath(_ url: URL, in grant: DocumentPaths.Directory) -> Bool {
        guard grant.lease.url.standardizedFileURL.path == documentsDirectory.standardizedFileURL.path else {
            return false
        }
        let components = DocumentPaths.relativeComponents(of: url, under: grant.root)
            ?? DocumentPaths.relativeComponents(of: url, under: grant.lease.url)
        return components?.first?.caseInsensitiveCompare("Recovered") == .orderedSame
    }

    private func createLibraryItem(named name: String, in directory: URL?, isDirectory: Bool) async throws -> URL {
        guard !mutatingLibrary else { throw ReaderError.savePaused }
        let parent = directory ?? documentsDirectory
        guard let grant = await libraryGrant(at: parent), !isRecoveryPath(parent, in: grant) else {
            throw ReaderError.directoryAccessRequired
        }
        if isDirectory, isRecoveryPath(parent.appendingPathComponent(
            name.trimmingCharacters(in: .whitespacesAndNewlines)
        ), in: grant) { throw ReaderError.invalidItemName }
        guard !mutatingLibrary else { throw ReaderError.savePaused }
        let created = try await files.createLibraryItem(named: name, in: parent, isDirectory: isDirectory, granted: grant)
        await refreshLibrary()
        return created
    }

    private func withLibraryMutation(
        at url: URL, _ operation: (URL, DocumentPaths.Directory, Session?, [String]?) async throws -> Void
    ) async throws {
        guard !mutatingLibrary, flushTask == nil, backgroundSaveTask == nil,
              session?.resolvingConflict != true else { throw ReaderError.savePaused }
        mutatingLibrary = true
        defer { mutatingLibrary = false }
        guard let grant = await libraryGrant(at: url) else { throw ReaderError.directoryAccessRequired }
        let source = try await files.libraryURL(for: url, granted: grant)
        guard source.path != grant.root.path, !isRecoveryPath(source, in: grant),
              !directoryBookmarks.contains(where: { $0.url.path == source.path }) else {
            throw ReaderError.forbiddenPath
        }
        if let session, !session.deleted {
            try await beginWriting(in: session)
            defer { finishWriting(in: session) }
            let current = await files.canonicalURL(for: session.lease.url)
            guard let path = DocumentPaths.relativeComponents(of: current, under: source) else {
                try await operation(source, grant, nil, nil)
                return
            }
            session.mutatingPath = true
            defer { session.mutatingPath = false }
            let generation = session.pageGeneration
            do {
                try await prepareEditor(in: session, generation: generation)
                try await operation(source, grant, session, path)
            } catch {
                await resumeEditor(in: session, generation: generation)
                queueChange(.content, for: session)
                throw error
            }
            await resumeEditor(in: session, generation: generation)
            return
        }
        try await operation(source, grant, nil, nil)
    }

    private func updateLibraryReferences(
        from source: URL, to destination: URL?, granted: DocumentPaths.Directory
    ) async {
        defer { withExtendedLifetime(granted) {} }
        func movedURL(_ components: [String]) -> URL? {
            destination.map { base in components.reduce(base) { $0.appendingPathComponent($1) } }
        }

        expandedLibraryPaths = Set(expandedLibraryPaths.compactMap { path in
            guard let components = DocumentPaths.relativeComponents(of: URL(fileURLWithPath: path), under: source)
            else { return path }
            return movedURL(components)?.path
        })

        for item in directoryBookmarks {
            guard let components = DocumentPaths.relativeComponents(of: item.url, under: source) else { continue }
            let moved = movedURL(components)
            let bookmark = if let moved { try? await files.bookmark(for: SecurityScopeLease(moved)) } else { nil as Data? }
            guard let index = directoryBookmarks.firstIndex(where: { $0.bookmark == item.bookmark }) else { continue }
            if let moved {
                directoryBookmarks[index] = DirectoryBookmark(url: moved, bookmark: bookmark ?? item.bookmark)
            } else {
                directoryBookmarks.remove(at: index)
            }
        }
        persist(directoryBookmarks, forKey: Keys.directoryBookmarks)

        for recent in recents {
            guard let previous = recent.fileURL ?? recent.containerRelativePath.map({ container.appendingPathComponent($0) })
            else { continue }
            let canonical = await files.canonicalURL(for: previous)
            guard let components = DocumentPaths.relativeComponents(of: canonical, under: source),
                  let index = recents.firstIndex(where: { $0.id == recent.id }) else { continue }
            guard let moved = movedURL(components) else {
                recents.remove(at: index)
                continue
            }
            let relative = await containerPath(for: moved)
            let bookmark = relative == nil ? try? await files.bookmark(for: SecurityScopeLease(moved)) : nil
            guard let currentIndex = recents.firstIndex(where: { $0.id == recent.id }) else { continue }
            recents[currentIndex] = RecentDocument(
                id: recent.id, fileName: moved.lastPathComponent, relativePath: "", openedAt: recent.openedAt,
                bookmark: bookmark, fileURL: moved, containerRelativePath: relative
            )
        }
        persist(recents, forKey: Keys.recents)
    }

    func resolveConflict(useDisk: Bool, currentText: String, expectedConflictVersion: Int? = nil) async {
        guard let session, let external = session.pendingDisk, !session.resolvingConflict,
              !mutatingLibrary, flushTask == nil, backgroundSaveTask == nil else { return }
        if let expectedConflictVersion, expectedConflictVersion != session.conflictVersion { return }
        let generation = session.pageGeneration
        let conflictVersion = session.conflictVersion
        session.resolvingConflict = true
        defer { session.resolvingConflict = false }
        do {
            try await prepareEditor(in: session, generation: generation)
            try await beginWriting(in: session)
            defer { finishWriting(in: session) }
            guard session.conflictVersion == conflictVersion else { throw ReaderError.savePaused }
            if generation == nil {
                setDraft(currentText, dirty: !currentText.utf8.elementsEqual(session.snapshot.text.utf8), in: session)
            }
            try await recoverCurrentDraft(in: session)
            try checkPage(generation, in: session)
            let saved: DocumentCodec.Snapshot
            if useDisk {
                saved = try await files.read(session.lease)
                if saved.digest != external.digest {
                    await enterConflict(saved, in: session)
                    await resumeEditor(in: session, generation: generation)
                    return
                }
            } else {
                let text = session.draft ?? session.snapshot.text
                switch try await files.save(
                    text, matching: external, to: session.lease, presenter: presenter,
                    backupReplacement: true, draftFormat: session.snapshot
                ) {
                case let .saved(result):
                    saved = result
                    session.pendingDisk = saved
                case let .conflict(disk, recovery):
                    session.recovery = (text, recovery)
                    await enterConflict(disk, in: session)
                    await resumeEditor(in: session, generation: generation)
                    return
                }
            }

            try checkPage(generation, in: session)
            if generation != nil {
                guard await applyDisk(saved, event: "load-document", in: session) else {
                    throw ReaderError.syncUnconfirmed
                }
            } else {
                session.snapshot = saved
                session.revision += 1
                setDraft(nil, dirty: false, in: session, publishChange: false)
            }
            session.pendingDisk = nil
            session.pendingSync = nil
            publish(session)
        } catch {
            if self.session === session {
                session.conflictVersion += 1
                publish(session)
                errorMessage = error.localizedDescription
            }
        }
        await resumeEditor(in: session, generation: generation)
    }

    func attachEditor() -> UUID? {
        guard let session else { return nil }
        let id = UUID()
        session.bridgeID = id
        session.pageGeneration = nil
        return id
    }

    func acceptsEditor(_ id: UUID) -> Bool { session?.bridgeID == id }

    func handleBridgeInvoke(method: String, body: [String: Any]) async throws -> Any {
        switch method {
        case "getBootstrap":
            guard let session else { throw ReaderError.staleDocument }
            if session.mutatingPath {
                await waitForWriting(in: session)
                guard self.session === session else { throw ReaderError.staleDocument }
            }
            pageGeneration += 1
            let generation = pageGeneration
            session.pageGeneration = generation
            session.draftSequence = -1
            session.applyingDisk = false
            session.deferredDraft = nil
            if session.saving {
                // The old page may have undone to the old baseline during the save.
                // Keep its last text until the write reconciles against that buffer.
                await waitForWriting(in: session)
                try checkPage(generation, in: session)
            }
            session.pageText = nil
            var payload = documentPayload(session)
            // A WebContent reload should rehydrate the latest native draft.
            payload["text"] = session.draft ?? session.snapshot.text
            payload["theme"] = theme.rawValue
            payload["fontSize"] = fontSize.rawValue
            payload["colorScheme"] = UITraitCollection.current.userInterfaceStyle == .dark ? "dark" : "light"
            payload["keyboardBarEnabled"] = keyboardBarEnabled
            if session.dirty { payload["savedText"] = session.snapshot.text }
            if session.pendingDisk != nil { payload["hasExternalConflict"] = true }
            return payload
        case "saveDocument":
            let session = try bridgeSession(body)
            guard let text = body["text"] as? String, let revision = bridgeInteger(body["revision"]),
                  let generation = bridgeInteger(body["pageGeneration"]), let seq = bridgeInteger(body["seq"]) else {
                throw ReaderError.invalidBridgeMessage
            }
            do {
                let savedRevision = try await saveDraft(text, revision: revision, in: session, generation: generation, seq: seq)
                return ["revision": savedRevision, "savedAt": Date().timeIntervalSince1970 * 1000] as [String: Any]
            } catch {
                if !(error is ReaderError) || (error as? ReaderError) == .saveVerificationFailed {
                    errorMessage = error.localizedDescription
                }
                throw error
            }
        case "requestParentDirectoryAccess":
            let session = try bridgeSession(body)
            if session.directory != nil { return ["granted": true] }
            let granted = await requestParentDirectory?(session.parent) ?? false
            return ["granted": granted && self.session === session && session.directory != nil]
        case "readTextFile":
            let session = try bridgeSession(body)
            guard let path = body["path"] as? String else { throw ReaderError.invalidBridgeMessage }
            let ext = (path as NSString).pathExtension.lowercased()
            guard ["md", "markdown", "mdown", "mkd", "txt"].contains(ext) else { throw ReaderError.forbiddenPath }
            let data = try await readResource(path: path, in: session, limit: CoordinatedFileService.maxDocumentBytes)
            return ["text": try DocumentCodec.decode(data).text]
        case "getPreference":
            switch body["key"] as? String {
            case "theme": return ["value": theme.rawValue]
            case "fontSize": return ["value": fontSize.rawValue]
            case "keyboardBarEnabled": return ["value": keyboardBarEnabled]
            default: throw ReaderError.invalidBridgeMessage
            }
        case "setPreference":
            switch body["key"] as? String {
            case "theme":
                guard let raw = body["value"] as? String, let value = ReaderTheme(rawValue: raw) else {
                    throw ReaderError.invalidBridgeMessage
                }
                theme = value
            case "fontSize":
                guard let raw = body["value"] as? Int, let value = ReaderFontSize(rawValue: raw) else {
                    throw ReaderError.invalidBridgeMessage
                }
                fontSize = value
            case "keyboardBarEnabled":
                guard let value = body["value"] as? Bool else { throw ReaderError.invalidBridgeMessage }
                keyboardBarEnabled = value
            default: throw ReaderError.invalidBridgeMessage
            }
            return ["ok": true]
        default:
            throw ReaderError.invalidBridgeMessage
        }
    }

    func handleBridgeNotify(method: String, body: [String: Any]) throws {
        let session = try bridgeSession(body)
        switch method {
        case "dirtyChanged": try updateDraft(from: body, in: session)
        case "rendererReady": queueChange(.content, for: session)
        default: break
        }
    }

    func readImage(path: String, documentID: UUID) async throws -> Data {
        guard let session, session.id == documentID else { throw ReaderError.staleDocument }
        let data = try await readResource(path: path, in: session, limit: CoordinatedFileService.maxImageBytes)
        guard self.session === session else { throw ReaderError.staleDocument }
        return data
    }

    private func beginNavigation() -> UUID {
        navigationID = UUID()
        return navigationID
    }

    private func open(_ lease: SecurityScopeLease, recentID: UUID? = nil, request: UUID) async throws {
        guard !mutatingLibrary else { throw ReaderError.savePaused }
        let sameFile = session?.lease.url.standardizedFileURL == lease.url.standardizedFileURL
        let directory = try await directoryAccess(for: lease.url.deletingLastPathComponent())
        let snapshot = sameFile ? nil : try await files.read(lease)
        let relative = await containerPath(for: lease.url)
        let bookmark = relative == nil ? try? await files.bookmark(for: lease) : nil
        guard navigationID == request else { return }
        guard await flushAndCloseCurrent(), navigationID == request else { return }
        let currentSnapshot: DocumentCodec.Snapshot
        if let snapshot { currentSnapshot = snapshot } else { currentSnapshot = try await files.read(lease) }
        guard navigationID == request, !mutatingLibrary else { return }
        removePresenter()
        let id = recentID ?? recents.first(where: { $0.fileURL == lease.url })?.id ?? UUID()
        let next = Session(recentID: id, lease: lease, snapshot: currentSnapshot, directory: directory)
        session = next
        if relative != nil || bookmark != nil || directory != nil {
            touchRecent(url: lease.url, id: id, bookmark: bookmark, containerRelativePath: relative)
        }
        installPresenter(for: next)
        publish(next)
        queueChange(.content, for: next)
    }

    private func directoryAccess(for parent: URL) async throws -> DocumentPaths.Directory? {
        if await isLocal(parent) { return try await files.directory(for: SecurityScopeLease(parent)) }
        return await libraryGrant(at: parent)
    }

    private func readResource(path: String, in session: Session, limit: Int) async throws -> Data {
        // Ignore traversal attempts without prompting for broader permissions.
        guard !(try DocumentPaths.components(of: path)).isEmpty else { throw ReaderError.forbiddenPath }
        guard let grant = session.directory else {
            session.needsDirectoryAccess = true
            publish(session)
            throw ReaderError.directoryAccessRequired
        }
        return try await files.readResource(path, relativeTo: session.parent, granted: grant, limit: limit)
    }

    private func saveDraft(
        _ text: String, revision: Int, in session: Session, generation: Int? = nil, seq: Int? = nil
    ) async throws -> Int {
        try await beginWriting(in: session)
        defer { finishWriting(in: session) }
        guard revision == session.revision else { throw ReaderError.staleDocument }
        if let generation, let seq {
            try checkPage(generation, in: session)
            try acceptDraft(text, seq: seq, in: session)
        } else if session.draft == nil {
            setDraft(text, dirty: !text.utf8.elementsEqual(session.snapshot.text.utf8), in: session)
        }
        guard !session.deleted else { throw ReaderError.fileDeleted }
        guard session.pendingDisk == nil, session.pendingSync == nil else { throw ReaderError.savePaused }
        session.saving = true
        let revision = try await writeDraft(text, in: session)
        if let generation { try checkPage(generation, in: session) }
        return revision
    }

    private func writeDraft(_ text: String, in session: Session) async throws -> Int {
        switch try await files.save(text, matching: session.snapshot, to: session.lease, presenter: presenter) {
        case let .saved(snapshot):
            guard self.session === session else { throw ReaderError.staleDocument }
            if session.snapshot.digest != snapshot.digest { session.revision += 1 }
            session.snapshot = snapshot
            let latest = session.pageText ?? session.draft ?? text
            setDraft(latest, dirty: !latest.utf8.elementsEqual(snapshot.text.utf8), in: session)
            publish(session)
            return session.revision
        case let .conflict(disk, recovery):
            session.recovery = (text, recovery)
            await enterConflict(disk, in: session)
            throw ReaderError.savePaused
        }
    }

    private func waitForWriting(in session: Session) async {
        while session.writing {
            await withCheckedContinuation { session.writeWaiters.append($0) }
        }
    }

    private func beginWriting(in session: Session) async throws {
        while self.session === session {
            try Task.checkCancellation()
            if let refreshTask = session.refreshTask {
                await refreshTask.value
            } else if session.writing {
                await waitForWriting(in: session)
            } else {
                session.writing = true
                return
            }
        }
        throw ReaderError.staleDocument
    }

    private func finishWriting(in session: Session) {
        session.writing = false
        session.saving = false
        let waiters = session.writeWaiters
        session.writeWaiters.removeAll()
        for waiter in waiters { waiter.resume() }
        processChanges(for: session)
    }

    private func installPresenter(for session: Session) {
        guard !background, !session.deleted, presenter == nil else { return }
        let id = session.id
        let presenterID = UUID()
        self.presenterID = presenterID
        let presenter = DocumentFilePresenter(url: session.lease.url) { [weak self] change in
            Task { @MainActor [weak self] in
                guard let self, self.presenterID == presenterID, let session = self.session, session.id == id else { return }
                self.queueChange(change, for: session)
            }
        }
        self.presenter = presenter
        NSFileCoordinator.addFilePresenter(presenter)
    }

    private func removePresenter() {
        guard let presenter else { return }
        NSFileCoordinator.removeFilePresenter(presenter)
        self.presenter = nil
        presenterID = nil
    }

    private func queueChange(_ change: DocumentFilePresenter.Change, for session: Session) {
        if case .content = change, case .content? = session.changes.last { return }
        session.changes.append(change)
        processChanges(for: session)
    }

    private func processChanges(for session: Session) {
        guard self.session === session, !session.writing, session.refreshTask == nil, !session.changes.isEmpty else { return }
        session.refreshTask = Task { [weak self] in
            guard let self else { return }
            while self.session === session, !session.changes.isEmpty {
                let change = session.changes.removeFirst()
                do {
                    try await refresh(change, in: session)
                } catch {
                    if self.session === session { errorMessage = error.localizedDescription }
                }
            }
            session.refreshTask = nil
        }
    }

    private func refresh(_ change: DocumentFilePresenter.Change, in session: Session) async throws {
        switch change {
        case .content, .deleted:
            break
        case let .moved(url):
            let directory = try await directoryAccess(for: url.deletingLastPathComponent())
            guard self.session === session else { return }
            let lease = SecurityScopeLease(url)
            let relative = await containerPath(for: url)
            let bookmark = relative == nil ? try? await files.bookmark(for: lease) : nil
            guard self.session === session else { return }
            session.lease = lease
            session.directory = directory
            session.needsDirectoryAccess = false
            session.deleted = false
            if relative != nil || bookmark != nil || directory != nil {
                touchRecent(url: url, id: session.recentID, bookmark: bookmark, containerRelativePath: relative)
            }
            publish(session)
        }

        let disk: DocumentCodec.Snapshot
        do {
            // Atomic replacement can present as a deletion of the previous inode.
            // Coordinate a fresh read before deciding the document is gone.
            disk = try await files.read(session.lease)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            guard self.session === session else { return }
            session.deleted = true
            await captureLatest(for: session)
            try await recoverCurrentDraft(in: session)
            guard self.session === session else { return }
            publish(session)
            let suffix = session.recovery.map { " 草稿已备份到 \($0.url.path)" } ?? ""
            errorMessage = ReaderError.fileDeleted.localizedDescription + suffix
            return
        }
        guard self.session === session else { return }
        session.deleted = false
        publish(session)
        if let pending = session.pendingDisk, disk.digest == pending.digest { return }
        if session.pendingDisk == nil, session.pendingSync == nil,
           disk.digest == session.snapshot.digest { return }
        await captureLatest(for: session)
        guard self.session === session else { return }
        if session.dirty || session.pendingDisk != nil {
            await enterConflict(disk, in: session)
            return
        }
        session.pendingSync = disk
        if await applyDisk(disk, event: "external-change", in: session) {
            session.pendingSync = nil
            publish(session)
        } else if session.dirty {
            await enterConflict(disk, in: session)
        }
    }

    private func applyDisk(_ disk: DocumentCodec.Snapshot, event: String, in session: Session) async -> Bool {
        guard let generation = session.pageGeneration, let onBridgeEvent, session.draftSequence >= 0 else { return false }
        let seq = session.draftSequence
        let revision = session.revision + 1
        var payload = documentPayload(session)
        payload["text"] = disk.text
        payload["expectedSeq"] = seq
        payload["revision"] = revision
        session.applyingDisk = true
        defer {
            session.applyingDisk = false
            session.deferredDraft = nil
        }
        let result: [String: Any]?
        do {
            result = try await onBridgeEvent(event, payload)
        } catch {
            NSLog("ColaMD editor synchronization failed: %@", error.localizedDescription)
            result = nil
        }
        guard self.session === session, session.pageGeneration == generation else { return false }
        let deferred = session.deferredDraft
        session.applyingDisk = false
        guard let result, (try? bridgeSession(result)) === session,
              bridgeInteger(result["revision"]) == revision, bridgeBoolean(result["applied"]) == true,
              event != "load-document" || (bridgeInteger(result["seq"]) ?? -1) > seq else {
            if let result { try? updateDraft(from: result, in: session, publishChange: false) }
            if let deferred { try? updateDraft(from: deferred, in: session, publishChange: false) }
            return false
        }
        session.snapshot = disk
        session.revision = revision
        session.draftSequence = max(seq, bridgeInteger(result["seq"]) ?? seq)
        session.pageText = disk.text
        setDraft(nil, dirty: false, in: session, publishChange: false)
        if let deferred { try? updateDraft(from: deferred, in: session, publishChange: false) }
        return true
    }

    private func enterConflict(_ disk: DocumentCodec.Snapshot, in session: Session) async {
        guard self.session === session else { return }
        session.pendingDisk = disk
        session.pendingSync = nil
        session.conflictVersion += 1
        do {
            await captureLatest(for: session)
            try await recoverCurrentDraft(in: session)
            let latest = try await onBridgeEvent?("external-conflict", [
                "docId": session.id.uuidString, "diskText": disk.text, "revision": session.revision,
                "pageGeneration": session.pageGeneration as Any? ?? NSNull(),
                "recoveryPath": session.recovery?.url.path as Any? ?? NSNull()
            ])
            if let latest {
                try updateDraft(from: latest, in: session, publishChange: false)
                try await recoverCurrentDraft(in: session)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        publish(session)
    }

    private func recoverCurrentDraft(in session: Session) async throws {
        while self.session === session, session.dirty {
            guard let draft = session.draft else { throw ReaderError.draftUnavailable }
            // 不仅比对内存记录，还要核实磁盘上的恢复稿真实存在且字节一致（用户可能在「文件」App 里移走或改写了它）
            if let recovery = session.recovery,
               recovery.text.utf8.elementsEqual(draft.utf8),
               (try? await files.recoveryMatches(recovery.url, text: draft)) == true,
               session.draft?.utf8.elementsEqual(draft.utf8) == true {
                return
            }
            session.recovery = nil
            let url = try await files.recover(draft, matching: session.snapshot, fileName: session.fileName)
            session.recovery = (draft, url)
        }
    }

    /// 原件被删除或只读导致无法保存时，用户导出副本后可显式关闭原稿；若有后续新输入则拒绝丢弃。
    func discardSessionAfterExport(confirmedText: String) -> Bool {
        guard !mutatingLibrary else { return false }
        guard let session else { return true }
        let current = session.draft ?? session.snapshot.text
        guard current == confirmedText else {
            errorMessage = "导出后又有新的修改，已保留在当前页。"
            return false
        }
        removePresenter()
        self.session = nil
        document = nil
        return true
    }

    private func prepareEditor(in session: Session, generation: Int?) async throws {
        try Task.checkCancellation()
        try checkPage(generation, in: session)
        guard generation != nil || session.bridgeID != nil else { return }
        guard let generation, let onBridgeEvent else { return }
        do {
            guard let state = try await onBridgeEvent("mobile-command", ["id": "prepareToLeave", "pageGeneration": generation]) else {
                throw ReaderError.draftUnavailable
            }
            try checkPage(generation, in: session)
            try updateDraft(from: state, in: session)
        } catch {
            // 仅当页面尚未完成握手且从未产生过任何本地草稿/修改时（刚打开或新建就秒退），取稿失败才可安全忽略
            if session.bridgeID == nil && session.draft == nil && !session.dirty { return }
            throw error
        }
    }

    private func resumeEditor(in session: Session, generation: Int?) async {
        guard self.session === session, let generation, session.pageGeneration == generation else { return }
        do {
            var payload: [String: Any] = ["id": "resumeEditing", "pageGeneration": generation]
            if session.pendingDisk == nil {
                payload["revision"] = session.revision
                payload["savedText"] = session.snapshot.text
            }
            _ = try await onBridgeEvent?("mobile-command", payload)
        } catch {
            NSLog("ColaMD could not resume editor input: %@", error.localizedDescription)
        }
    }

    private func captureLatest(for session: Session) async {
        guard let generation = session.pageGeneration else { return }
        do {
            if let state = try await onBridgeEvent?("mobile-command", ["id": "captureDraft", "pageGeneration": generation]) {
                try checkPage(generation, in: session)
                try updateDraft(from: state, in: session, publishChange: false)
            }
        } catch {
            NSLog("ColaMD could not capture the editor draft: %@", error.localizedDescription)
        }
    }

    private func updateDraft(from body: [String: Any], in session: Session, publishChange: Bool = true) throws {
        guard try bridgeSession(body) === session else { throw ReaderError.staleDocument }
        guard let seq = bridgeInteger(body["seq"]), let text = body["text"] as? String,
              bridgeBoolean(body["dirty"]) != nil else { throw ReaderError.invalidBridgeMessage }
        if session.applyingDisk {
            let lastSeq = bridgeInteger(session.deferredDraft?["seq"]) ?? session.draftSequence
            guard seq >= lastSeq else { throw ReaderError.staleSequence }
            session.deferredDraft = body
            return
        }
        if let pending = session.pendingSync, bridgeBoolean(body["dirty"]) == false,
           text.utf8.elementsEqual(pending.text.utf8),
           !text.utf8.elementsEqual(session.snapshot.text.utf8) {
            // Programmatic text can arrive before or just after a missing receipt.
            // Only an acknowledged application may establish this saved baseline.
            return
        }
        try acceptDraft(text, seq: seq, in: session, publishChange: publishChange)
    }

    private func acceptDraft(_ text: String, seq: Int, in session: Session, publishChange: Bool = true) throws {
        guard seq >= session.draftSequence,
              seq > session.draftSequence || session.pageText?.utf8.elementsEqual(text.utf8) == true else {
            throw ReaderError.staleSequence
        }
        session.draftSequence = seq
        session.pageText = text
        setDraft(text, dirty: !text.utf8.elementsEqual(session.snapshot.text.utf8), in: session, publishChange: publishChange)
    }

    private func bridgeBoolean(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }

    private func bridgeInteger(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID(),
              let integer = value as? Int, integer >= 0, integer <= 9_007_199_254_740_991 else { return nil }
        return integer
    }

    private func checkPage(_ generation: Int?, in session: Session) throws {
        guard self.session === session, session.pageGeneration == generation else { throw ReaderError.stalePage }
    }

    private func setDraft(_ text: String?, dirty: Bool, in session: Session, publishChange: Bool = true) {
        session.dirty = dirty
        session.draft = dirty ? text ?? session.draft : nil
        if publishChange { publish(session) }
    }

    private func bridgeSession(_ body: [String: Any]) throws -> Session {
        guard let session, let text = body["docId"] as? String, UUID(uuidString: text) == session.id else {
            throw ReaderError.staleDocument
        }
        guard let generation = bridgeInteger(body["pageGeneration"]), generation == session.pageGeneration else {
            throw ReaderError.stalePage
        }
        return session
    }

    private func publish(_ session: Session) {
        guard self.session === session else { return }
        let updated = OpenedDocument(
            id: session.id, fileURL: session.lease.url, fileName: session.fileName,
            text: session.draft ?? session.snapshot.text, revision: session.revision,
            isDirty: session.dirty, isDeleted: session.deleted, hasExternalConflict: session.pendingDisk != nil,
            conflictVersion: session.conflictVersion,
            needsDirectoryAccess: session.needsDirectoryAccess, directoryURL: session.parent
        )
        if document != updated || document?.text.utf8.elementsEqual(updated.text.utf8) != true {
            document = updated
        }
    }

    private func documentPayload(_ session: Session) -> [String: Any] {
        [
            "docId": session.id.uuidString, "fileName": session.fileName,
            "text": session.snapshot.text, "revision": session.revision,
            "pageGeneration": session.pageGeneration as Any? ?? NSNull()
        ]
    }

    private func isLocal(_ url: URL) async -> Bool {
        await files.contains(url, in: container)
    }

    private func containerPath(for url: URL) async -> String? {
        await files.canonicalRelativePath(of: url, under: container)?.joined(separator: "/")
    }

    private func touchRecent(
        url: URL, id: UUID, bookmark: Data?, containerRelativePath relative: String?, asMostRecent: Bool = true
    ) {
        let item = RecentDocument(
            id: id, fileName: url.lastPathComponent, relativePath: "",
            openedAt: asMostRecent ? .now : .distantPast, bookmark: bookmark, fileURL: url,
            containerRelativePath: relative
        )
        recents.removeAll {
            $0.id == item.id || $0.fileURL == url || (relative != nil && $0.containerRelativePath == relative)
        }
        recents.insert(item, at: asMostRecent ? 0 : recents.count)
        recents = Array(recents.prefix(12))
        persist(recents, forKey: Keys.recents)
    }

    private func persist<T: Encodable>(_ value: T, forKey key: String) {
        if let data = try? JSONEncoder().encode(value) { defaults.set(data, forKey: key) }
    }

    private static func decode<T: Decodable>(_ type: T.Type, defaults: UserDefaults, key: String) -> T? {
        defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(type, from: $0) }
    }
}

enum ReaderError: LocalizedError, Equatable {
    case documentTooLarge
    case unsupportedEncoding
    case forbiddenPath
    case directoryAccessRequired
    case downloadTimeout
    case invalidBridgeMessage
    case staleDocument
    case stalePage
    case staleSequence
    case syncUnconfirmed
    case saveVerificationFailed
    case savePaused
    case draftUnavailable
    case fileDeleted
    case invalidItemName

    var errorDescription: String? {
        switch self {
        case .documentTooLarge: "文件超过大小限制。"
        case .unsupportedEncoding: "此文件不是可识别的 UTF-8 或 UTF-16 文档。"
        case .forbiddenPath: "该路径超出允许访问的文件范围。"
        case .directoryAccessRequired: "请授权文档所在的文件夹，以读取同目录资源。"
        case .downloadTimeout: "文件尚未从 iCloud 下载，请稍后重试。"
        case .invalidBridgeMessage: "编辑器请求无效。"
        case .staleDocument: "文档或修订已更换，请重试。"
        case .stalePage: "编辑页面已经重建，请在当前页面重试。"
        case .staleSequence: "编辑器文本已更新，请重试。"
        case .syncUnconfirmed: "编辑器尚未确认磁盘版本，请重试。"
        case .saveVerificationFailed: "无法核对原文件中的最新文本，请重试或导出副本。"
        case .savePaused: "正在处理另一次写入或外部变更，已暂停保存。"
        case .draftUnavailable: "暂时无法备份未保存草稿，请保留编辑器并重试。"
        case .fileDeleted: "原文件已被移除。"
        case .invalidItemName: "请输入有效的文件夹名称或 Markdown、纯文本文件名。"
        }
    }
}
