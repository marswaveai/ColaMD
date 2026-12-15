import Foundation
import XCTest
@testable import ColaMD_Reader

final class SecurityScopeLeaseTests: XCTestCase {
    func testBookmarkRoundTripLeavesFileAccessible() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appendingPathComponent("原文.md")
        let bytes = Data("# 月球".utf8)
        try bytes.write(to: file)
        let lease = SecurityScopeLease(file)
        let (resolved, stale) = try SecurityScopeLease.resolve(lease.bookmark())
        XCTAssertFalse(stale)
        XCTAssertEqual(resolved.url.standardizedFileURL.resolvingSymlinksInPath(), file.resolvingSymlinksInPath())
        XCTAssertEqual(try Data(contentsOf: resolved.url), bytes)
    }

    func testNestedRelativePathsWithinGrantedAncestor() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let folder = root.appendingPathComponent("notes")
        let images = folder.appendingPathComponent("img")
        try FileManager.default.createDirectory(at: images, withIntermediateDirectories: true)
        let file = images.appendingPathComponent("月 球.png")
        let bytes = Data([1, 2, 3])
        try bytes.write(to: file)
        let granted = try DocumentPaths.Directory(SecurityScopeLease(root))
        let resolved = try DocumentPaths.resolve("./img/月 球.png", relativeTo: folder, granted: granted)
        XCTAssertEqual(resolved.path, file.resolvingSymlinksInPath().path)
        XCTAssertEqual(try granted.readRegularFile(resolved, limit: 10), bytes)
    }

    func testRejectsParentAbsoluteAndSiblingPrefixPaths() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let grantRoot = root.appendingPathComponent("notes")
        try FileManager.default.createDirectory(at: grantRoot, withIntermediateDirectories: true)
        let granted = try DocumentPaths.Directory(SecurityScopeLease(grantRoot))
        for path in ["../secret.png", "img/../../secret.png", "/private/secret.png", "img\\..\\secret.png", "foo\0bar.png"] {
            XCTAssertThrowsError(try DocumentPaths.resolve(path, relativeTo: grantRoot, granted: granted), path)
        }
        XCTAssertFalse(granted.contains(root.appendingPathComponent("notes-outside/secret.png")))
    }

    func testRejectsSymlinkEscapeAndReplacementAfterValidation() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let folder = root.appendingPathComponent("notes")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let outside = root.appendingPathComponent("secret.png")
        try Data([7]).write(to: outside)
        let grant = try DocumentPaths.Directory(SecurityScopeLease(folder))
        let file = folder.appendingPathComponent("image.png")
        try Data([0]).write(to: file)
        let checked = try DocumentPaths.resolve("image.png", relativeTo: folder, granted: grant)

        try FileManager.default.removeItem(at: file)
        try FileManager.default.createSymbolicLink(at: file, withDestinationURL: outside)
        XCTAssertThrowsError(try DocumentPaths.resolve("image.png", relativeTo: folder, granted: grant))
        XCTAssertThrowsError(try grant.readRegularFile(checked, limit: 100))
    }

    @MainActor
    func testSchemeDecoderRejectsEncodedSeparatorsAndTraversal() throws {
        let traversal = try XCTUnwrap(URL(string: "colamd-file://doc/%2e%2e/secret.png"))
        let path = try SchemeHandler.path(in: traversal)
        XCTAssertThrowsError(try DocumentPaths.components(of: path))
        let separator = try XCTUnwrap(URL(string: "colamd-file://doc/img%2Fsecret.png"))
        XCTAssertThrowsError(try SchemeHandler.path(in: separator))
        let safe = try XCTUnwrap(URL(string: "colamd-file://doc/img/%E6%9C%88%20%E7%90%83.png"))
        XCTAssertEqual(try SchemeHandler.path(in: safe), "img/月 球.png")
        let literal = try XCTUnwrap(URL(string: "colamd-file://doc/%252e%252e.png"))
        XCTAssertEqual(try SchemeHandler.path(in: literal), "%2e%2e.png")
    }

    private func temporaryDirectory() throws -> URL {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }
}
