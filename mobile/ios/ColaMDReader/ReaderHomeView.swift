import SwiftUI
import UniformTypeIdentifiers

/// The app's root: the library, and the editor once a document is open.
///
/// iPhone: one at a time (library, or the editor full screen).
/// iPad: a split view, the library as the sidebar and the editor as the detail.
struct ReaderHomeView: View {
    @EnvironmentObject private var store: DocumentStore
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.colorScheme) private var systemScheme
    @State private var isImporterPresented = false
    /// iPad starts with the library showing, portrait included (`.automatic` hides it
    /// there and leaves an empty page with a lone sidebar button).
    @State private var columnVisibility: NavigationSplitViewVisibility = .all
    @State private var isExporting = false
    @State private var exportedDraftText: String?
    @State private var exportFile = MarkdownExportFile(text: "")
    @State private var exportName = "未命名"

    private var homePalette: ThemePalette { ThemePalette.home(store.theme, system: systemScheme) }

    var body: some View {
        Group {
            if sizeClass == .regular {
                splitLayout
            } else {
                compactLayout
            }
        }
        .fileImporter(
            isPresented: $isImporterPresented,
            allowedContentTypes: Self.openableTypes,
            allowsMultipleSelection: false
        ) { result in
            switch result {
            case .success(let urls):
                Task { await store.leaveThenOpen(urls) }
            case .failure(let error):
                store.errorMessage = error.localizedDescription
            }
        }
        // Save failures land here too (leaving, switching, importing). The document is
        // still open in that case, so the alert offers a copy of what is on screen.
        .alert("出了点问题", isPresented: errorBinding) {
            if store.document != nil {
                Button("导出副本") { prepareExport() }
                    .accessibilityIdentifier("alert.exportCopy")
            }
            Button("好", role: .cancel) {}
        } message: {
            Text(store.errorMessage ?? "")
        }
        .fileExporter(
            isPresented: $isExporting,
            document: exportFile,
            contentType: MarkdownExportFile.contentType,
            defaultFilename: exportName
        ) { result in
            switch result {
            case .success:
                if store.document != nil { exportedDraftText = exportFile.text }
            case .failure(let error):
                store.errorMessage = error.localizedDescription
            }
        }
        .alert("副本已导出", isPresented: Binding(
            get: { exportedDraftText != nil },
            set: { if !$0 { exportedDraftText = nil } }
        )) {
            Button("关闭原稿") {
                if let text = exportedDraftText { _ = store.discardSessionAfterExport(confirmedText: text) }
                exportedDraftText = nil
            }
            Button("继续编辑", role: .cancel) { exportedDraftText = nil }
        } message: {
            Text("原件暂时无法写入。可以关闭原稿（保留刚导出的副本），或返回继续编辑。")
        }
    }

    private func prepareExport() {
        guard let document = store.document else { return }
        exportFile = MarkdownExportFile(text: document.text)
        exportName = MarkdownExportFile.copyName(for: document.fileName)
        isExporting = true
    }

    // MARK: Layouts

    private var compactLayout: some View {
        ZStack {
            if let document = store.document {
                // Keyed by document: a new document gets a fresh canvas controller, so the
                // mode, find bar and outline of the previous one never carry over.
                EditorScreen(document: document, showsBackButton: true)
                    .id(document.id)
                    .transition(.move(edge: .trailing))
            } else {
                LibraryView(onOpen: { isImporterPresented = true })
                    .environment(\.palette, homePalette)
                    .transition(.move(edge: .leading))
            }
        }
        .animation(.easeOut(duration: 0.22), value: store.document?.id)
    }

    private var splitLayout: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            LibraryView(onOpen: { isImporterPresented = true }, isSidebar: true)
                .environment(\.palette, homePalette)
                .toolbar(.hidden, for: .navigationBar)
                .navigationSplitViewColumnWidth(min: 260, ideal: 300, max: 360)
        } detail: {
            if let document = store.document {
                EditorScreen(document: document, showsBackButton: false)
                    .id(document.id)
            } else {
                EmptyDetail(onOpen: { isImporterPresented = true })
                    .environment(\.palette, homePalette)
            }
        }
        .navigationSplitViewStyle(.balanced)
        .tint(homePalette.ink)
    }

    private var errorBinding: Binding<Bool> {
        Binding(get: { store.errorMessage != nil }, set: { if !$0 { store.errorMessage = nil } })
    }

    static let openableTypes: [UTType] = {
        var types: [UTType] = []
        if let markdown = UTType("net.daringfireball.markdown") { types.append(markdown) }
        for ext in ["md", "markdown", "mdown", "mkd"] {
            if let type = UTType(filenameExtension: ext), !types.contains(type) { types.append(type) }
        }
        types.append(.plainText)
        return types
    }()
}

// MARK: - Library

/// Warm paper, a title, 最近 / 文件夹, and one clear primary action at the bottom.
///
/// The bottom is not a toolbar: 「新建文档」 is a solid 陶土红 pill in the thumb's
/// reach, 「打开文件」 a quiet secondary pill beside it, both floating on the paper
/// with the list fading out underneath (design.md: 内容优先，控件低调；强调色只给主动作).
struct LibraryView: View {
    @EnvironmentObject private var store: DocumentStore
    @Environment(\.palette) private var palette
    let onOpen: () -> Void
    var isSidebar = false
    @State private var isPrivacyShown = false
    @SceneStorage("home.libraryTab") private var tab: LibraryTab = .recents

    enum LibraryTab: String, CaseIterable, Identifiable {
        case recents, folders
        var id: String { rawValue }
        var title: String { self == .recents ? "最近" : "文件夹" }
    }

    var body: some View {
        ZStack {
            palette.paper.ignoresSafeArea()

            GeometryReader { geometry in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        header
                        LibraryTabPicker(selection: $tab)
                            .padding(.top, 22)
                            .padding(.bottom, 14)
                        switch tab {
                        case .recents:
                            if store.recents.isEmpty {
                                emptyLibrary(height: geometry.size.height)
                            } else {
                                recentDocuments
                            }
                        case .folders:
                            LibraryTreeView()
                        }
                    }
                    .frame(maxWidth: 680, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 20)
                    // Room for the floating actions, so the last card can scroll above them.
                    .padding(.bottom, 110)
                }
            }
        }
        .overlay(alignment: .bottom) { actionBar }
        .preferredColorScheme(store.theme == .system ? nil : palette.colorScheme)
        .sheet(isPresented: $isPrivacyShown) {
            PrivacyPolicyView().environment(\.palette, palette)
        }
    }

    private var header: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 10) {
                Text("ColaMD")
                    .font(.system(size: isSidebar ? 28 : 34, weight: .bold))
                    .foregroundStyle(palette.ink)
                Capsule()
                    .fill(ThemePalette.brand)
                    .frame(width: 34, height: 3)
            }
            Spacer(minLength: 8)
            settingsMenu
        }
        .padding(.top, isSidebar ? 12 : 20)
    }

    /// 「设置」: the same appearance switches as the editor, plus the privacy page.
    private var settingsMenu: some View {
        Menu {
            Picker(selection: $store.theme) {
                ForEach(ReaderTheme.allCases) { theme in Text(theme.label).tag(theme) }
            } label: { Label("主题", systemImage: "paintpalette") }
            .pickerStyle(.menu)

            Picker(selection: $store.fontSize) {
                ForEach(ReaderFontSize.allCases) { size in Text(size.label).tag(size) }
            } label: { Label("字号", systemImage: "textformat.size") }
            .pickerStyle(.menu)

            Toggle(isOn: $store.keyboardBarEnabled) {
                Label("键盘快捷条", systemImage: "keyboard")
            }

            Section {
                Button { isPrivacyShown = true } label: {
                    Label("隐私说明", systemImage: "hand.raised")
                }
                .accessibilityIdentifier("home.privacy")
            }
        } label: {
            Image(systemName: "gearshape")
                .font(.system(size: 17, weight: .regular))
        }
        .buttonStyle(ShellIconButtonStyle())
        .accessibilityLabel("设置")
        .accessibilityIdentifier("home.more")
    }

    /// Floating on the paper: a fade instead of a bar, two pills, primary on the
    /// thumb side (right).
    private var actionBar: some View {
        HStack(spacing: 10) {
            Button(action: onOpen) {
                Label("打开文件", systemImage: "folder")
                    .labelStyle(PillLabelStyle())
            }
            .buttonStyle(SecondaryPillStyle())
            .accessibilityIdentifier("home.open")

            Button {
                Task { await store.leaveThenCreate() }
            } label: {
                Label("新建文档", systemImage: "square.and.pencil")
                    .labelStyle(PillLabelStyle())
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(PrimaryPillStyle())
            .accessibilityIdentifier("home.new")
        }
        .frame(maxWidth: 520)
        .padding(.horizontal, 20)
        .padding(.top, 28)
        .padding(.bottom, 10)
        .frame(maxWidth: .infinity)
        .background(alignment: .bottom) {
            LinearGradient(
                stops: [
                    .init(color: palette.paper.opacity(0), location: 0),
                    .init(color: palette.paper.opacity(0.92), location: 0.45),
                    .init(color: palette.paper, location: 1),
                ],
                startPoint: .top, endPoint: .bottom
            )
            .ignoresSafeArea(edges: .bottom)
            .allowsHitTesting(false)
        }
    }

    private func emptyLibrary(height: CGFloat) -> some View {
        VStack(spacing: 14) {
            ZStack {
                Circle()
                    .fill(ThemePalette.primaryAction.opacity(palette.isDark ? 0.22 : 0.10))
                    .frame(width: 72, height: 72)
                Image(systemName: "square.and.pencil")
                    .font(.system(size: 28, weight: .regular))
                    .foregroundStyle(ThemePalette.primaryAction)
            }
            Text("还没有打开过文档")
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(palette.ink)
            Text("点下面的「新建文档」马上开始写，或者用「打开文件」导入手机里的 Markdown。改动会直接存回原文件。")
                .font(.system(size: 15))
                .foregroundStyle(palette.secondary)
                .multilineTextAlignment(.center)
                .lineSpacing(3)
                .frame(maxWidth: 300)
        }
        .frame(maxWidth: .infinity, minHeight: max(300, height - 320))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("home.empty")
    }

    private var recentDocuments: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(store.recents) { recent in
                RecentRow(recent: recent, isCurrent: isCurrent(recent))
            }
        }
    }

    private func isCurrent(_ recent: RecentDocument) -> Bool {
        guard let document = store.document else { return false }
        if let url = recent.fileURL, let current = document.fileURL {
            return url.standardizedFileURL == current.standardizedFileURL
        }
        return recent.fileName == document.fileName
    }
}

/// 最近 | 文件夹: a quiet two-segment capsule in the theme's own colours (the system
/// segmented control is grey on every theme).
private struct LibraryTabPicker: View {
    @Environment(\.palette) private var palette
    @Binding var selection: LibraryView.LibraryTab
    @Namespace private var thumb

    var body: some View {
        HStack(spacing: 2) {
            ForEach(LibraryView.LibraryTab.allCases) { tab in
                Button {
                    withAnimation(.easeOut(duration: 0.18)) { selection = tab }
                } label: {
                    Text(tab.title)
                        .font(.system(size: 14, weight: selection == tab ? .semibold : .medium))
                        .foregroundStyle(selection == tab ? palette.ink : palette.secondary)
                        .frame(width: 76, height: 32)
                        .background {
                            if selection == tab {
                                Capsule()
                                    .fill(palette.card)
                                    .shadow(color: .black.opacity(palette.isDark ? 0.3 : 0.08), radius: 3, y: 1)
                                    .matchedGeometryEffect(id: "thumb", in: thumb)
                            }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("home.tab.\(tab.rawValue)")
                .accessibilityAddTraits(selection == tab ? .isSelected : [])
            }
        }
        .padding(3)
        .background(Capsule().fill(palette.shell))
    }
}

private struct RecentRow: View {
    @EnvironmentObject private var store: DocumentStore
    @Environment(\.palette) private var palette
    let recent: RecentDocument
    let isCurrent: Bool

    var body: some View {
        Button {
            // The open document is already on screen: reopening it would reload from a
            // snapshot taken before the last keystrokes were written.
            guard !isCurrent else { return }
            Task { await store.leaveThenOpenRecent(recent) }
        } label: {
            HStack(spacing: 14) {
                DocumentTile()

                VStack(alignment: .leading, spacing: 4) {
                    Text(title)
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Text(subtitle)
                        .font(.system(size: 13))
                        .foregroundStyle(palette.muted)
                        .lineLimit(1)
                }

                Spacer(minLength: 8)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(CardStyle(isCurrent: isCurrent))
        .contextMenu {
            Button(role: .destructive) {
                store.remove(recent)
            } label: {
                Label("从最近打开中移除", systemImage: "minus.circle")
            }
        }
        .accessibilityIdentifier("recent.\(recent.fileName)")
    }

    private var title: String { LibraryNaming.title(of: recent.fileName) }

    /// Where it lives and when it was opened: 「工作笔记 · 6 分钟前」. Never the file's own
    /// name again (a document often sits in a folder named after it).
    private var subtitle: String {
        let date = recent.openedAt.timeIntervalSince1970 > 0 ? LibraryNaming.relative(recent.openedAt) : nil
        let place = LibraryNaming.place(of: recent, title: title)
        return [place, date].compactMap { $0 }.joined(separator: " · ")
    }
}

/// Names the library shows: titles without extensions, places in plain words.
enum LibraryNaming {
    static let documentExtensions = [".md", ".markdown", ".mdown", ".mkd", ".txt"]

    static func title(of fileName: String) -> String {
        for ext in documentExtensions where fileName.lowercased().hasSuffix(ext) {
            return String(fileName.dropLast(ext.count))
        }
        return fileName
    }

    static var deviceName: String {
        UIDevice.current.userInterfaceIdiom == .pad ? "我的 iPad" : "我的 iPhone"
    }

    /// 「我的 iPhone」 for the app's own folder, 「iCloud 云盘」 for its top level,
    /// otherwise the folder's name; a folder named like the document itself is
    /// skipped for the one above it, or for nothing.
    static func place(of recent: RecentDocument, title: String) -> String? {
        let parent = recent.fileURL?.deletingLastPathComponent()
        var folder = recent.parentDirectoryName
        if folder.compare(title, options: [.caseInsensitive, .widthInsensitive]) == .orderedSame,
           let grand = parent?.deletingLastPathComponent().lastPathComponent, !grand.isEmpty, grand != "/" {
            folder = grand
            if isOpaque(folder) { return nil }
        }
        return place(forFolder: folder)
    }

    static func place(forFolder folder: String) -> String? {
        switch folder {
        case "Documents", "uitest-documents", "ColaMDReader", "": return deviceName
        case "com~apple~CloudDocs": return "iCloud 云盘"
        default: return isOpaque(folder) ? nil : folder
        }
    }

    /// Provider-internal folders (UUIDs, Inbox, tmp) say nothing to a person.
    private static func isOpaque(_ folder: String) -> Bool {
        if ["Inbox", "tmp", "File Provider Storage", "Mobile Documents"].contains(folder) { return true }
        return UUID(uuidString: folder) != nil
    }

    static func relative(_ date: Date) -> String {
        if abs(date.timeIntervalSinceNow) < 60 { return "刚刚" }
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = Locale(identifier: "zh-Hans")
        formatter.unitsStyle = .full
        formatter.dateTimeStyle = .named
        return formatter.localizedString(for: date, relativeTo: Date())
    }
}

/// The document glyph on a soft 陶土 tile: one quiet note of colour per card.
private struct DocumentTile: View {
    @Environment(\.palette) private var palette
    var folder = false

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill((folder ? palette.ink : ThemePalette.primaryAction).opacity(palette.isDark ? 0.2 : 0.09))
                .frame(width: 38, height: 38)
            Image(systemName: folder ? "folder" : "doc.text")
                .font(.system(size: 17, weight: .regular))
                .foregroundStyle(folder ? palette.secondary : ThemePalette.primaryAction)
        }
        .accessibilityHidden(true)
    }
}

/// A recent document is a sheet lifted off the paper: card colour, a soft shadow on
/// light themes, a hairline on dark ones. The current one (iPad) wears the capsule.
private struct CardStyle: ButtonStyle {
    @Environment(\.palette) private var palette
    let isCurrent: Bool

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        configuration.label
            .background(shape.fill(isCurrent || configuration.isPressed ? palette.capsule : palette.card))
            .overlay(shape.stroke(palette.isDark || isCurrent ? palette.line : palette.line.opacity(0.6), lineWidth: 1))
            .shadow(color: .black.opacity(palette.isDark ? 0 : 0.045), radius: 6, y: 2)
            .scaleEffect(configuration.isPressed ? 0.985 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct PillLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 7) {
            configuration.icon.font(.system(size: 16, weight: .semibold))
            configuration.title
        }
    }
}

/// 新建文档: solid 陶土红, white label, 54pt tall.
private struct PrimaryPillStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 22)
            .frame(height: 54)
            .background(
                Capsule().fill(ThemePalette.primaryAction.opacity(configuration.isPressed ? 0.85 : 1))
                    .shadow(color: ThemePalette.primaryAction.opacity(0.28), radius: 10, y: 4)
            )
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
            .contentShape(Capsule())
    }
}

/// 打开文件: the paper's own card colour and ink, a hairline, same height.
private struct SecondaryPillStyle: ButtonStyle {
    @Environment(\.palette) private var palette

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 18)
            .frame(height: 54)
            .background(Capsule().fill(configuration.isPressed ? palette.capsule : palette.card))
            .overlay(Capsule().stroke(palette.line, lineWidth: 1))
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
            .contentShape(Capsule())
    }
}

// MARK: - Folders

/// 「文件夹」: the app's own folder (我的 iPhone) and every folder the user added,
/// as a tree. Tap a folder to open or close it, a document to edit it; long-press
/// for 新建 / 重命名 / 删除. All file work goes through the store (coordinated,
/// draft-safe); this view only asks.
struct LibraryTreeView: View {
    @EnvironmentObject private var store: DocumentStore
    @Environment(\.palette) private var palette
    @State private var expanded: Set<URL> = []
    @State private var prompt: NamePrompt?
    @State private var promptText = ""
    @State private var pendingDelete: LibraryNode?
    @State private var isAddingFolder = false
    @State private var loading = true

    struct NamePrompt: Identifiable {
        enum Kind { case newDocument, newFolder, rename }
        let id = UUID()
        let kind: Kind
        /// The folder to create in, or the item to rename.
        let target: URL?
        let isDirectory: Bool

        var title: String {
            switch kind {
            case .newDocument: return "新建文档"
            case .newFolder: return "新建文件夹"
            case .rename: return isDirectory ? "重命名文件夹" : "重命名文档"
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            if store.libraryRoots.isEmpty, loading {
                ProgressView().frame(maxWidth: .infinity, minHeight: 120)
            }
            ForEach(Array(store.libraryRoots.enumerated()), id: \.element.id) { index, root in
                rootSection(root, isLocal: index == 0)
            }

            Button { isAddingFolder = true } label: {
                Label("添加「文件」里的文件夹…", systemImage: "folder.badge.plus")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 48)
                    .background(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(palette.line, style: StrokeStyle(lineWidth: 1, dash: [5, 4]))
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("folders.add")
        }
        .task {
            await store.refreshLibrary()
            loading = false
        }
        .alert(prompt?.title ?? "", isPresented: promptBinding, presenting: prompt) { current in
            TextField(current.kind == .newFolder || current.isDirectory ? "文件夹名称" : "文档名称", text: $promptText)
                .accessibilityIdentifier("folders.prompt.field")
            Button("取消", role: .cancel) { prompt = nil }
            Button(current.kind == .rename ? "重命名" : "新建") { submit(current) }
                .accessibilityIdentifier("folders.prompt.confirm")
        } message: { current in
            Text(current.kind == .newDocument ? "不用写 .md，ColaMD 会自动加上。" : current.kind == .rename && !current.isDirectory ? "扩展名会保留不变。" : "")
        }
        .confirmationDialog(
            "删除「\(pendingDelete.map { LibraryNaming.title(of: $0.name) } ?? "")」？",
            isPresented: Binding(get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }),
            titleVisibility: .visible,
            presenting: pendingDelete
        ) { node in
            Button("删除", role: .destructive) { delete(node) }
                .accessibilityIdentifier("folders.delete.confirm")
            Button("取消", role: .cancel) { pendingDelete = nil }
        } message: { node in
            Text(node.isDirectory ? "文件夹和里面的所有文档都会从「文件」里删掉，不能撤销。" : "这篇文档会从「文件」里删掉，不能撤销。")
        }
        .sheet(isPresented: $isAddingFolder) {
            DirectoryPicker(prefill: nil) { url in
                isAddingFolder = false
                if let url { Task { await store.addLibraryFolder(at: url) } }
            }
            .ignoresSafeArea()
        }
    }

    private var promptBinding: Binding<Bool> {
        Binding(get: { prompt != nil }, set: { if !$0 { prompt = nil } })
    }

    // MARK: Sections and rows

    private func rootSection(_ root: LibraryNode, isLocal: Bool) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: isLocal ? (UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone") : "folder")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.muted)
                Text(isLocal ? LibraryNaming.deviceName : root.name)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.muted)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Menu {
                    Button { ask(.newDocument, target: root.url) } label: { Label("新建文档", systemImage: "doc.badge.plus") }
                        .accessibilityIdentifier("folders.menu.newDocument")
                    Button { ask(.newFolder, target: root.url) } label: { Label("新建文件夹", systemImage: "folder.badge.plus") }
                        .accessibilityIdentifier("folders.menu.newFolder")
                    if !isLocal {
                        Button(role: .destructive) {
                            Task { await store.removeLibraryFolder(at: root.url) }
                        } label: { Label("从列表移除（不删文件）", systemImage: "minus.circle") }
                    }
                } label: {
                    Image(systemName: "plus.circle")
                        .font(.system(size: 17))
                }
                .buttonStyle(ShellIconButtonStyle())
                .accessibilityLabel("在「\(isLocal ? LibraryNaming.deviceName : root.name)」里新建")
                .accessibilityIdentifier(isLocal ? "folders.root.local.add" : "folders.root.add")
            }

            VStack(spacing: 0) {
                let rows = flatten(root.children ?? [], depth: 0)
                if rows.isEmpty {
                    Text(root.children == nil ? "正在读取…" : "这里还是空的。点右上角的 ＋ 新建文档或文件夹。")
                        .font(.system(size: 14))
                        .foregroundStyle(palette.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                } else {
                    ForEach(Array(rows.enumerated()), id: \.element.node.id) { offset, row in
                        if offset > 0 {
                            Rectangle().fill(palette.line).frame(height: 1)
                                .padding(.leading, 14 + CGFloat(row.depth) * 18 + 50)
                        }
                        treeRow(row.node, depth: row.depth)
                    }
                }
            }
            .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(palette.card))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(palette.line.opacity(palette.isDark ? 1 : 0.6), lineWidth: 1))
            .shadow(color: .black.opacity(palette.isDark ? 0 : 0.04), radius: 6, y: 2)
        }
    }

    private struct Row { let node: LibraryNode; let depth: Int }

    private func flatten(_ nodes: [LibraryNode], depth: Int) -> [Row] {
        var rows: [Row] = []
        for node in nodes {
            rows.append(Row(node: node, depth: depth))
            if node.isDirectory, expanded.contains(node.url), let children = node.children {
                rows.append(contentsOf: flatten(children, depth: depth + 1))
            }
        }
        return rows
    }

    private func treeRow(_ node: LibraryNode, depth: Int) -> some View {
        let isOpen = node.isDirectory && expanded.contains(node.url)
        let isCurrent = !node.isDirectory && store.document?.fileURL?.standardizedFileURL == node.url.standardizedFileURL
        return Button {
            if node.isDirectory { toggle(node) } else { open(node) }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(palette.muted)
                    .rotationEffect(.degrees(isOpen ? 90 : 0))
                    .opacity(node.isDirectory ? 1 : 0)
                    .frame(width: 12)
                DocumentTile(folder: node.isDirectory)
                    .scaleEffect(0.84)
                    .frame(width: 32, height: 32)
                Text(node.isDirectory ? node.name : LibraryNaming.title(of: node.name))
                    .font(.system(size: 15, weight: node.isDirectory ? .medium : .regular))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 6)
            }
            .padding(.leading, 10 + CGFloat(depth) * 18)
            .padding(.trailing, 12)
            .frame(minHeight: 48)
            .background(isCurrent ? palette.capsule : .clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(TreeRowStyle())
        .contextMenu { rowMenu(node) }
        .accessibilityLabel(node.isDirectory ? "文件夹 \(node.name)\(isOpen ? "，已展开" : "")" : LibraryNaming.title(of: node.name))
        .accessibilityIdentifier("folders.item.\(node.name)")
    }

    @ViewBuilder
    private func rowMenu(_ node: LibraryNode) -> some View {
        if node.isDirectory {
            Button { ask(.newDocument, target: node.url) } label: { Label("在这里新建文档", systemImage: "doc.badge.plus") }
            Button { ask(.newFolder, target: node.url) } label: { Label("在这里新建文件夹", systemImage: "folder.badge.plus") }
        } else {
            Button { open(node) } label: { Label("打开", systemImage: "doc.text") }
        }
        Button { ask(.rename, target: node.url, isDirectory: node.isDirectory, initial: node.isDirectory ? node.name : LibraryNaming.title(of: node.name)) } label: {
            Label("重命名", systemImage: "pencil")
        }
        Button(role: .destructive) { pendingDelete = node } label: { Label("删除", systemImage: "trash") }
    }

    // MARK: Actions

    private func toggle(_ node: LibraryNode) {
        if expanded.contains(node.url) {
            withAnimation(.easeOut(duration: 0.15)) { _ = expanded.remove(node.url) }
            return
        }
        withAnimation(.easeOut(duration: 0.15)) { _ = expanded.insert(node.url) }
        if node.children == nil {
            Task {
                do { try await store.loadLibraryChildren(at: node.url) } catch {
                    expanded.remove(node.url)
                    store.errorMessage = error.localizedDescription
                }
            }
        }
    }

    private func open(_ node: LibraryNode) {
        Task { await store.leaveThenOpen([node.url]) }
    }

    private func ask(_ kind: NamePrompt.Kind, target: URL?, isDirectory: Bool = false, initial: String = "") {
        promptText = initial
        prompt = NamePrompt(kind: kind, target: target, isDirectory: kind == .newFolder || isDirectory)
    }

    private func submit(_ request: NamePrompt) {
        let name = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
        prompt = nil
        guard !name.isEmpty else { return }
        Task {
            do {
                switch request.kind {
                case .newFolder:
                    try await store.createFolder(named: name, in: request.target)
                    if let target = request.target { expanded.insert(target) }
                case .newDocument:
                    let url = try await store.createDocument(named: name, in: request.target)
                    if let target = request.target { expanded.insert(target) }
                    await store.leaveThenOpen([url])
                case .rename:
                    guard let target = request.target else { return }
                    try await store.renameItem(at: target, to: name)
                }
            } catch {
                store.errorMessage = error.localizedDescription
            }
        }
    }

    private func delete(_ node: LibraryNode) {
        pendingDelete = nil
        Task {
            do {
                try await store.deleteItem(at: node.url)
                expanded.remove(node.url)
            } catch {
                store.errorMessage = error.localizedDescription
            }
        }
    }
}

private struct TreeRowStyle: ButtonStyle {
    @Environment(\.palette) private var palette

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? palette.capsule : .clear)
    }
}

// MARK: - iPad empty detail

private struct EmptyDetail: View {
    @EnvironmentObject private var store: DocumentStore
    @Environment(\.palette) private var palette
    let onOpen: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: "doc.text")
                .font(.system(size: 34))
                .foregroundStyle(palette.icon)
            Text("选一篇文档开始写")
                .font(.title3.weight(.semibold))
                .foregroundStyle(palette.ink)
            Text("从左边选一篇，或者新建一篇。")
                .font(.system(size: 15))
                .foregroundStyle(palette.secondary)
            HStack(spacing: 10) {
                Button(action: onOpen) {
                    Label("打开文件", systemImage: "folder").labelStyle(PillLabelStyle())
                }
                .buttonStyle(SecondaryPillStyle())
                Button { Task { await store.leaveThenCreate() } } label: {
                    Label("新建文档", systemImage: "square.and.pencil").labelStyle(PillLabelStyle())
                }
                .buttonStyle(PrimaryPillStyle())
            }
            .padding(.top, 6)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.paper.ignoresSafeArea())
    }
}

// MARK: - Leaving a document safely

extension DocumentStore {
    /// Every way out of a document (back, another recent, new, import, a file sent
    /// from another app) goes through the store's flush: finish the composition,
    /// wait for writes in flight, write the newest text to the original and check it.
    /// If that fails the store keeps the document open and says why (the alert
    /// offers a copy); the caller must not navigate.
    func leaveCurrentDocument() async -> Bool {
        guard document != nil else { return true }
        return await flushAndCloseCurrent()
    }

    func leaveThenOpen(_ urls: [URL]) async {
        if let url = urls.first, let current = document?.fileURL,
           url.standardizedFileURL == current.standardizedFileURL { return }
        guard await leaveCurrentDocument() else { return }
        await open(urls: urls)
    }

    func leaveThenOpenRecent(_ recent: RecentDocument) async {
        guard await leaveCurrentDocument() else { return }
        await openRecent(recent)
    }

    func leaveThenCreate() async {
        guard await leaveCurrentDocument() else { return }
        await createNewDocument()
    }
}

// MARK: - Export a copy

/// The text on screen as a Markdown file, for 「导出副本」 when the original cannot
/// be written (and from the editor's menu at any time).
struct MarkdownExportFile: FileDocument {
    static let contentType: UTType = UTType("net.daringfireball.markdown") ?? .plainText
    static var readableContentTypes: [UTType] { [contentType, .plainText] }

    var text: String

    init(text: String) { self.text = text }

    init(configuration: ReadConfiguration) throws {
        text = configuration.file.regularFileContents.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: Data(text.utf8))
    }

    static func copyName(for fileName: String) -> String {
        let base = (fileName as NSString).deletingPathExtension
        return "\(base.isEmpty ? "未命名" : base) 副本.md"
    }
}

// MARK: - Privacy (App Review 5.1.1(i): reachable inside the app)

struct PrivacyPolicyView: View {
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    private struct Item: Identifiable {
        let id: String
        let symbol: String
        let title: String
        let body: String
    }

    private let items: [Item] = [
        Item(id: "none", symbol: "nosign", title: "不收集任何数据",
             body: "ColaMD 没有账号、广告、统计或追踪，不把你的文档或使用情况发给任何服务器，包括我们自己。"),
        Item(id: "files", symbol: "doc.text", title: "文档只在你选的地方",
             body: "文档在原位置读写。为了下次从「最近打开」直接进入，系统给的访问授权会以书签的形式存在本机，不离开这台设备。"),
        Item(id: "recovered", symbol: "lifepreserver", title: "恢复副本",
             body: "写回原文件失败、文件被删或和别处的修改冲突时，没写进去的内容会另存一份到「文件」App › 我的 iPhone（iPad）› ColaMD › Recovered，方便你找回。"),
        Item(id: "images", symbol: "photo", title: "网络图片默认不加载",
             body: "加载网络图片会让图片所在的服务器知道你的 IP 和打开时间，所以默认只显示本机图片。你在编辑页「更多」里确认后，当前这篇文档才会加载网络图片。"),
        Item(id: "links", symbol: "link", title: "链接交给系统",
             body: "点开文档里的网页或邮件链接时，由系统浏览器或邮件 App 打开，ColaMD 不经手。"),
        Item(id: "delete", symbol: "trash", title: "怎么删除",
             body: "在「最近打开」里长按一项可以移除它和对应的授权书签；Recovered 里的副本可以在「文件」App 里直接删除；删除 ColaMD 会一并清除所有书签、偏好和本机 ColaMD 文件夹。"),
    ]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    ForEach(items) { item in
                        HStack(alignment: .top, spacing: 14) {
                            Image(systemName: item.symbol)
                                .font(.system(size: 17))
                                .foregroundStyle(palette.secondary)
                                .frame(width: 24)
                            VStack(alignment: .leading, spacing: 5) {
                                Text(item.title)
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(palette.ink)
                                Text(item.body)
                                    .font(.system(size: 15))
                                    .foregroundStyle(palette.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .accessibilityElement(children: .combine)
                    }
                    Text("更新于 2026 年 12 月")
                        .font(.footnote)
                        .foregroundStyle(palette.muted)
                }
                .frame(maxWidth: 620, alignment: .leading)
                .padding(20)
                .frame(maxWidth: .infinity)
            }
            .background(palette.paper.ignoresSafeArea())
            .navigationTitle("隐私说明")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                        .accessibilityIdentifier("privacy.done")
                }
            }
        }
        .tint(palette.ink)
        .accessibilityIdentifier("privacy.sheet")
    }
}
