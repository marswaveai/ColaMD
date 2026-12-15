import Foundation
import UniformTypeIdentifiers
import WebKit

@MainActor
final class SchemeHandler: NSObject, WKURLSchemeHandler {
    struct Resource {
        let data: Data
        let mimeType: String
    }

    private struct Job {
        let token: UUID
        let task: Task<Void, Never>
    }

    private let load: (URL) async throws -> Resource
    private var jobs: [ObjectIdentifier: Job] = [:]

    init(load: @escaping (URL) async throws -> Resource) {
        self.load = load
    }

    deinit {
        for job in jobs.values { job.task.cancel() }
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url, urlSchemeTask.request.httpMethod == "GET" else {
            urlSchemeTask.didFailWithError(URLError(.unsupportedURL))
            return
        }

        let id = ObjectIdentifier(urlSchemeTask)
        let token = UUID()
        let task = Task { [weak self] in
            guard let load = self?.load else { return }
            let result: Result<Resource, Error>
            do {
                result = .success(try await load(url))
            } catch {
                result = .failure(error)
            }
            guard let self, self.jobs[id]?.token == token else { return }

            // WebKit can stop the request during a callback. Recheck after each call.
            defer {
                if self.jobs[id]?.token == token { self.jobs.removeValue(forKey: id) }
            }
            switch result {
            case let .success(resource):
                guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: [
                    "Content-Type": resource.mimeType,
                    "Content-Length": String(resource.data.count),
                    "Access-Control-Allow-Origin": "*",
                    "Cache-Control": "no-store"
                ]) else {
                    urlSchemeTask.didFailWithError(URLError(.badServerResponse))
                    return
                }
                urlSchemeTask.didReceive(response)
                guard self.jobs[id]?.token == token else { return }
                urlSchemeTask.didReceive(resource.data)
                guard self.jobs[id]?.token == token else { return }
                urlSchemeTask.didFinish()
            case let .failure(error):
                urlSchemeTask.didFailWithError(error)
            }
        }
        jobs[id] = Job(token: token, task: task)
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {
        jobs.removeValue(forKey: ObjectIdentifier(urlSchemeTask))?.task.cancel()
    }

    static func path(in url: URL) throws -> String {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.user == nil, parts.password == nil, parts.port == nil,
              parts.percentEncodedPath.hasPrefix("/") else {
            throw ReaderError.forbiddenPath
        }
        let encoded = parts.percentEncodedPath.dropFirst()
        return try encoded.split(separator: "/", omittingEmptySubsequences: false).map { segment in
            guard let decoded = segment.removingPercentEncoding,
                  !decoded.contains("/") else {
                throw ReaderError.forbiddenPath
            }
            return decoded
        }.joined(separator: "/")
    }

    static func appResource(_ url: URL) async throws -> Resource {
        guard url.host == "app", let resources = Bundle.main.resourceURL else {
            throw ReaderError.forbiddenPath
        }
        let path = try path(in: url)
        let parts = try DocumentPaths.components(of: path)
        guard !parts.isEmpty else { throw ReaderError.forbiddenPath }
        return try await Task.detached(priority: .userInitiated) {
            let root = resources.appendingPathComponent("EditorWeb", isDirectory: true)
                .standardizedFileURL.resolvingSymlinksInPath()
            let file = parts.reduce(root) { $0.appendingPathComponent($1) }
            return Resource(
                data: try DocumentPaths.readRegularFile(file, in: root, limit: 30 * 1024 * 1024),
                mimeType: mimeType(forExtension: file.pathExtension)
            )
        }.value
    }

    nonisolated static func mimeType(forExtension ext: String) -> String {
        switch ext.lowercased() {
        case "html": "text/html; charset=utf-8"
        case "js", "mjs": "text/javascript; charset=utf-8"
        case "css": "text/css; charset=utf-8"
        case "wasm": "application/wasm"
        case "svg": "image/svg+xml"
        case "woff": "font/woff"
        case "woff2": "font/woff2"
        default: UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
        }
    }
}
