import SwiftUI
import UIKit

/// Native colours for the SwiftUI shell, derived from the same theme variables and
/// the same mixing formulas the web themes use (src/renderer/themes/base.css), so
/// the navigation bar, drawers and find bar sit on the page as one surface.
///
/// design.md: 外壳是外壳色，文档是纸色；所有颜色从主题变量派生；控件默认背景透明；
/// 强调色只属于正文链接，不进外壳；弱化色只给次要文字与次要图标。
struct ThemePalette: Equatable {
    /// The theme id the web canvas should load (`.system` resolved to light/dark).
    let webTheme: String
    let isDark: Bool

    /// --bg-color: the document's paper.
    let paper: Color
    /// --text-color.
    let ink: Color
    /// --text-secondary.
    let secondary: Color
    /// --text-muted.
    let muted: Color
    /// --link-color. Document links only; the shell never wears it.
    let link: Color
    /// --chrome-bg = mix(text 6%, bg): the shell surface.
    let shell: Color
    /// --chrome-bg-hover = mix(text 6%, chrome-bg): the selected capsule and pressed state.
    let capsule: Color
    /// --shell-line = mix(text 5%, chrome-bg): every seam, one opaque weight.
    let line: Color
    /// Decorative glyphs only (row icons, the search glyph): --text-muted, opaque.
    /// The desktop's 55% row-icon mix fell to about 2:1 on the shell, which reads as
    /// disabled on a phone.
    let icon: Color
    /// Every live control in the shell (back, outline, source, more, find buttons):
    /// --text-secondary, opaque. At least 4:1 against the shell in all twelve themes.
    let control: Color
    /// A sheet lifted off the paper (library cards): lighter than the paper on light
    /// themes, a step up from it on dark ones.
    let card: Color

    /// Exact paper as a hex string for the first-frame pin in the web canvas.
    let paperHex: String
    let paperUIColor: UIColor

    var colorScheme: ColorScheme { isDark ? .dark : .light }

    static func resolve(_ theme: ReaderTheme, system: ColorScheme) -> ThemePalette {
        let id: String
        switch theme {
        case .system: id = system == .dark ? "dark" : "light"
        default: id = theme.rawValue
        }
        return palette(for: id)
    }

    /// The library's palette: ColaMD's warm paper when following a light system,
    /// otherwise the chosen theme, so a dark theme never opens onto a bright home.
    static func home(_ theme: ReaderTheme, system: ColorScheme) -> ThemePalette {
        if theme == .system && system == .light { return palette(for: "home") }
        return resolve(theme, system: system)
    }

    static func palette(for id: String) -> ThemePalette {
        let v = variables[id] ?? variables["light"]!
        let chrome = v.text.mixed(0.06, over: v.bg)
        return ThemePalette(
            webTheme: id == "home" ? "light" : id,
            isDark: v.isDark,
            paper: v.bg.color,
            ink: v.text.color,
            secondary: v.secondary.color,
            muted: v.muted.color,
            link: v.link.color,
            shell: chrome.color,
            capsule: v.text.mixed(0.06, over: chrome).color,
            line: v.text.mixed(0.05, over: chrome).color,
            icon: v.muted.color,
            control: v.secondary.color,
            card: (v.isDark ? v.text.mixed(0.07, over: v.bg) : RGB(r: 1, g: 1, b: 1).mixed(0.6, over: v.bg)).color,
            paperHex: v.bg.hex,
            paperUIColor: v.bg.uiColor
        )
    }

    // MARK: - Theme variables (src/renderer/themes/base.css + premium.css)

    private struct Vars {
        let bg: RGB
        let text: RGB
        let secondary: RGB
        let muted: RGB
        let link: RGB
        let isDark: Bool
    }

    private static let variables: [String: Vars] = [
        "light": Vars(bg: "#ffffff", text: "#24292f", secondary: "#656d76", muted: "#656d76", link: "#0969da", isDark: false),
        "dark": Vars(bg: "#0d1117", text: "#e6edf3", secondary: "#aab3bd", muted: "#8b949e", link: "#58a6ff", isDark: true),
        "elegant": Vars(bg: "#f0edea", text: "#2c2c2c", secondary: "#6c6c6c", muted: "#777777", link: "#bc4424", isDark: false),
        "sepia": Vars(bg: "#f6efe0", text: "#4f4032", secondary: "#7b6b54", muted: "#9a8a72", link: "#9c5e29", isDark: false),
        "notion": Vars(bg: "#ffffff", text: "#37352f", secondary: "#777674", muted: "#9b9a97", link: "#37352f", isDark: false),
        "bear": Vars(bg: "#ffffff", text: "#262626", secondary: "#767676", muted: "#8a8a8a", link: "#d43d2a", isDark: false),
        "writer": Vars(bg: "#fcfcfa", text: "#1a1a1a", secondary: "#757571", muted: "#8e8e8a", link: "#3b6ec4", isDark: false),
        "solarized-dark": Vars(bg: "#002b36", text: "#c2d5d7", secondary: "#a4bbc3", muted: "#586e75", link: "#3093da", isDark: true),
        "nord": Vars(bg: "#2e3440", text: "#d8dee9", secondary: "#aebdd4", muted: "#7d8ba1", link: "#88c0d0", isDark: true),
        "gruvbox": Vars(bg: "#282828", text: "#ebdbb2", secondary: "#c5b5a5", muted: "#928374", link: "#83a598", isDark: true),
        "dracula": Vars(bg: "#282a36", text: "#f8f8f2", secondary: "#afb7db", muted: "#7f86a8", link: "#bd93f9", isDark: true),
        "midnight": Vars(bg: "#000000", text: "#d6d6d6", secondary: "#b1b1b1", muted: "#7a7a7a", link: "#0a84ff", isDark: true),
        // The upstream iOS library's warm paper (ReaderPalette in the original prototype).
        "home": Vars(bg: "#faf6f0", text: "#29251f", secondary: "#6e665e", muted: "#6e665e", link: "#f15d2e", isDark: false),
    ]

    /// ColaMD's brand mark under the library title. The only accent in the shell,
    /// and it is a logo, not a control colour.
    static let brand = Color(red: 0.945, green: 0.365, blue: 0.18)

    /// 陶土红: the library's one primary action (新建文档). Deeper than the brand mark
    /// so its white 17pt semibold label reads clearly (≈ 4.4:1, above the 3:1 large-text bar).
    static let primaryAction = Color(red: 0.769, green: 0.341, blue: 0.227)
}

/// An opaque sRGB colour that mixes the way CSS `color-mix(in srgb, …)` does.
struct RGB: Equatable, ExpressibleByStringLiteral {
    let r: Double
    let g: Double
    let b: Double

    init(r: Double, g: Double, b: Double) {
        self.r = r; self.g = g; self.b = b
    }

    init(stringLiteral hex: String) {
        var value = hex.trimmingCharacters(in: .whitespaces)
        if value.hasPrefix("#") { value.removeFirst() }
        if value.count == 3 { value = value.map { "\($0)\($0)" }.joined() }
        let n = UInt32(value, radix: 16) ?? 0
        r = Double((n >> 16) & 0xff) / 255
        g = Double((n >> 8) & 0xff) / 255
        b = Double(n & 0xff) / 255
    }

    /// color-mix(in srgb, self p, base): `p` of self over the rest of `base`.
    func mixed(_ p: Double, over base: RGB) -> RGB {
        RGB(r: r * p + base.r * (1 - p), g: g * p + base.g * (1 - p), b: b * p + base.b * (1 - p))
    }

    var color: Color { Color(.sRGB, red: r, green: g, blue: b, opacity: 1) }
    var uiColor: UIColor { UIColor(red: r, green: g, blue: b, alpha: 1) }
    var hex: String {
        String(format: "#%02x%02x%02x", Int((r * 255).rounded()), Int((g * 255).rounded()), Int((b * 255).rounded()))
    }
}

// MARK: - Environment

private struct ThemePaletteKey: EnvironmentKey {
    static let defaultValue = ThemePalette.palette(for: "home")
}

extension EnvironmentValues {
    var palette: ThemePalette {
        get { self[ThemePaletteKey.self] }
        set { self[ThemePaletteKey.self] = newValue }
    }
}

/// A shell icon button: transparent at rest, the capsule colour while pressed,
/// a 44pt hit area around a quiet glyph (design.md: 控件默认背景透明；热区不小于 24×24).
struct ShellIconButtonStyle: ButtonStyle {
    @Environment(\.palette) private var palette
    var active = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 16, weight: .regular))
            .foregroundStyle(active ? palette.ink : palette.control)
            .frame(width: 40, height: 34)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(configuration.isPressed || active ? palette.capsule : .clear)
            )
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
    }
}
