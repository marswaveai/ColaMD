import SwiftUI

@main
struct ColaMDReaderApp: App {
    @StateObject private var store = ColaMDReaderApp.makeStore()

    var body: some Scene {
        WindowGroup {
            ReaderHomeView()
                .environmentObject(store)
                .onOpenURL { url in
                    // A file sent from another app replaces the open document only once
                    // that document is safely written; otherwise the editor stays.
                    Task { await store.leaveThenOpen([url]) }
                }
                .task {
                    // A first launch is never an empty screen: the sample is a real,
                    // editable file in 「我的 iPhone › ColaMD」.
                    await store.ensureWelcomeSampleIfNeeded()
                }
        }
    }

    /// UI tests launch with `-colamd-uitest`: a throwaway preferences suite and
    /// Documents folder, so every run starts from the same first-launch state and
    /// never touches the real library.
    private static func makeStore() -> DocumentStore {
        guard ProcessInfo.processInfo.arguments.contains("-colamd-uitest") else { return DocumentStore() }
        let suite = "colamd.uitest"
        UserDefaults().removePersistentDomain(forName: suite)
        let defaults = UserDefaults(suiteName: suite) ?? .standard
        let docs = FileManager.default.temporaryDirectory.appendingPathComponent("uitest-documents", isDirectory: true)
        try? FileManager.default.removeItem(at: docs)
        try? FileManager.default.createDirectory(at: docs, withIntermediateDirectories: true)
        if let theme = ProcessInfo.processInfo.environment["COLAMD_UITEST_THEME"] {
            defaults.set(theme, forKey: "colamd.reader.theme")
        }
        return DocumentStore(defaults: defaults, documentsDirectory: docs)
    }
}
