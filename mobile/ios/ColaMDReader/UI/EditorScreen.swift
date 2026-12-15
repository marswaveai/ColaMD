import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The editing screen: one thin native bar over the paper and the canvas; the
/// keyboard bar rides on the keyboard as the canvas's input accessory.
///
/// design.md: 内容优先；无常驻工具栏与状态栏；顶栏右侧固定三个按钮。On iOS those three
/// are the outline, the source toggle and one menu that holds find, theme, text
/// size, the keyboard bar switch and the word count.
struct EditorScreen: View {
    @EnvironmentObject private var store: DocumentStore
    @Environment(\.colorScheme) private var systemScheme
    @Environment(\.horizontalSizeClass) private var sizeClass

    let document: OpenedDocument
    /// Shown on iPhone only: on iPad the split view's sidebar is the way back.
    var showsBackButton = true

    @StateObject private var canvas = EditorCanvasController()
    @State private var isFinding = false
    @State private var isOutlineShown = false
    @State private var isLeaving = false
    @State private var directoryRequest: DirectoryRequest?
    @State private var pendingDirectory: OneShot?
    @State private var isConflictShown = false
    /// The conflict version the open dialog answers; a newer one (disk changed again
    /// while the dialog was up) raises it again.
    @State private var answeredConflictVersion = -1
    @State private var isPrivacyShown = false
    @State private var isRemoteImagesConfirmShown = false
    @State private var isExporting = false
    @State private var exportedDraftText: String?
    @State private var exportFile = MarkdownExportFile(text: "")

    private var palette: ThemePalette { ThemePalette.resolve(store.theme, system: systemScheme) }

    var body: some View {
        VStack(spacing: 0) {
            header
            if isFinding {
                FindBar(controller: canvas) { withAnimation(.easeOut(duration: 0.15)) { isFinding = false } }
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
            EditorWebView(
                controller: canvas,
                palette: palette,
                fontSize: store.fontSize,
                keyboardBarEnabled: store.keyboardBarEnabled,
                requestDirectory: { url in await requestDirectory(prefill: url) }
            )
            .id(document.id)
            // The page shrinks itself by --ios-kb-inset; SwiftUI must not also move it.
            .ignoresSafeArea(.keyboard, edges: .bottom)
            .ignoresSafeArea(.container, edges: .bottom)
            .opacity(canvas.isReady ? 1 : 0.001)
        }
        .background(palette.paper.ignoresSafeArea())
        .environment(\.palette, palette)
        .preferredColorScheme(store.theme == .system ? nil : palette.colorScheme)
        .tint(palette.ink)
        .toolbar(.hidden, for: .navigationBar)
        .onChange(of: palette) { next in canvas.applyAppearance(next, fontSize: store.fontSize) }
        .onChange(of: store.fontSize) { size in canvas.applyAppearance(palette, fontSize: size) }
        .alert("文档在别处被修改了", isPresented: $isConflictShown) {
            Button("保留当前稿") { resolveConflict(useDisk: false) }
            Button("加载磁盘版", role: .destructive) { resolveConflict(useDisk: true) }
        } message: {
            Text(conflictMessage)
        }
        .onAppear { syncConflict() }
        .onChange(of: store.document?.conflictVersion) { _ in syncConflict() }
        .onChange(of: store.document?.hasExternalConflict) { _ in syncConflict() }
        .confirmationDialog("加载这篇文档里的网络图片？", isPresented: $isRemoteImagesConfirmShown, titleVisibility: .visible) {
            Button("加载网络图片") {
                Task {
                    if await !canvas.allowRemoteImages() {
                        store.errorMessage = "最新修改尚未保存，已保留在当前页，请先导出副本或稍后重试。"
                    }
                }
            }
                .accessibilityIdentifier("remoteImages.allow")
            Button("取消", role: .cancel) {}
        } message: {
            Text("图片所在的服务器会看到你的 IP 地址和打开时间。只对当前文档生效，关闭后恢复默认。")
        }
        .sheet(isPresented: $isPrivacyShown) {
            PrivacyPolicyView().environment(\.palette, palette)
        }
        .fileExporter(
            isPresented: $isExporting,
            document: exportFile,
            contentType: MarkdownExportFile.contentType,
            defaultFilename: MarkdownExportFile.copyName(for: document.fileName)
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
            Button("关闭原稿", action: closeOriginalAfterExport)
            Button("继续编辑", role: .cancel) { exportedDraftText = nil }
        } message: {
            Text("原件暂时无法写入。可以关闭原稿（保留刚导出的副本），或继续编辑。")
        }
        .sheet(item: $directoryRequest, onDismiss: {
            // Swiped away without a choice: the page must still get its answer.
            pendingDirectory?.finish(false)
            pendingDirectory = nil
        }) { request in
            DirectoryPicker(prefill: request.prefill) { url in
                // The picker answered: the request carries the one-shot from here on,
                // so the sheet's onDismiss must not answer "no" first.
                if pendingDirectory === request.completion { pendingDirectory = nil }
                directoryRequest = nil
                Task { await finishDirectoryRequest(request, picked: url) }
            }
            .ignoresSafeArea()
        }
        .sheet(item: $canvas.linkRequest, onDismiss: {
            // Swiped away: nothing was written, the caret goes back to the page.
            canvas.focus()
        }) { request in
            LinkSheet(request: request, currentURL: store.document?.fileURL) { text, url in
                canvas.finishLink(request, text: text, url: url)
            } onCancel: {
                canvas.linkRequest = nil
            }
            .environment(\.palette, palette)
        }
        .onAppear {
            canvas.onOpenDocumentLink = { href in Task { await openDocumentLink(href) } }
        }
        .background { keyboardShortcuts }
    }

    /// A relative link to another document: resolve it against this one, write this
    /// one safely (leaveThenOpen flushes first), then open the target in place.
    private func openDocumentLink(_ href: String) async {
        let name = href.split(separator: "/").last.map { String($0).removingPercentEncoding ?? String($0) } ?? href
        guard let source = store.document?.fileURL else { return }
        guard let target = await store.resolveRelativeDocument(from: source, relativePath: href) else {
            store.errorMessage = "打不开「\(name)」：它不在 ColaMD 能访问的文件夹里，或者已经被移走。可以在首页「文件夹」里添加它所在的文件夹后再试。"
            return
        }
        if target.standardizedFileURL == source.standardizedFileURL { return }
        await store.leaveThenOpen([target])
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 2) {
            if showsBackButton {
                Button(action: leave) {
                    Image(systemName: "chevron.left").font(.system(size: 17, weight: .semibold))
                }
                .buttonStyle(ShellIconButtonStyle())
                .disabled(isLeaving)
                .accessibilityLabel("返回文档库")
                .accessibilityIdentifier("editor.back")
            }

            HStack(spacing: 6) {
                Text(displayName)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .accessibilityIdentifier("editor.title")
                if store.document?.isDeleted == true {
                    Text("原文件已删除")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(palette.muted)
                        .accessibilityIdentifier("editor.deleted")
                }
                // Unsaved: a quiet dot, nothing more (design.md: 未保存只用弱化小圆点).
                Circle()
                    .fill(palette.muted)
                    .frame(width: 6, height: 6)
                    .opacity(isDirty ? 1 : 0)
                    .accessibilityLabel(isDirty ? "未保存" : "已保存")
                    .accessibilityIdentifier("editor.dirty")
            }
            .padding(.leading, showsBackButton ? 0 : 12)
            .frame(maxWidth: .infinity, alignment: .leading)

            Button { isOutlineShown = true } label: { Image(systemName: "list.bullet.indent") }
                .buttonStyle(ShellIconButtonStyle(active: isOutlineShown))
                .accessibilityLabel("大纲")
                .accessibilityIdentifier("editor.outline")
                .popover(isPresented: $isOutlineShown, arrowEdge: .top) {
                    OutlineDrawer(headings: canvas.headings) { heading in
                        isOutlineShown = false
                        canvas.jump(to: heading)
                    }
                    .environment(\.palette, palette)
                    .presentationDetents([.medium, .large])
                    .presentationDragIndicator(.visible)
                    .frame(minWidth: sizeClass == .regular ? 320 : nil, minHeight: sizeClass == .regular ? 420 : nil)
                }

            Button { canvas.toggleMode() } label: {
                Image(systemName: "chevron.left.forwardslash.chevron.right")
            }
            .buttonStyle(ShellIconButtonStyle(active: canvas.mode == .source))
            .accessibilityLabel(canvas.mode == .source ? "回到所见即所得" : "查看源码")
            .accessibilityIdentifier("editor.source")

            moreMenu
        }
        .padding(.horizontal, 4)
        .frame(height: 48)
        .background(palette.shell.ignoresSafeArea(edges: .top))
        .overlay(alignment: .bottom) { Rectangle().fill(palette.line).frame(height: 1) }
    }

    private var moreMenu: some View {
        Menu {
            Button { openFind() } label: { Label("查找", systemImage: "magnifyingglass") }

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

            if !canvas.remoteImagesAllowed {
                Button { isRemoteImagesConfirmShown = true } label: {
                    Label("加载网络图片…", systemImage: "photo.on.rectangle")
                }
            }

            Button { Task { await exportCopy() } } label: {
                Label("导出副本…", systemImage: "square.and.arrow.up")
            }

            if store.document?.needsDirectoryAccess == true {
                Button {
                    Task { await requestDirectoryFromMenu() }
                } label: { Label("授权所在文件夹以显示图片", systemImage: "folder.badge.plus") }
            }

            Section {
                Button { isPrivacyShown = true } label: {
                    Label("隐私说明", systemImage: "hand.raised")
                }
                Text("\(canvas.stats.chars) 字 · \(canvas.stats.paragraphs) 段")
            }
        } label: {
            Image(systemName: "ellipsis")
        }
        .buttonStyle(ShellIconButtonStyle())
        .accessibilityLabel("更多")
        .accessibilityIdentifier("editor.more")
    }

    private var displayName: String {
        let name = document.fileName
        for ext in [".md", ".markdown", ".mdown", ".mkd", ".txt"] where name.lowercased().hasSuffix(ext) {
            return String(name.dropLast(ext.count))
        }
        return name
    }

    private var isDirty: Bool { canvas.isDirty || (store.document?.isDirty ?? false) }

    // MARK: Hardware keyboard (iPad)

    /// ⌘S / ⌘F / ⌘/ / ⌘B / ⌘I from a hardware keyboard. ⌘B and ⌘I go to the page's
    /// Markdown commands (`**` / `*`), never to WebKit's rich-text bold/italic.
    private var keyboardShortcuts: some View {
        Group {
            Button("") { Task { await canvas.flushSave() } }
                .keyboardShortcut("s", modifiers: .command)
            Button("") { openFind() }
                .keyboardShortcut("f", modifiers: .command)
            Button("") { canvas.toggleMode() }
                .keyboardShortcut("/", modifiers: .command)
            Button("") { canvas.command("bold") }
                .keyboardShortcut("b", modifiers: .command)
            Button("") { canvas.command("italic") }
                .keyboardShortcut("i", modifiers: .command)
            Button("") { canvas.command("link") }
                .keyboardShortcut("k", modifiers: .command)
        }
        .opacity(0)
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }

    // MARK: Actions

    private func openFind() {
        withAnimation(.easeOut(duration: 0.15)) { isFinding = true }
    }

    /// Back to the library, only once the document is safely written. On failure the
    /// store keeps it open and the alert offers a copy (ReaderHomeView).
    private func leave() {
        guard !isLeaving else { return }
        isLeaving = true
        Task {
            _ = await store.leaveCurrentDocument()
            isLeaving = false
        }
    }

    private func exportCopy() async {
        let text = await canvas.captureDraft() ?? store.document?.text ?? ""
        exportFile = MarkdownExportFile(text: text)
        isExporting = true
    }

    /// Raise the dialog once per conflict version. A newer version (the disk changed
    /// again while the dialog was up) closes it and raises it again, so the choice is
    /// always about what is on disk now.
    private func syncConflict() {
        guard let current = store.document, current.id == document.id, current.hasExternalConflict else {
            if isConflictShown { isConflictShown = false }
            return
        }
        guard current.conflictVersion != answeredConflictVersion else { return }
        answeredConflictVersion = current.conflictVersion
        if isConflictShown {
            isConflictShown = false
            DispatchQueue.main.async { isConflictShown = true }
        } else {
            isConflictShown = true
        }
    }

    private var conflictMessage: String {
        "你这里也有没保存的修改。无论选哪个，被替换的那份都会先存一份副本，可以在「文件」App 的 ColaMD › Recovered 里找回。"
    }

    private func resolveConflict(useDisk: Bool) {
        let version = answeredConflictVersion
        Task {
            let text = await canvas.captureDraft() ?? store.document?.text ?? ""
            // The store refuses if the conflict moved on since this dialog was raised.
            await store.resolveConflict(useDisk: useDisk, currentText: text, expectedConflictVersion: version)
            syncConflict()
        }
    }

    // MARK: Directory access (relative images)

    struct DirectoryRequest: Identifiable {
        let id = UUID()
        let prefill: URL?
        /// Set when the page asked (it awaits the answer); nil when the user asked from the menu.
        let completion: OneShot?
    }

    /// Resumes its continuation exactly once, whichever path finishes first.
    final class OneShot {
        private var resume: ((Bool) -> Void)?
        init(_ resume: @escaping (Bool) -> Void) { self.resume = resume }
        func finish(_ granted: Bool) {
            resume?(granted)
            resume = nil
        }
    }

    /// Called by the bridge when the page needs the document's folder.
    private func requestDirectory(prefill: URL) async -> Bool {
        await withCheckedContinuation { continuation in
            let shot = OneShot { continuation.resume(returning: $0) }
            pendingDirectory?.finish(false)
            pendingDirectory = shot
            directoryRequest = DirectoryRequest(prefill: prefill, completion: shot)
        }
    }

    private func closeOriginalAfterExport() {
        guard let text = exportedDraftText else { return }
        _ = store.discardSessionAfterExport(confirmedText: text)
        exportedDraftText = nil
    }

    private func requestDirectoryFromMenu() async {
        let prefill = store.document?.directoryURL ?? store.document?.fileURL?.deletingLastPathComponent()
        directoryRequest = DirectoryRequest(prefill: prefill, completion: nil)
    }

    private func finishDirectoryRequest(_ request: DirectoryRequest, picked: URL?) async {
        var granted = false
        if let picked {
            await store.authorizeDirectory(at: picked)
            granted = store.document?.needsDirectoryAccess == false
        }
        if let completion = request.completion {
            completion.finish(granted)
            if pendingDirectory === completion { pendingDirectory = nil }
        } else if granted {
            // Images already drawn as broken: redraw only after the latest draft is safely persisted.
            let saved = await canvas.flushSave()
            if saved?["ok"] as? Bool == true {
                canvas.reloadCanvas()
            } else {
                store.errorMessage = "最新修改尚未保存，已保留在当前页，请先导出副本或稍后重试。"
            }
        }
    }
}

// MARK: - Link sheet

/// 「链接」: label and destination in plain words, a paste button that does not trip
/// the clipboard prompt (PasteButton), and the documents next to this one. Confirm
/// writes `[文字](地址)` and puts the caret after the link.
struct LinkSheet: View {
    @EnvironmentObject private var store: DocumentStore
    @Environment(\.palette) private var palette
    let request: EditorCanvasController.LinkRequest
    let currentURL: URL?
    let onConfirm: (String, String) -> Void
    let onCancel: () -> Void

    @State private var text = ""
    @State private var url = ""
    @State private var siblings: [URL] = []
    @FocusState private var focused: Field?

    private enum Field { case text, url }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    field(title: "显示的文字", hint: request.text.isEmpty ? "不填就直接显示地址" : nil) {
                        TextField("比如：会议纪要", text: $text)
                            .focused($focused, equals: .text)
                            .submitLabel(.next)
                            .onSubmit { focused = .url }
                            .accessibilityIdentifier("link.text")
                    }

                    field(title: "链接到", hint: nil) {
                        HStack(spacing: 8) {
                            TextField("https:// 网址，或 ./文档.md", text: $url)
                                .keyboardType(.URL)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .focused($focused, equals: .url)
                                .submitLabel(.done)
                                .onSubmit(confirm)
                                .accessibilityIdentifier("link.url")
                            PasteButton(payloadType: String.self) { values in
                                guard let value = values.first?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return }
                                Task { @MainActor in url = value }
                            }
                            .labelStyle(.iconOnly)
                            .buttonBorderShape(.capsule)
                            .tint(palette.ink)
                            .accessibilityIdentifier("link.paste")
                        }
                    }

                    if !documents.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("或者链接到同一文件夹里的文档")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(palette.muted)
                            VStack(spacing: 0) {
                                ForEach(documents, id: \.self) { doc in
                                    documentRow(doc)
                                    if doc != documents.last {
                                        Rectangle().fill(palette.line).frame(height: 1).padding(.leading, 44)
                                    }
                                }
                            }
                            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(palette.shell))
                            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(palette.line, lineWidth: 1))
                        }
                    }
                }
                .padding(20)
                .frame(maxWidth: 560)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(palette.paper.ignoresSafeArea())
            .navigationTitle(request.editing ? "编辑链接" : "插入链接")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消", action: onCancel)
                        .accessibilityIdentifier("link.cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(request.editing ? "完成" : "插入", action: confirm)
                        .fontWeight(.semibold)
                        .disabled(trimmedURL.isEmpty)
                        .accessibilityIdentifier("link.insert")
                }
            }
        }
        .tint(palette.ink)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .onAppear {
            text = request.text
            url = request.url
            focused = request.text.isEmpty ? .text : .url
        }
        .task { siblings = await store.siblingMarkdownFiles(near: currentURL) }
        .accessibilityIdentifier("link.sheet")
    }

    private var trimmedURL: String { url.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var documents: [URL] {
        siblings.filter { $0.standardizedFileURL != currentURL?.standardizedFileURL }
    }

    private func confirm() {
        guard !trimmedURL.isEmpty else { return }
        onConfirm(text, trimmedURL)
    }

    private func documentRow(_ doc: URL) -> some View {
        let target = "./" + doc.lastPathComponent
        let selected = trimmedURL == target
        return Button {
            url = target
            if text.trimmingCharacters(in: .whitespaces).isEmpty { text = doc.deletingPathExtension().lastPathComponent }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "doc.text")
                    .font(.system(size: 15))
                    .foregroundStyle(palette.icon)
                    .frame(width: 20)
                Text(doc.deletingPathExtension().lastPathComponent)
                    .font(.system(size: 15))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(palette.ink)
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 46)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("link.sibling.\(doc.deletingPathExtension().lastPathComponent)")
    }

    private func field<Content: View>(title: String, hint: String?, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(palette.muted)
            content()
                .font(.system(size: 17))
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 12)
                .frame(minHeight: 46)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(palette.shell))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(palette.line, lineWidth: 1))
            if let hint {
                Text(hint).font(.footnote).foregroundStyle(palette.muted)
            }
        }
    }
}

// MARK: - Outline drawer

struct OutlineDrawer: View {
    @Environment(\.palette) private var palette
    let headings: [EditorCanvasController.Heading]
    let onSelect: (EditorCanvasController.Heading) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("大纲")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(palette.muted)
                .padding(.horizontal, 20)
                .padding(.top, 18)
                .padding(.bottom, 8)

            if headings.isEmpty {
                Text("这篇文档还没有标题")
                    .font(.system(size: 15))
                    .foregroundStyle(palette.muted)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(headings) { heading in
                            Button { onSelect(heading) } label: {
                                Text(heading.title)
                                    .font(.system(size: heading.level == 1 ? 16 : 15, weight: heading.level <= 2 ? .medium : .regular))
                                    .foregroundStyle(heading.level <= 2 ? palette.ink : palette.secondary)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.leading, CGFloat(max(heading.level - 1, 0)) * 14)
                                    .padding(.vertical, 10)
                                    .padding(.horizontal, 12)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(OutlineRowStyle())
                            .accessibilityIdentifier("outline.item.\(heading.id)")
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.bottom, 16)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(palette.shell.ignoresSafeArea())
        .accessibilityIdentifier("outline.drawer")
    }
}

private struct OutlineRowStyle: ButtonStyle {
    @Environment(\.palette) private var palette

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(configuration.isPressed ? palette.capsule : .clear)
            )
    }
}

// MARK: - Folder picker (prefilled with the document's folder)

struct DirectoryPicker: UIViewControllerRepresentable {
    let prefill: URL?
    let onPick: (URL?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onPick: onPick) }

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
        picker.directoryURL = prefill
        picker.allowsMultipleSelection = false
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) {}

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let onPick: (URL?) -> Void
        private var done = false

        init(onPick: @escaping (URL?) -> Void) { self.onPick = onPick }

        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            finish(urls.first)
        }

        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
            finish(nil)
        }

        private func finish(_ url: URL?) {
            guard !done else { return }
            done = true
            onPick(url)
        }
    }
}
