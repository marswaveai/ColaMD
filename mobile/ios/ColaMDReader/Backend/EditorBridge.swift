import Foundation
import WebKit

@MainActor
final class EditorBridge: NSObject, WKScriptMessageHandlerWithReply, WKScriptMessageHandler {
    static let entryURL = URL(string: "colamd-app://app/index.html")!

    var onNotify: ((_ method: String, _ body: [String: Any]) -> Void)?
    var onRequestParentDirectoryAccess: ((URL) async -> Bool)?

    private let store: DocumentStore
    private weak var webView: WKWebView?
    private var bridgeID: UUID?

    init(store: DocumentStore) {
        self.store = store
    }

    func install(on configuration: WKWebViewConfiguration) {
        let controller = configuration.userContentController
        controller.addScriptMessageHandler(self, contentWorld: .page, name: "colamd")
        controller.add(self, contentWorld: .page, name: "colamdNotify")
        configuration.setURLSchemeHandler(SchemeHandler(load: SchemeHandler.appResource), forURLScheme: "colamd-app")
        configuration.setURLSchemeHandler(SchemeHandler { [weak store] url in
            guard let store, let host = url.host, let id = UUID(uuidString: host) else {
                throw ReaderError.forbiddenPath
            }
            let path = try SchemeHandler.path(in: url)
            let ext = (path as NSString).pathExtension
            let mimeType = SchemeHandler.mimeType(forExtension: ext)
            guard mimeType.hasPrefix("image/") else { throw ReaderError.forbiddenPath }
            let data = try await store.readImage(path: path, documentID: id)
            return SchemeHandler.Resource(data: data, mimeType: mimeType)
        }, forURLScheme: "colamd-file")
    }

    func attach(_ webView: WKWebView) {
        self.webView = webView
        guard let bridgeID = store.attachEditor() else { return }
        self.bridgeID = bridgeID
        store.onBridgeEvent = { [weak self] event, payload in
            guard let self, self.store.acceptsEditor(bridgeID) else { throw ReaderError.stalePage }
            return try await self.dispatchToPage(event, payload) as? [String: Any]
        }
        store.requestParentDirectory = { [weak self] url in
            guard let self, self.store.acceptsEditor(bridgeID) else { return false }
            return await self.onRequestParentDirectoryAccess?(url) ?? false
        }
    }

    @discardableResult
    func dispatch(_ event: String, _ payload: [String: Any]) async -> Any? {
        do {
            return try await dispatchToPage(event, payload)
        } catch {
            NSLog("ColaMD editor dispatch failed: %@", error.localizedDescription)
            return nil
        }
    }

    private func dispatchToPage(_ event: String, _ payload: [String: Any]) async throws -> Any? {
        guard let webView else { throw ReaderError.stalePage }
        return try await webView.callAsyncJavaScript(
            """
            if (typeof window.__colamdIOSDispatch !== 'function') throw new Error('Editor is not ready')
            return await window.__colamdIOSDispatch(event, payload)
            """,
            arguments: ["event": event, "payload": payload], in: nil, contentWorld: .page
        )
    }

    func userContentController(
        _ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard let bridgeID, store.acceptsEditor(bridgeID) else {
            replyHandler(nil, ReaderError.stalePage.localizedDescription)
            return
        }
        guard let (method, params) = parse(message) else {
            replyHandler(nil, ReaderError.invalidBridgeMessage.localizedDescription)
            return
        }
        Task {
            do {
                guard store.acceptsEditor(bridgeID) else { throw ReaderError.stalePage }
                replyHandler(try await store.handleBridgeInvoke(method: method, body: params), nil)
            } catch {
                replyHandler(nil, error.localizedDescription)
            }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let bridgeID, store.acceptsEditor(bridgeID), let (method, params) = parse(message) else { return }
        do {
            try store.handleBridgeNotify(method: method, body: params)
            onNotify?(method, params)
        } catch {
            // One-way WebKit notifications have no reply handler.
            NSLog("ColaMD editor notification %@ rejected: %@", method, error.localizedDescription)
        }
    }

    private func parse(_ message: WKScriptMessage) -> (String, [String: Any])? {
        guard message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url, url.scheme == "colamd-app", url.host == "app",
              let payload = message.body as? [String: Any], let method = payload["method"] as? String,
              let params = payload["params"] as? [String: Any] else { return nil }
        return (method, params)
    }
}
