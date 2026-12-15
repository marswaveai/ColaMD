import Combine
import SwiftUI
import UIKit

/// What the keyboard bar shows beyond its keys: the format tray, the selection's
/// facts (from the page's selectionChanged) and the long-press hint.
@MainActor
final class KeyboardBarModel: ObservableObject {
    /// The 「Aa」 tray is open above the keys.
    @Published var formatOpen = false
    /// Heading level of the caret's line, 0 = 正文.
    @Published var heading = 0
    /// The caret is inside a code block: the code key reads 「跳出代码块」.
    @Published var inCode = false
    /// The caret is inside a link: the link key edits it.
    @Published var inLink = false
    /// The hint over the bar after a long press, cleared after a moment.
    @Published var hint: String?

    private var hintTask: Task<Void, Never>?

    func showHint(_ text: String) {
        hint = text
        hintTask?.cancel()
        hintTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            guard !Task.isCancelled else { return }
            self?.hint = nil
        }
    }
}

/// The Markdown bar that rides on top of the software keyboard.
///
/// It exists only while the keyboard is up (design.md: 无常驻工具栏), can be turned
/// off in the editor's menu, and never takes focus: SwiftUI buttons do not become
/// first responder, so the caret and the open IME composition stay in the page.
///
/// Keys say what they do in plain words: 「Aa」 opens a tray of 标题 1–6 / 正文 and
/// 粗体 / 斜体 / 删除线 / 高亮, so nobody has to know what `#` means; a long press on
/// any key shows a one-line hint, and VoiceOver reads the same hint.
///
/// It is an ordinary app view on the public `keyboardLayoutGuide` (see
/// `EditorContainerView`): the guide moves it with the keyboard, the container counts
/// it (tray included) in the page's --ios-kb-inset, and nothing reaches into WebKit's
/// views. iPad drops undo / redo: the system shortcut bar already has both.
struct KeyboardAccessoryBar: View {
    @Environment(\.palette) private var palette
    @ObservedObject var model: KeyboardBarModel
    let onCommand: (String, [String: Any]?) -> Void
    let onDismiss: () -> Void

    static let height: CGFloat = 44
    static let trayHeight: CGFloat = 112

    struct Item: Identifiable {
        let id: String
        let label: String
        let hint: String
        let symbol: String?
        let text: String?
    }

    static let allItems: [Item] = [
        Item(id: "undo", label: "撤销", hint: "撤销：退回上一步", symbol: "arrow.uturn.backward", text: nil),
        Item(id: "redo", label: "重做", hint: "重做：恢复刚才撤销的内容", symbol: "arrow.uturn.forward", text: nil),
        Item(id: "format", label: "格式", hint: "格式：标题 1–6、正文、粗体、斜体、删除线、高亮", symbol: nil, text: "Aa"),
        Item(id: "task", label: "待办", hint: "待办：把这一行变成可以打勾的清单", symbol: "checklist", text: nil),
        Item(id: "quote", label: "引用", hint: "引用：把这一段变成引用", symbol: "text.quote", text: nil),
        Item(id: "codeBlock", label: "代码块", hint: "代码块：插入一块放代码的区域", symbol: "curlybraces", text: nil),
        Item(id: "link", label: "链接", hint: "链接：给文字加上网址或另一篇文档", symbol: "link", text: nil),
        Item(id: "table", label: "表格", hint: "表格：插入一个两列的表格", symbol: "tablecells", text: nil),
    ]

    /// Undo / redo only where the system has none of its own above the keys (iPhone).
    static var items: [Item] {
        UIDevice.current.userInterfaceIdiom == .pad
            ? allItems.filter { $0.id != "undo" && $0.id != "redo" }
            : allItems
    }

    private static let dismissWidth: CGFloat = 48

    /// A long press shows the hint; the tap that ends it must not also run the key.
    /// The mark expires quickly, so a later real tap is never eaten when the system
    /// did not deliver a tap after the press.
    @State private var swallowTap: (id: String, at: Date)?

    private func shouldSwallow(_ id: String) -> Bool {
        defer { swallowTap = nil }
        guard let mark = swallowTap, mark.id == id else { return false }
        return Date().timeIntervalSince(mark.at) < 0.8
    }

    var body: some View {
        VStack(spacing: 0) {
            if model.formatOpen {
                FormatTray(model: model, onCommand: onCommand)
                    .frame(height: Self.trayHeight)
            }
            keyRow
        }
        // The UIKit host animates its own height; the key row stays on the keyboard edge.
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .overlay(alignment: .top) {
            if let hint = model.hint {
                Text(hint)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(palette.paper)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(Capsule().fill(palette.ink.opacity(0.92)))
                    .offset(y: -40)
                    .transition(.opacity)
                    .allowsHitTesting(false)
                    .accessibilityIdentifier("kbbar.hint")
            }
        }
        .animation(.easeOut(duration: 0.15), value: model.hint)
    }

    private var keyRow: some View {
        HStack(spacing: 0) {
            GeometryReader { proxy in
                let keyWidth = max(38, min(56, (proxy.size.width - 8) / CGFloat(Self.items.count)))
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 0) {
                        ForEach(Self.items) { item in
                            key(item, width: keyWidth)
                        }
                    }
                    .padding(.horizontal, 4)
                }
            }

            Rectangle()
                .fill(palette.line)
                .frame(width: 1, height: 22)

            Button {
                if shouldSwallow("dismiss") { return }
                onDismiss()
            } label: {
                Image(systemName: "keyboard.chevron.compact.down")
            }
            .buttonStyle(KeyboardKeyStyle(width: Self.dismissWidth))
            .simultaneousGesture(LongPressGesture(minimumDuration: 0.45).onEnded { _ in
                swallowTap = ("dismiss", Date())
                model.showHint("收起键盘")
            })
            .accessibilityLabel("收起键盘")
            .accessibilityIdentifier("kbbar.dismiss")
        }
        .frame(height: Self.height)
        .background(palette.shell)
        .overlay(alignment: .top) {
            Rectangle().fill(palette.line).frame(height: 1)
        }
    }

    private func key(_ item: Item, width: CGFloat) -> some View {
        let active = isActive(item)
        return Button {
            if shouldSwallow(item.id) { return }
            run(item)
        } label: {
            glyph(for: item)
        }
        .buttonStyle(KeyboardKeyStyle(width: width, active: active))
        .simultaneousGesture(LongPressGesture(minimumDuration: 0.45).onEnded { _ in
            swallowTap = (item.id, Date())
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            model.showHint(hint(for: item))
        })
        .accessibilityLabel(label(for: item))
        .accessibilityHint(hint(for: item))
        .accessibilityIdentifier("kbbar.\(item.id)")
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func run(_ item: Item) {
        switch item.id {
        case "format":
            model.formatOpen.toggle()
        default:
            onCommand(item.id, nil)
        }
    }

    private func isActive(_ item: Item) -> Bool {
        switch item.id {
        case "format": return model.formatOpen
        case "codeBlock": return model.inCode
        case "link": return model.inLink
        default: return false
        }
    }

    private func label(for item: Item) -> String {
        if item.id == "codeBlock", model.inCode { return "跳出代码块" }
        if item.id == "link", model.inLink { return "编辑链接" }
        return item.label
    }

    private func hint(for item: Item) -> String {
        if item.id == "codeBlock", model.inCode { return "跳出代码块：回到代码块下面继续写正文" }
        if item.id == "link", model.inLink { return "编辑链接：改这条链接的文字或地址" }
        return item.hint
    }

    @ViewBuilder
    private func glyph(for item: Item) -> some View {
        if item.id == "codeBlock", model.inCode {
            Image(systemName: "arrow.down.to.line")
        } else if let text = item.text {
            Text(text).font(.system(size: 17, weight: .semibold, design: .serif))
        } else if let symbol = item.symbol {
            Image(systemName: symbol)
        }
    }
}

/// 「Aa」: block styles in the top row (正文, 标题 1–6, each drawn at its own weight
/// so the hierarchy reads at a glance), inline marks in the bottom row.
private struct FormatTray: View {
    @Environment(\.palette) private var palette
    @ObservedObject var model: KeyboardBarModel
    let onCommand: (String, [String: Any]?) -> Void

    private struct Mark: Identifiable {
        let id: String
        let title: String
        let hint: String
    }

    private let marks: [Mark] = [
        Mark(id: "bold", title: "粗体", hint: "粗体：选中的字加粗，没选中就从这里开始加粗"),
        Mark(id: "italic", title: "斜体", hint: "斜体：选中的字变成斜体"),
        Mark(id: "strike", title: "删除线", hint: "删除线：在字中间画一道线"),
        Mark(id: "highlight", title: "高亮", hint: "高亮：像荧光笔一样标出重点"),
    ]

    var body: some View {
        VStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    blockChip(level: 0)
                    ForEach(1...6, id: \.self) { level in blockChip(level: level) }
                }
                .padding(.horizontal, 12)
            }
            .frame(height: 42)

            HStack(spacing: 6) {
                ForEach(marks) { mark in
                    Button {
                        onCommand(mark.id, nil)
                    } label: {
                        markGlyph(mark.id)
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(TrayChipStyle(selected: false))
                    .accessibilityLabel(mark.title)
                    .accessibilityHint(mark.hint)
                    .accessibilityIdentifier("format.\(mark.id)")
                }
            }
            .padding(.horizontal, 12)
        }
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(
            UnevenTopRoundedRectangle(radius: 14)
                .fill(palette.paper)
                .shadow(color: .black.opacity(palette.isDark ? 0.35 : 0.08), radius: 8, y: -2)
        )
        .overlay(alignment: .top) {
            UnevenTopRoundedRectangle(radius: 14)
                .stroke(palette.line, lineWidth: 1)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("format.tray")
    }

    private func blockChip(level: Int) -> some View {
        let selected = model.heading == level && !model.inCode
        return Button {
            onCommand("setHeading", ["level": level])
            model.heading = level
        } label: {
            Text(level == 0 ? "正文" : "标题 \(level)")
                .font(.system(size: level == 0 ? 15 : CGFloat(19 - level), weight: level == 0 ? .regular : (level <= 2 ? .bold : .semibold)))
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, 12)
        }
        .buttonStyle(TrayChipStyle(selected: selected))
        .accessibilityLabel(level == 0 ? "正文" : "标题 \(level)")
        .accessibilityHint(level == 0 ? "把这一行变回普通文字" : "把这一行变成第 \(level) 级标题，数字越小字越大")
        .accessibilityIdentifier(level == 0 ? "format.paragraph" : "format.h\(level)")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    @ViewBuilder
    private func markGlyph(_ id: String) -> some View {
        switch id {
        case "bold":
            Text("粗体").font(.system(size: 15, weight: .heavy))
        case "italic":
            Text("斜体").font(.system(size: 15)).italic()
        case "strike":
            Text("删除线").font(.system(size: 15)).strikethrough()
        default:
            Text("高亮").font(.system(size: 15, weight: .medium))
                .padding(.horizontal, 4)
                .background(RoundedRectangle(cornerRadius: 3).fill(Color(red: 1, green: 0.86, blue: 0.35).opacity(palette.isDark ? 0.45 : 0.75)))
        }
    }
}

/// Rounded top corners only (iOS 16 has no UnevenRoundedRectangle).
private struct UnevenTopRoundedRectangle: Shape {
    var radius: CGFloat
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: rect.maxY))
        path.addLine(to: CGPoint(x: rect.minX, y: rect.minY + radius))
        path.addQuadCurve(to: CGPoint(x: rect.minX + radius, y: rect.minY), control: CGPoint(x: rect.minX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.maxX - radius, y: rect.minY))
        path.addQuadCurve(to: CGPoint(x: rect.maxX, y: rect.minY + radius), control: CGPoint(x: rect.maxX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
        return path
    }
}

private struct TrayChipStyle: ButtonStyle {
    @Environment(\.palette) private var palette
    let selected: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(selected ? palette.paper : palette.ink)
            .frame(minHeight: 38)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(selected ? palette.ink : (configuration.isPressed ? palette.capsule : palette.shell))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(selected ? .clear : palette.line, lineWidth: 1)
            )
            .contentShape(Rectangle())
    }
}

/// Same quiet key everywhere: no fill at rest, the capsule colour while pressed or on.
private struct KeyboardKeyStyle: ButtonStyle {
    @Environment(\.palette) private var palette
    var width: CGFloat = 44
    var active = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 16, weight: .regular))
            .foregroundStyle(configuration.isPressed || active ? palette.ink : palette.secondary)
            .frame(width: min(40, width - 2), height: 34)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(configuration.isPressed || active ? palette.capsule : .clear)
            )
            .frame(width: width, height: 44)
            .contentShape(Rectangle())
    }
}

/// UIKit host for the bar, placed by `EditorContainerView` on the keyboard layout guide.
/// Its height follows the tray: 44pt, or 44pt plus the tray while 「Aa」 is open.
final class KeyboardAccessoryHost: UIView {
    private let hosting: UIHostingController<AnyView>
    let model: KeyboardBarModel
    private(set) var heightConstraint: NSLayoutConstraint!
    private var trayObserver: AnyCancellable?
    private var palette: ThemePalette
    private var onCommand: (String, [String: Any]?) -> Void
    private var onDismiss: () -> Void
    /// The container re-measures the covered height whenever the tray opens or closes.
    var onHeightChange: (() -> Void)?

    init(model: KeyboardBarModel, palette: ThemePalette, onCommand: @escaping (String, [String: Any]?) -> Void, onDismiss: @escaping () -> Void) {
        self.model = model
        self.palette = palette
        self.onCommand = onCommand
        self.onDismiss = onDismiss
        hosting = UIHostingController(rootView: AnyView(EmptyView()))
        super.init(frame: CGRect(x: 0, y: 0, width: 390, height: KeyboardAccessoryBar.height))
        backgroundColor = .clear
        if #available(iOS 16.4, *) { hosting.safeAreaRegions = [] }
        hosting.view.backgroundColor = .clear
        hosting.view.frame = bounds
        hosting.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(hosting.view)
        heightConstraint = heightAnchor.constraint(equalToConstant: KeyboardAccessoryBar.height)
        // Next turn of the main loop, never inside SwiftUI's button action: resizing the
        // hosting view while SwiftUI is mid-update left the bar's body stale (tray never drew).
        trayObserver = model.$formatOpen.removeDuplicates().receive(on: DispatchQueue.main).sink { [weak self] open in
            guard let self else { return }
            self.heightConstraint.constant = KeyboardAccessoryBar.height + (open ? KeyboardAccessoryBar.trayHeight : 0)
            self.superview?.setNeedsLayout()
            UIView.animate(withDuration: 0.18) { self.superview?.layoutIfNeeded() }
            self.onHeightChange?()
        }
        update(palette: palette, onCommand: onCommand, onDismiss: onDismiss)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    func update(palette: ThemePalette, onCommand: @escaping (String, [String: Any]?) -> Void, onDismiss: @escaping () -> Void) {
        self.palette = palette
        self.onCommand = onCommand
        self.onDismiss = onDismiss
        render()
    }

    private func render() {
        hosting.rootView = AnyView(
            KeyboardAccessoryBar(model: model, onCommand: onCommand, onDismiss: onDismiss)
                .environment(\.palette, palette)
        )
        overrideUserInterfaceStyle = palette.isDark ? .dark : .light
    }

    /// The hint bubble floats above the bar: let it draw there, but never take touches there.
    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        bounds.contains(point)
    }

    override var intrinsicContentSize: CGSize {
        CGSize(width: UIView.noIntrinsicMetric, height: heightConstraint.constant)
    }
}
