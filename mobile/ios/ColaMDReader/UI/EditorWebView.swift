import SwiftUI
import UIKit
import WebKit

/// What the editor screen knows about the live canvas: filled from the web page's
/// notifications, used by the native chrome (outline drawer, find bar, title dot).
@MainActor
final class EditorCanvasController: ObservableObject {
    struct Heading: Identifiable, Equatable {
        let id: Int
        let level: Int
        let title: String
        let line: Int
    }

    struct Stats: Equatable {
        var chars = 0
        var words = 0
        var paragraphs = 0
    }

    @Published private(set) var isReady = false
    @Published private(set) var headings: [Heading] = []
    @Published private(set) var stats = Stats()
    @Published private(set) var isDirty = false
    @Published private(set) var mode: Mode = .preview
    @Published private(set) var keyboardVisible = false
    /// The page holds the caret (focusChanged): the keyboard bar shows only then.
    @Published private(set) var editorFocused = false
    /// Off by default; on only after the user confirms for this document (IOS privacy).
    @Published private(set) var remoteImagesAllowed = false
    /// Set while the link sheet is up: what it edits and which range it replaces.
    @Published var linkRequest: LinkRequest?

    /// The keyboard bar's own state (format tray, selection facts, hints).
    let barModel = KeyboardBarModel()

    /// A tap asked to open a link that is not a web or mail address (a relative .md).
    var onOpenDocumentLink: ((String) -> Void)?

    struct LinkRequest: Identifiable {
        let id = UUID()
        let from: Int
        let to: Int
        let text: String
        let url: String
        let editing: Bool
    }

    enum Mode: String { case preview, source }

    fileprivate(set) var bridge: EditorBridge?
    fileprivate weak var webView: EditorHostWebView?
    fileprivate weak var container: EditorContainerView?

    /// The default entry blocks network images; the opt-in entry admits https images.
    var entryURL: URL {
        remoteImagesAllowed ? URL(string: "colamd-app://app/index-remote.html")! : EditorBridge.entryURL
    }
    /// The newest text the page reported (dirtyChanged carries it): the conflict
    /// dialog hands it back to the store as "my version".
    private(set) var latestText: String?

    // MARK: Swift → JS

    @discardableResult
    func dispatch(_ event: String, _ payload: [String: Any] = [:]) async -> Any? {
        guard let bridge else { return nil }
        return await bridge.dispatch(event, payload)
    }

    func command(_ id: String, _ payload: [String: Any]? = nil) {
        if id == "link" {
            Task { await beginLink() }
            return
        }
        var body: [String: Any] = ["id": id]
        if let payload { body["payload"] = payload }
        Task { await dispatch("mobile-command", body) }
    }

    /// 「链接」: ask the page what to edit (the selection, or the link the caret is in),
    /// then raise the native sheet. Nothing is written until the sheet confirms.
    func beginLink() async {
        let context = await dispatch("mobile-command", ["id": "linkContext"]) as? [String: Any] ?? [:]
        let from = (context["from"] as? NSNumber)?.intValue ?? 0
        let to = (context["to"] as? NSNumber)?.intValue ?? from
        barModel.formatOpen = false
        linkRequest = LinkRequest(
            from: from, to: to,
            text: context["text"] as? String ?? "",
            url: context["url"] as? String ?? "",
            editing: context["editing"] as? Bool ?? false
        )
    }

    /// The sheet confirmed: write `[text](url)` over the remembered range, caret after it.
    func finishLink(_ request: LinkRequest, text: String, url: String) {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        linkRequest = nil
        guard !trimmed.isEmpty else { focus(); return }
        Task {
            await dispatch("mobile-command", ["id": "insertLink", "payload": [
                "text": text, "url": trimmed, "from": request.from, "to": request.to,
            ]])
            focus()
        }
    }

    func focus() { command("focus") }

    func setMode(_ next: Mode) {
        Task {
            let result = await dispatch("set-mode", ["mode": next.rawValue]) as? [String: Any]
            if let raw = result?["mode"] as? String, let mode = Mode(rawValue: raw) { self.mode = mode }
        }
    }

    func toggleMode() { setMode(mode == .preview ? .source : .preview) }

    func jump(to heading: Heading) { command("jumpToLine", ["line": heading.line]) }

    /// Runs a search; returns (count, current index) for the native find bar.
    func search(_ query: String, forward: Bool) async -> (count: Int, index: Int) {
        let result = await dispatch("search", ["query": query, "forward": forward]) as? [String: Any]
        let count = (result?["count"] as? NSNumber)?.intValue ?? 0
        let index = (result?["index"] as? NSNumber)?.intValue ?? -1
        return (count, index)
    }

    func closeSearch() { Task { await dispatch("search-close") } }

    /// Write whatever is in the canvas now and return the page's own view of it.
    @discardableResult
    func flushSave() async -> [String: Any]? {
        await dispatch("mobile-command", ["id": "flushSave"]) as? [String: Any]
    }

    func captureDraft() async -> String? {
        let draft = await dispatch("mobile-command", ["id": "captureDraft"]) as? [String: Any]
        return (draft?["text"] as? String) ?? latestText
    }

    func hideKeyboard() {
        command("hideKeyboard")
        webView?.endEditing(true)
    }

    func applyAppearance(_ palette: ThemePalette, fontSize: ReaderFontSize) {
        webView?.paint(palette)
        Task {
            await dispatch("appearance-changed", [
                "theme": palette.webTheme,
                "colorScheme": palette.isDark ? "dark" : "light",
                "fontSize": fontSize.rawValue,
            ])
        }
    }

    func reloadCanvas() {
        isReady = false
        editorFocused = false
        container?.editorFocused = false
        webView?.load(URLRequest(url: entryURL))
    }

    /// The user confirmed: rebuild the page from the opt-in entry. The draft survives
    /// the rebuild (getBootstrap hands it back under the new page generation).
    func allowRemoteImages() async -> Bool {
        guard !remoteImagesAllowed else { return true }
        let saved = await flushSave()
        guard saved?["ok"] as? Bool == true else { return false }
        remoteImagesAllowed = true
        reloadCanvas()
        return true
    }

    // MARK: JS → Swift (notifications)

    fileprivate func receive(_ method: String, _ body: [String: Any]) {
        switch method {
        case "rendererReady":
            isReady = true
            container?.republish()
        case "focusChanged":
            let focused = body["focused"] as? Bool ?? false
            editorFocused = focused
            container?.editorFocused = focused
            if !focused, barModel.formatOpen { barModel.formatOpen = false }
            if focused { DispatchQueue.main.async { SmartPunctuationGuard.apply() } }
        case "dirtyChanged":
            if let dirty = body["dirty"] as? Bool { isDirty = dirty }
            if let text = body["text"] as? String { latestText = text }
        case "outlineChanged":
            let items = (body["headings"] as? [[String: Any]]) ?? []
            headings = items.enumerated().compactMap { index, item in
                guard let title = item["title"] as? String,
                      let level = (item["level"] as? NSNumber)?.intValue,
                      let line = (item["line"] as? NSNumber)?.intValue else { return nil }
                return Heading(id: index, level: level, title: title, line: line)
            }
        case "statsChanged":
            stats = Stats(
                chars: (body["chars"] as? NSNumber)?.intValue ?? 0,
                words: (body["words"] as? NSNumber)?.intValue ?? 0,
                paragraphs: (body["paragraphs"] as? NSNumber)?.intValue ?? 0
            )
        case "openExternal":
            // Only real web and mail links leave the app; anything else stays inert.
            guard let raw = body["url"] as? String, let url = URL(string: raw),
                  let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else { return }
            UIApplication.shared.open(url)
        case "openLink":
            guard let href = body["href"] as? String else { return }
            openLink(href)
        case "selectionChanged":
            barModel.heading = (body["heading"] as? NSNumber)?.intValue ?? 0
            barModel.inCode = body["code"] as? Bool ?? false
            barModel.inLink = body["link"] as? Bool ?? false
        default:
            break
        }
    }

    fileprivate func keyboardChanged(visible: Bool) {
        if keyboardVisible != visible { keyboardVisible = visible }
        if !visible, barModel.formatOpen { barModel.formatOpen = false }
    }

    /// Web and mail addresses leave the app; a relative path to a document opens it
    /// here (the screen flushes the current one first). Anything else stays inert.
    func openLink(_ href: String) {
        let trimmed = href.trimmingCharacters(in: .whitespacesAndNewlines)
        if let url = URL(string: trimmed), let scheme = url.scheme?.lowercased() {
            if ["http", "https", "mailto"].contains(scheme) { UIApplication.shared.open(url) }
            return
        }
        if trimmed.hasPrefix("//") { return }
        onOpenDocumentLink?(trimmed)
    }
}

/// The WKWebView that hosts the canvas.
///
/// The outer scroll view is locked: all scrolling belongs to CodeMirror's own
/// scroller (or the source textarea). Otherwise WebKit's focus auto-scroll pushes
/// the whole page off the top edge when the keyboard comes up.
///
/// Nothing here touches WebKit's internal views: the keyboard bar is an ordinary
/// app view owned by `EditorContainerView`, placed with the public keyboard layout
/// guide. WebKit's own input accessory stays as the system shows it.
final class EditorHostWebView: WKWebView, UIScrollViewDelegate {
    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        scrollView.isScrollEnabled = false
        scrollView.bounces = false
        scrollView.alwaysBounceVertical = false
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.showsVerticalScrollIndicator = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.keyboardDismissMode = .none
        scrollView.delegate = self
        isOpaque = false
        allowsLinkPreview = false
        if #available(iOS 16.4, *) { isInspectable = Self.inspectable }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    #if DEBUG
    static let inspectable = true
    #else
    static let inspectable = false
    #endif

    func paint(_ palette: ThemePalette) {
        backgroundColor = palette.paperUIColor
        scrollView.backgroundColor = palette.paperUIColor
        underPageBackgroundColor = palette.paperUIColor
        overrideUserInterfaceStyle = palette.isDark ? .dark : .light
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scrollView.contentOffset != .zero { scrollView.contentOffset = .zero }
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { nil }
}

/// The canvas plus the app's own 44pt keyboard bar.
///
/// The bar sits on `keyboardLayoutGuide` (Apple: "Adjusting your layout with
/// keyboard layout guide"), so it follows the keyboard, its animation, rotation and
/// split view without reading any WebKit internals. It shows only while the page
/// holds the caret and the keyboard is docked at the bottom edge; with a floating
/// iPad keyboard it stays hidden. Whatever the system shows above the keys (WebKit's
/// form bar, the iPad shortcut bar) is part of the guide, so the bar stacks on top.
///
/// The covered height sent to the page is measured from the topmost thing that
/// covers the canvas: the bar's top edge when it shows, otherwise the keyboard's,
/// and only where it actually reaches the canvas's bottom edge. It is recomputed on
/// every layout pass (keyboard frames, rotation, split view resizes).
final class EditorContainerView: UIView {
    let webView: EditorHostWebView
    private var bar: KeyboardAccessoryHost?
    private var barConstraints: [NSLayoutConstraint] = []

    var barEnabled = true { didSet { if barEnabled != oldValue { setNeedsLayout() } } }
    var editorFocused = false { didSet { if editorFocused != oldValue { setNeedsLayout() } } }
    /// From keyboard notifications: the guide alone cannot tell "hidden" from "docked, 0pt".
    private var keyboardShown = false
    private var observers: [NSObjectProtocol] = []
    private var lastInset: CGFloat = -1
    private var lastVisible: Bool?

    /// (covered height in points, software keyboard up)
    var onInsetChange: ((CGFloat, Bool) -> Void)?

    init(webView: EditorHostWebView) {
        self.webView = webView
        super.init(frame: .zero)
        webView.translatesAutoresizingMaskIntoConstraints = true
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.frame = bounds
        addSubview(webView)
        keyboardLayoutGuide.followsUndockedKeyboard = true

        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] note in
            let frame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue ?? .null
            MainActor.assumeIsolated { self?.keyboardWillChange(to: frame) }
        })
        observers.append(center.addObserver(forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.keyboardWillChange(to: .null) }
        })
        // Another field taking the keyboard (find bar) may not move the keyboard at all:
        // look again at who owns it.
        for name in [UITextField.textDidBeginEditingNotification, UITextField.textDidEndEditingNotification,
                     UIResponder.keyboardDidShowNotification, UIResponder.keyboardDidChangeFrameNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.setNeedsLayout() }
            })
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    func tearDown() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers.removeAll()
        onInsetChange = nil
    }

    func setBar(_ host: KeyboardAccessoryHost?) {
        guard host !== bar else { return }
        bar?.removeFromSuperview()
        NSLayoutConstraint.deactivate(barConstraints)
        barConstraints = []
        bar = host
        guard let host else { setNeedsLayout(); return }
        host.translatesAutoresizingMaskIntoConstraints = false
        host.isHidden = true
        addSubview(host)
        barConstraints = [
            // The canvas's width, not the keyboard's: on iPad the keyboard spans the
            // window while the canvas is only the split view's detail column.
            host.leadingAnchor.constraint(equalTo: leadingAnchor),
            host.trailingAnchor.constraint(equalTo: trailingAnchor),
            host.bottomAnchor.constraint(equalTo: keyboardLayoutGuide.topAnchor),
            // 44pt, or 44pt plus the 「Aa」 tray: the host owns it and re-measures on change.
            host.heightConstraint,
        ]
        NSLayoutConstraint.activate(barConstraints)
        host.onHeightChange = { [weak self] in
            self?.setNeedsLayout()
            self?.layoutIfNeeded()
        }
        setNeedsLayout()
    }

    private func keyboardWillChange(to screenFrame: CGRect) {
        var shown = false
        if !screenFrame.isNull, screenFrame.height > 0, let window {
            let local = window.convert(screenFrame, from: window.screen.coordinateSpace)
            shown = local.intersects(window.bounds)
        }
        keyboardShown = shown
        setNeedsLayout()
        layoutIfNeeded()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        recompute()
    }

    private func recompute() {
        let keyboard = keyboardLayoutGuide.layoutFrame
        let reachesBottom = keyboard.maxY >= bounds.maxY - 1 && keyboard.height > 0
        // Docked: spans the canvas's width and sits on the bottom edge. A floating or split iPad
        // keyboard is narrower or lifted, and gets no bar.
        let docked = keyboardShown && reachesBottom && keyboard.width >= bounds.width - 1
        // The page's focus alone is not enough: WebKit keeps DOM focus when another
        // field (the find bar) takes the keyboard. The web view must own it too.
        let showBar = docked && barEnabled && editorFocused && bar != nil && webViewOwnsKeyboard()
        if let bar, bar.isHidden == showBar {
            bar.isHidden = !showBar
            if showBar { bar.layoutIfNeeded() }
        }

        var coverTop = bounds.maxY
        if showBar, let bar {
            coverTop = keyboard.minY - bar.heightConstraint.constant
        } else if keyboardShown, reachesBottom {
            // Floating keyboards that do not touch the bottom edge cover nothing below
            // them: the page keeps its full height and keeps the caret in view itself.
            coverTop = keyboard.minY
        }
        let inset = max(0, webView.frame.maxY - max(coverTop, webView.frame.minY)).rounded()
        // With a hardware keyboard only the shortcut row shows: still inset by it,
        // but it does not count as "the keyboard is up".
        let visible = keyboardShown && reachesBottom && keyboard.height > 60
        if inset != lastInset || visible != lastVisible {
            lastInset = inset
            lastVisible = visible
            onInsetChange?(inset, visible)
        }
    }

    private func webViewOwnsKeyboard() -> Bool {
        guard let view = FirstResponder.current() as? UIView else { return false }
        return view === webView || view.isDescendant(of: webView)
    }

    /// Send the current inset again (a fresh page starts from zero).
    func republish() {
        lastInset = -1
        lastVisible = nil
        setNeedsLayout()
        layoutIfNeeded()
    }

    override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
        super.traitCollectionDidChange(previousTraitCollection)
        setNeedsLayout()
    }
}

/// Smart punctuation, native half (the page sets autocorrect/autocapitalize/
/// spellcheck off on the editable). Straight quotes and `--` must survive for
/// YAML, table rules and code fences. The responder that holds the caret is found
/// through the public responder chain and switched off through the public
/// `UITextInputTraits` setters, only where it answers to them; WebKit may rebuild
/// its traits on the next focus, so this runs again every time the page takes focus.
@MainActor
enum SmartPunctuationGuard {
    static func apply() {
        guard let responder = FirstResponder.current() else { return }
        let settings: [(selector: String, key: String, value: Int)] = [
            ("setSmartQuotesType:", "smartQuotesType", UITextSmartQuotesType.no.rawValue),
            ("setSmartDashesType:", "smartDashesType", UITextSmartDashesType.no.rawValue),
            ("setSmartInsertDeleteType:", "smartInsertDeleteType", UITextSmartInsertDeleteType.no.rawValue),
        ]
        for setting in settings where responder.responds(to: Selector(setting.selector)) {
            responder.setValue(setting.value, forKey: setting.key)
        }
    }

}

/// The current first responder, through the public responder chain: an action sent
/// to nil reaches it first.
@MainActor
enum FirstResponder {
    private static weak var found: UIResponder?

    static func current() -> UIResponder? {
        found = nil
        UIApplication.shared.sendAction(#selector(UIResponder.colamd_reportFirstResponder), to: nil, from: nil, for: nil)
        return found
    }

    fileprivate static func report(_ responder: UIResponder) { found = responder }
}

extension UIResponder {
    @objc fileprivate func colamd_reportFirstResponder() {
        MainActor.assumeIsolated { FirstResponder.report(self) }
    }
}

/// SwiftUI wrapper: one canvas per opened document (the screen keys it by document id).
struct EditorWebView: UIViewRepresentable {
    @EnvironmentObject private var store: DocumentStore
    @ObservedObject var controller: EditorCanvasController
    let palette: ThemePalette
    let fontSize: ReaderFontSize
    /// The 键盘快捷条 switch: on = our bar rides on the keyboard, off = no bar of ours.
    let keyboardBarEnabled: Bool
    let requestDirectory: (URL) async -> Bool

    func makeCoordinator() -> Coordinator { Coordinator(controller: controller) }

    func makeUIView(context: Context) -> EditorContainerView {
        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.websiteDataStore = .nonPersistent()
        configuration.dataDetectorTypes = []
        configuration.suppressesIncrementalRendering = false
        configuration.ignoresViewportScaleLimits = false
        configuration.allowsInlineMediaPlayback = true

        // First frame: the page reads this before any stylesheet loads (src/ios/index.html).
        let boot: [String: Any] = [
            "theme": palette.webTheme,
            "bgColor": palette.paperHex,
            "fontSize": fontSize.rawValue,
            "colorScheme": palette.isDark ? "dark" : "light",
        ]
        if let data = try? JSONSerialization.data(withJSONObject: boot), let json = String(data: data, encoding: .utf8) {
            configuration.userContentController.addUserScript(WKUserScript(
                source: "window.__COLAMD_BOOTSTRAP__ = \(json);",
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            ))
        }

        let bridge = EditorBridge(store: store)
        bridge.install(on: configuration)
        bridge.onNotify = { [weak controller] method, body in
            controller?.receive(method, body)
        }
        bridge.onRequestParentDirectoryAccess = requestDirectory

        let webView = EditorHostWebView(frame: .zero, configuration: configuration)
        webView.paint(palette)
        webView.navigationDelegate = context.coordinator
        webView.accessibilityIdentifier = "editor.canvas"
        bridge.attach(webView)

        let container = EditorContainerView(webView: webView)
        container.backgroundColor = palette.paperUIColor
        container.onInsetChange = { [weak controller] inset, visible in
            guard let controller else { return }
            controller.keyboardChanged(visible: visible)
            Task { await controller.dispatch("keyboard-inset", ["height": inset]) }
        }

        controller.bridge = bridge
        controller.webView = webView
        controller.container = container
        context.coordinator.container = container
        context.coordinator.updateAccessory(enabled: keyboardBarEnabled, palette: palette)

        webView.load(URLRequest(url: controller.entryURL))
        return container
    }

    func updateUIView(_ container: EditorContainerView, context: Context) {
        context.coordinator.controller = controller
        container.backgroundColor = palette.paperUIColor
        context.coordinator.updateAccessory(enabled: keyboardBarEnabled, palette: palette)
        controller.bridge?.onRequestParentDirectoryAccess = requestDirectory
    }

    static func dismantleUIView(_ container: EditorContainerView, coordinator: Coordinator) {
        container.tearDown()
        let webView = container.webView
        webView.navigationDelegate = nil
        webView.stopLoading()
        // WKUserContentController retains its handlers: break the bridge ↔ view cycle.
        webView.configuration.userContentController.removeAllScriptMessageHandlers()
        webView.configuration.userContentController.removeAllUserScripts()
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        var controller: EditorCanvasController
        weak var container: EditorContainerView?
        private var accessory: KeyboardAccessoryHost?

        init(controller: EditorCanvasController) {
            self.controller = controller
        }

        // MARK: Keyboard bar

        func updateAccessory(enabled: Bool, palette: ThemePalette) {
            guard let container else { return }
            container.barEnabled = enabled
            guard enabled else {
                container.setBar(nil)
                return
            }
            let onCommand: (String, [String: Any]?) -> Void = { [weak self] id, payload in self?.controller.command(id, payload) }
            let onDismiss: () -> Void = { [weak self] in self?.controller.hideKeyboard() }
            if let accessory {
                accessory.update(palette: palette, onCommand: onCommand, onDismiss: onDismiss)
            } else {
                accessory = KeyboardAccessoryHost(model: controller.barModel, palette: palette, onCommand: onCommand, onDismiss: onDismiss)
            }
            container.setBar(accessory)
        }

        // MARK: Navigation

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if url.scheme == "colamd-app" { return .allow }
            if action.navigationType == .linkActivated,
               let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) {
                await UIApplication.shared.open(url)
            }
            return .cancel
        }

        /// iOS kills a background WebContent process under memory pressure. Reload:
        /// the page asks the store for the document (draft included) on boot, under a
        /// new page generation.
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            controller.reloadCanvas()
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            container?.republish()
        }
    }
}
