import SwiftUI

/// The native find bar. It replaces the desktop's floating web search panel, which
/// on a phone sits under the keyboard, steals focus and zooms the page (its input
/// is 13px). The page still does the matching (`findTextMatches`, the same table-
/// aware search the desktop uses); this bar only drives it.
struct FindBar: View {
    @Environment(\.palette) private var palette
    @ObservedObject var controller: EditorCanvasController
    let onClose: () -> Void

    @State private var query = ""
    @State private var count = 0
    @State private var index = -1
    @State private var pending: Task<Void, Never>?
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 14))
                    .foregroundStyle(palette.icon)
                TextField("在文档中查找", text: $query)
                    .font(.system(size: 16))
                    .foregroundStyle(palette.ink)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .focused($focused)
                    .onSubmit { step(forward: true) }
                    .accessibilityIdentifier("findbar.field")
                if !query.isEmpty {
                    Text(countLabel)
                        .font(.system(size: 13).monospacedDigit())
                        .foregroundStyle(palette.muted)
                        .accessibilityIdentifier("findbar.count")
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 34)
            .background(palette.paper, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(palette.line, lineWidth: 1)
            }

            Button { step(forward: false) } label: { Image(systemName: "chevron.up") }
                .buttonStyle(ShellIconButtonStyle())
                .disabled(count == 0)
                .accessibilityLabel("上一个")
                .accessibilityIdentifier("findbar.prev")
            Button { step(forward: true) } label: { Image(systemName: "chevron.down") }
                .buttonStyle(ShellIconButtonStyle())
                .disabled(count == 0)
                .accessibilityLabel("下一个")
                .accessibilityIdentifier("findbar.next")
            Button("完成", action: close)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(palette.ink)
                .frame(minWidth: 44, minHeight: 44)
                .accessibilityIdentifier("findbar.done")
        }
        .padding(.leading, 12)
        .padding(.trailing, 6)
        .frame(height: 48)
        .background(palette.shell)
        .overlay(alignment: .bottom) { Rectangle().fill(palette.line).frame(height: 1) }
        .onAppear { focused = true }
        .onChange(of: query) { _ in
            // Typing searches as you go, a beat after the last key.
            pending?.cancel()
            pending = Task {
                try? await Task.sleep(nanoseconds: 180_000_000)
                guard !Task.isCancelled else { return }
                await run(forward: true)
            }
        }
        .onDisappear { pending?.cancel() }
    }

    private var countLabel: String {
        count == 0 ? "无结果" : "\(index + 1)/\(count)"
    }

    private func step(forward: Bool) {
        pending?.cancel()
        Task { await run(forward: forward) }
    }

    private func run(forward: Bool) async {
        let result = await controller.search(query, forward: forward)
        count = result.count
        index = result.index
    }

    private func close() {
        pending?.cancel()
        focused = false
        controller.closeSearch()
        onClose()
    }
}
