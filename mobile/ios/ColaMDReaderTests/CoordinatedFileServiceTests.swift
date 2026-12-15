import Foundation
import WebKit
import XCTest
@testable import ColaMD_Reader

final class CoordinatedFileServiceTests: XCTestCase {
    func testNoChangeDoesNotWriteToDisk() async throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appendingPathComponent("notes.md")
        let bytes = Data([0xEF, 0xBB, 0xBF]) + Data("---\r\nsubject: Moon\r\n---\r\n".utf8)
        try bytes.write(to: file)
        let originalTime = Date(timeIntervalSince1970: 1_600_000_000)
        try FileManager.default.setAttributes([.modificationDate: originalTime], ofItemAtPath: file.path)
        let service = CoordinatedFileService(recoveryDirectory: root.appendingPathComponent("Recovered"))
        let lease = SecurityScopeLease(file)
        let baseline = try await service.read(lease)

        guard case let .saved(snapshot) = try await service.save(baseline.text, matching: baseline, to: lease) else {
            return XCTFail("Expected unchanged disk contents")
        }
        XCTAssertEqual(snapshot.digest, baseline.digest)
        XCTAssertEqual(try Data(contentsOf: file), bytes)
        let actualTime = try FileManager.default.attributesOfItem(atPath: file.path)[.modificationDate] as? Date
        XCTAssertEqual(actualTime, originalTime)
    }

    func testIndependentWritersNeverOverwriteAnUnexpectedDiskVersion() async throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appendingPathComponent("notes.md")
        let recoveryDirectory = root.appendingPathComponent("Recovered")
        let bom = Data([0xEF, 0xBB, 0xBF])
        try (bom + Data("# 原文\r\n".utf8)).write(to: file)
        let serviceA = CoordinatedFileService(recoveryDirectory: recoveryDirectory)
        let serviceB = CoordinatedFileService(recoveryDirectory: recoveryDirectory)
        let lease = SecurityScopeLease(file)
        let baseline = try await serviceA.read(lease)

        async let first = serviceA.save("# 编辑 A\n", matching: baseline, to: lease)
        async let second = serviceB.save("# 编辑 B\n", matching: baseline, to: lease)
        let results = try await [first, second]
        let disk = try await serviceA.read(lease)
        XCTAssertTrue(["# 编辑 A\n", "# 编辑 B\n"].contains(disk.text))
        var recoveries: [URL] = []
        var saved = 0
        for result in results {
            switch result {
            case .saved: saved += 1
            case let .conflict(external, recovery):
                XCTAssertEqual(external.digest, disk.digest)
                recoveries.append(recovery)
            }
        }
        XCTAssertEqual(saved, 1)
        XCTAssertEqual(recoveries.count, 1)
        let losingText = disk.text == "# 编辑 A\n" ? "# 编辑 B\r\n" : "# 编辑 A\r\n"
        XCTAssertEqual(try Data(contentsOf: XCTUnwrap(recoveries.first)), bom + Data(losingText.utf8))
    }

    func testFailedRecoveryCannotOverwriteExternalEdit() async throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appendingPathComponent("notes.md")
        let invalidRecovery = root.appendingPathComponent("Recovered")
        try Data("file, not a directory".utf8).write(to: invalidRecovery)
        try Data("original".utf8).write(to: file)
        let service = CoordinatedFileService(recoveryDirectory: invalidRecovery)
        let lease = SecurityScopeLease(file)
        let baseline = try await service.read(lease)
        let external = Data("external edit".utf8)
        try external.write(to: file, options: .atomic)

        do {
            _ = try await service.save("dirty draft", matching: baseline, to: lease)
            XCTFail("Recovery must be durable before returning a conflict")
        } catch {
            XCTAssertEqual(try Data(contentsOf: file), external)
        }
    }

    @MainActor
    func testPresenterBacksUpDirtyBufferBeforePublishingConflict() async throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appendingPathComponent("notes.md")
        let recoveryDirectory = root.appendingPathComponent("Recovered")
        let defaultsName = "ColaMDReaderTests.\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: defaultsName))
        defer { defaults.removePersistentDomain(forName: defaultsName) }
        let bom = Data([0xEF, 0xBB, 0xBF])
        try (bom + Data("# 原文\r\n".utf8)).write(to: file)

        let files = CoordinatedFileService(recoveryDirectory: recoveryDirectory)
        let store = DocumentStore(defaults: defaults, files: files, documentsDirectory: root)
        await store.open(urls: [file])
        let page = try await TestPage(store)
        let dirty = "# 我的草稿\n"
        try page.edit(dirty)
        let external = "# 外部修改\n"
        let writer = CoordinatedFileService(recoveryDirectory: recoveryDirectory)
        let lease = SecurityScopeLease(file)
        let baseline = try await writer.read(lease)
        guard case .saved = try await writer.save(external, matching: baseline, to: lease) else {
            return XCTFail("External write unexpectedly conflicted")
        }

        let deadline = ContinuousClock.now + .seconds(5)
        while store.document?.hasExternalConflict != true, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(store.document?.hasExternalConflict, true)
        XCTAssertEqual(store.document?.text, dirty)
        let recovered = try FileManager.default.contentsOfDirectory(at: recoveryDirectory, includingPropertiesForKeys: nil)
        XCTAssertEqual(recovered.count, 1)
        XCTAssertEqual(store.conflictRecoveryURL, recovered.first)
        XCTAssertEqual(try Data(contentsOf: XCTUnwrap(recovered.first)), bom + Data("# 我的草稿\r\n".utf8))

        await store.resolveConflict(useDisk: true, currentText: dirty)
        XCTAssertEqual(store.document?.hasExternalConflict, false)
        XCTAssertEqual(store.document?.isDirty, false)
        XCTAssertEqual(store.document?.text, external)
        await store.closeDocument()
    }

    @MainActor
    func testWelcomeFileOnlyCreatedOnceAndPreferencesPersist() async throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let defaultsName = "ColaMDReaderTests.\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: defaultsName))
        defer { defaults.removePersistentDomain(forName: defaultsName) }
        let store = DocumentStore(defaults: defaults, documentsDirectory: root)

        XCTAssertTrue(store.keyboardBarEnabled)
        await store.ensureWelcomeSampleIfNeeded()
        let recent = try XCTUnwrap(store.recents.first)
        let file = try XCTUnwrap(recent.fileURL)
        XCTAssertEqual(file.lastPathComponent, "欢迎使用 ColaMD.md")
        let tutorial = try String(contentsOf: file, encoding: .utf8)
        XCTAssertTrue(tutorial.hasPrefix("# 欢迎使用 ColaMD\n"))
        XCTAssertTrue(tutorial.contains("## 待办清单\n\n- [x] 装好 ColaMD\n- [ ] "))
        XCTAssertTrue(tutorial.contains("## 代码块\n\n```\nprint(\"你好，ColaMD\")\n```"))
        XCTAssertTrue(tutorial.contains("## 表格\n\n| 功能 | 怎么用 |\n| --- | --- |"))
        store.keyboardBarEnabled = false
        try FileManager.default.removeItem(at: file)

        let restarted = DocumentStore(defaults: defaults, documentsDirectory: root)
        await restarted.ensureWelcomeSampleIfNeeded()
        XCTAssertFalse(restarted.keyboardBarEnabled)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    @MainActor
    func testBundledEditorBootstrapsAndLoadsOnlyAuthorizedImages() async throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let defaultsName = "ColaMDReaderTests.\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: defaultsName))
        defer { defaults.removePersistentDomain(forName: defaultsName) }
        let file = root.appendingPathComponent("notes.md")
        let markdown = "# 桥接测试\n"
        try Data(markdown.utf8).write(to: file)
        let png = try XCTUnwrap(Data(base64Encoded:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAgkAAAAASUVORK5CYII="
        ))
        try png.write(to: root.appendingPathComponent("image.png"))

        let store = DocumentStore(defaults: defaults, documentsDirectory: root)
        await store.open(urls: [file])
        let document = try XCTUnwrap(store.document)
        let ready = expectation(description: "Bundled Vite editor completes the native bootstrap RPC")
        ready.assertForOverFulfill = false
        let bridge = EditorBridge(store: store)
        let configuration = WKWebViewConfiguration()
        bridge.install(on: configuration)
        let web = WKWebView(frame: .zero, configuration: configuration)
        bridge.attach(web)
        bridge.onNotify = { method, _ in
            if method == "rendererReady" { ready.fulfill() }
        }
        web.load(URLRequest(url: EditorBridge.entryURL))

        await fulfillment(of: [ready], timeout: 15)
        let payload = await bridge.dispatch("mobile-command", ["id": "captureDraft"]) as? [String: Any]
        XCTAssertEqual(payload?["text"] as? String, markdown)
        XCTAssertGreaterThan(payload?["pageGeneration"] as? Int ?? 0, 0)
        let imageHost = document.id.uuidString.lowercased()
        let script = """
        return await new Promise(resolve => {
            const image = new Image()
            image.onload = () => resolve(image.naturalWidth)
            image.onerror = () => resolve(0)
            image.src = url
        })
        """
        let width = try await web.callAsyncJavaScript(
            script, arguments: ["url": "colamd-file://\(imageHost)/image.png"], in: nil, contentWorld: .page
        )
        XCTAssertEqual(width as? Int, 1)
        let refused = try await web.callAsyncJavaScript(
            script, arguments: ["url": "colamd-file://\(UUID().uuidString)/image.png"], in: nil, contentWorld: .page
        )
        XCTAssertEqual(refused as? Int, 0)

        let external = "# 磁盘版\n"
        try await replace(file, with: Data(external.utf8))
        try await waitUntil { store.document?.revision == document.revision + 1 }
        let refreshed = await bridge.dispatch("mobile-command", ["id": "captureDraft"]) as? [String: Any]
        XCTAssertEqual(refreshed?["text"] as? String, external)
        let closed = await store.flushAndCloseCurrent()
        XCTAssertTrue(closed)
    }

    @MainActor
    func testKeepDraftPreservesExternalBytesAndRejectsLateDraftNotice() async throws {
        let (root, file, store, page) = try await editingFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        let dirty = "甲\n第二行\n"
        try page.edit(dirty)
        let external = Data([0xFE, 0xFF]) + Data("乙\r\n第二行\n第三行\r".utf16.flatMap { [UInt8($0 >> 8), UInt8($0 & 0xff)] })
        try await replace(file, with: external)
        try await waitUntil { store.document?.hasExternalConflict == true }

        let delayed = page.state
        await store.resolveConflict(useDisk: false, currentText: dirty)
        XCTAssertEqual(store.document?.hasExternalConflict, false)
        XCTAssertEqual(store.document?.isDirty, false)
        XCTAssertEqual(try Data(contentsOf: file), Data([0xEF, 0xBB, 0xBF]) + Data("甲\r\n第二行\r\n".utf8))
        let files = try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent("Recovered"), includingPropertiesForKeys: nil)
        XCTAssertTrue(try files.map { try Data(contentsOf: $0) }.contains(external))
        XCTAssertThrowsError(try store.handleBridgeNotify(method: "dirtyChanged", body: delayed)) {
            XCTAssertEqual($0 as? ReaderError, .staleSequence)
        }
        XCTAssertEqual(store.document?.text, dirty)
        await store.closeDocument()
    }

    @MainActor
    func testKeepDraftWithUnwritableRecoveryRemainsInConflict() async throws {
        let (root, file, store, page) = try await editingFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        try page.edit("甲\n")
        let external = Data("乙\r\n".utf8)
        try await replace(file, with: external)
        try await waitUntil { store.document?.hasExternalConflict == true }

        let recovered = root.appendingPathComponent("Recovered")
        try FileManager.default.removeItem(at: recovered)
        try Data("blocking file".utf8).write(to: recovered)
        await store.resolveConflict(useDisk: false, currentText: page.text)
        XCTAssertEqual(try Data(contentsOf: file), external)
        XCTAssertEqual(store.document?.hasExternalConflict, true)
        XCTAssertEqual(store.document?.text, "甲\n")
        XCTAssertNotNil(store.errorMessage)
    }

    @MainActor
    func testExternalEditDuringConflictDecisionRequiresConfirmationAgain() async throws {
        let (root, file, store, page) = try await editingFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        try page.edit("甲\n")
        try await replace(file, with: Data("乙\n".utf8))
        try await waitUntil { store.document?.hasExternalConflict == true }
        let firstVersion = try XCTUnwrap(store.document?.conflictVersion)
        let third = Data([0xEF, 0xBB, 0xBF]) + Data("丙\r\n第三版\n".utf8)
        page.beforePrepare = { try third.write(to: file, options: .atomic) }

        await store.resolveConflict(useDisk: false, currentText: page.text)
        XCTAssertEqual(try Data(contentsOf: file), third)
        XCTAssertEqual(store.document?.hasExternalConflict, true)
        XCTAssertGreaterThan(store.document?.conflictVersion ?? 0, firstVersion)
        XCTAssertEqual(store.document?.text, "甲\n")
        page.beforePrepare = nil
        await store.resolveConflict(useDisk: false, currentText: page.text, expectedConflictVersion: firstVersion)
        XCTAssertEqual(try Data(contentsOf: file), third)
        let newVersion = try XCTUnwrap(store.document?.conflictVersion)
        await store.resolveConflict(useDisk: false, currentText: page.text, expectedConflictVersion: newVersion)
        XCTAssertEqual(store.document?.hasExternalConflict, false)
        let copies = try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent("Recovered"), includingPropertiesForKeys: nil)
        XCTAssertTrue(try copies.map { try Data(contentsOf: $0) }.contains(third))
        await store.closeDocument()
    }

    @MainActor
    func testNewPageRejectsMessagesFromPreviousGenerationAndCanSaveAtLowerSequence() async throws {
        let (root, file, store, first) = try await editingFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        try first.edit("较早的草稿\n", seq: 40)

        let rebuilt = try await TestPage(store)
        XCTAssertGreaterThan(rebuilt.generation, first.generation)
        XCTAssertEqual(rebuilt.text, first.text)
        try rebuilt.edit("重载后改一字\n", seq: 2)
        XCTAssertThrowsError(try store.handleBridgeNotify(method: "dirtyChanged", body: first.state)) {
            XCTAssertEqual($0 as? ReaderError, .stalePage)
        }
        do {
            _ = try await store.handleBridgeInvoke(method: "saveDocument", body: first.state)
            XCTFail("A replaced page must not be allowed to write")
        } catch {
            XCTAssertEqual(error as? ReaderError, .stalePage)
        }

        let result = try await store.handleBridgeInvoke(method: "saveDocument", body: rebuilt.state) as? [String: Any]
        XCTAssertEqual(result?["revision"] as? Int, 2)
        XCTAssertEqual(try Data(contentsOf: file), Data([0xEF, 0xBB, 0xBF]) + Data("重载后改一字\r\n".utf8))
        await store.closeDocument()
    }

    @MainActor
    func testExternalRefreshWaitsForMatchingReceiptAndReplaysOnRendererReady() async throws {
        let (root, file, store, page) = try await editingFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        let initial = try XCTUnwrap(store.document)
        page.receiptGeneration = page.generation + 1
        let external = "磁盘更新\n"
        try await replace(file, with: Data(external.utf8))
        try await waitUntil { page.externalAttempts > 0 }
        XCTAssertEqual(store.document?.revision, initial.revision)
        XCTAssertEqual(store.document?.text, initial.text)

        page.receiptGeneration = nil
        try store.handleBridgeNotify(method: "rendererReady", body: page.state)
        try await waitUntil { store.document?.revision == initial.revision + 1 }
        XCTAssertEqual(store.document?.text, external)
        XCTAssertEqual(store.document?.isDirty, false)
        await store.closeDocument()
    }

    @MainActor
    func testFlushCapturesFinalTextAndBlocksClosingWhenEditorCannotCommit() async throws {
        let (root, file, store, page) = try await editingFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        try page.edit("已通知的草稿\n")
        page.beforePrepare = { throw ReaderError.draftUnavailable }
        let failed = await store.flushAndCloseCurrent()
        XCTAssertFalse(failed)
        XCTAssertNotNil(store.document)
        XCTAssertNotNil(store.errorMessage)
        XCTAssertEqual(try Data(contentsOf: file), Data([0xEF, 0xBB, 0xBF]) + Data("原文\r\n".utf8))

        page.beforePrepare = { [unowned page] in
            page.seq += 1
            page.text = "最后一笔\n"
        }
        let closed = await store.flushAndCloseCurrent()
        XCTAssertTrue(closed)
        XCTAssertNil(store.document)
        XCTAssertEqual(try Data(contentsOf: file), Data([0xEF, 0xBB, 0xBF]) + Data("最后一笔\r\n".utf8))
    }

    func testRecoveryTruncatesLongChineseNameByUTF8ByteCount() async throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let service = CoordinatedFileService(recoveryDirectory: root)
        let snapshot = try DocumentCodec.decode(Data("原文".utf8))
        let recovery = try await service.recover("副本", matching: snapshot, fileName: String(repeating: "文", count: 83) + ".md")
        XCTAssertLessThanOrEqual(recovery.lastPathComponent.utf8.count, 200)
        XCTAssertEqual(recovery.pathExtension, "md")
        XCTAssertEqual(try Data(contentsOf: recovery), Data("副本".utf8))
    }

    @MainActor
    func testLibraryListsSupportedItemsInOrderAndLoadsChildrenOnDemand() async throws {
        let (root, documents, store, _) = try libraryFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        let folder = documents.appendingPathComponent("Z folder", isDirectory: true)
        let nested = folder.appendingPathComponent("Nested", isDirectory: true)
        let recovery = documents.appendingPathComponent("Recovered", isDirectory: true)
        for directory in [nested, recovery, documents.appendingPathComponent("A folder")] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        for path in ["file 10.md", "file 2.MD", "plain.txt", "notes.markdown", "image.png", ".secret.md",
                     "Z folder/Nested/child.md", "Recovered/draft.md"] {
            try Data().write(to: documents.appendingPathComponent(path))
        }
        try FileManager.default.createSymbolicLink(
            at: documents.appendingPathComponent("alias.md"), withDestinationURL: documents.appendingPathComponent("file 10.md")
        )

        await store.refreshLibrary()
        let local = try XCTUnwrap(store.libraryRoots.first)
        XCTAssertEqual(local.children?.map(\.name), ["A folder", "Z folder", "file 2.MD", "file 10.md", "notes.markdown", "plain.txt"])
        XCTAssertNil(local.children?[1].children)
        let children = try await store.loadLibraryChildren(at: folder)
        XCTAssertEqual(children.map(\.name), ["Nested"])
        XCTAssertNil(children.first?.children)
        let files = try await store.loadLibraryChildren(at: nested)
        XCTAssertEqual(files.map(\.name), ["child.md"])
        await store.refreshLibrary()
        XCTAssertEqual(store.libraryRoots.first?.children?[1].children?.first?.children?.map(\.name), ["child.md"])
    }

    @MainActor
    func testLibraryCreatesRenamesAndDeletesWithoutOverwritingOrLeavingScope() async throws {
        let (root, documents, store, _) = try libraryFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        try await store.createFolder(named: "项目", in: nil)
        let folder = documents.appendingPathComponent("项目", isDirectory: true)
        let first = try await store.createDocument(named: "一", in: folder)
        let other = try await store.createDocument(named: "二.markdown", in: folder)
        XCTAssertEqual(first.lastPathComponent, "一.md")
        XCTAssertEqual(try Data(contentsOf: first), Data())
        try Data("保留".utf8).write(to: other)

        do {
            _ = try await store.createDocument(named: "一", in: folder)
            XCTFail("Duplicate creation should fail")
        } catch {}
        do {
            try await store.renameItem(at: first, to: "二.markdown")
            XCTFail("Rename should not replace another file")
        } catch {}
        do {
            try await store.createFolder(named: "../越界", in: folder)
            XCTFail("A name cannot contain path components")
        } catch {}
        do {
            try await store.createFolder(named: "unmounted", in: root)
            XCTFail("An unmounted directory should be outside the library")
        } catch {}
        do {
            try await store.deleteItem(at: documents)
            XCTFail("The library root is protected")
        } catch {}
        XCTAssertEqual(try String(contentsOf: other, encoding: .utf8), "保留")
        try await store.renameItem(at: first, to: "三")
        let renamed = folder.appendingPathComponent("三.md")
        XCTAssertTrue(FileManager.default.fileExists(atPath: renamed.path))
        try await store.deleteItem(at: renamed)
        XCTAssertFalse(FileManager.default.fileExists(atPath: renamed.path))

        try await store.renameItem(at: folder, to: "归档")
        let archive = documents.appendingPathComponent("归档")
        XCTAssertEqual(try String(contentsOf: archive.appendingPathComponent("二.markdown"), encoding: .utf8), "保留")
        try await store.deleteItem(at: archive)
        XCTAssertEqual(store.libraryRoots.first?.children, [])
    }

    @MainActor
    func testRenameOfOpenDocumentAndAncestorKeepsSessionAndRecents() async throws {
        let (root, documents, store, defaults) = try libraryFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        try await store.createFolder(named: "原文件夹", in: nil)
        let folder = documents.appendingPathComponent("原文件夹", isDirectory: true)
        let first = try await store.createDocument(named: "原文", in: folder)
        let sibling = try await store.createDocument(named: "隔壁", in: folder)
        await store.open(urls: [sibling])
        await store.open(urls: [first])
        let initial = try XCTUnwrap(store.document)
        let recent = try XCTUnwrap(store.recents.first)
        let page = try await TestPage(store)
        try page.edit("保留的草稿")

        try await store.renameItem(at: first, to: "已改名")
        let renamed = folder.appendingPathComponent("已改名.md")
        XCTAssertEqual(store.document?.id, initial.id)
        XCTAssertEqual(store.document?.fileURL?.path, renamed.path)
        XCTAssertEqual(store.document?.text, "保留的草稿")
        XCTAssertEqual(store.document?.isDirty, true)
        XCTAssertEqual(store.recents.first?.id, recent.id)
        XCTAssertEqual(store.recents.first?.openedAt, recent.openedAt)
        try await store.renameItem(at: folder, to: "已搬动")
        let moved = documents.appendingPathComponent("已搬动/已改名.md")
        XCTAssertEqual(store.document?.fileURL?.path, moved.path)
        XCTAssertEqual(store.recents.map(\.parentDirectoryName), ["已搬动", "已搬动"])
        let saved = try await store.handleBridgeInvoke(method: "saveDocument", body: page.state) as? [String: Any]
        XCTAssertEqual(saved?["revision"] as? Int, initial.revision + 1)
        XCTAssertEqual(try String(contentsOf: moved, encoding: .utf8), "保留的草稿")
        await store.closeDocument()

        let restarted = DocumentStore(defaults: defaults, documentsDirectory: documents)
        await restarted.openRecent(try XCTUnwrap(restarted.recents.first))
        XCTAssertEqual(restarted.document?.fileURL?.path, moved.path)
        XCTAssertEqual(restarted.document?.text, "保留的草稿")
        await restarted.closeDocument()
    }

    @MainActor
    func testDeleteOfOpenDocumentBacksUpFinalDraftBeforeRemovingAncestor() async throws {
        let (root, documents, store, _) = try libraryFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        try await store.createFolder(named: "项目", in: nil)
        let folder = documents.appendingPathComponent("项目", isDirectory: true)
        let file = try await store.createDocument(named: "演示", in: folder)
        try Data([0xEF, 0xBB, 0xBF] + Array("原文\r\n".utf8)).write(to: file)
        await store.open(urls: [file])
        let page = try await TestPage(store)
        page.beforePrepare = { [unowned page] in
            page.text = "最终草稿\n"
            page.seq += 1
        }

        try await store.deleteItem(at: folder)
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
        XCTAssertEqual(store.document?.isDeleted, true)
        XCTAssertEqual(store.document?.text, "最终草稿\n")
        XCTAssertEqual(store.document?.isDirty, true)
        let recovered = try XCTUnwrap(store.conflictRecoveryURL)
        XCTAssertEqual(try Data(contentsOf: recovered), Data([0xEF, 0xBB, 0xBF] + Array("最终草稿\r\n".utf8)))
        XCTAssertTrue(store.recents.isEmpty)
        let closed = await store.flushAndCloseCurrent()
        XCTAssertFalse(closed)
        XCTAssertTrue(store.discardSessionAfterExport(confirmedText: "最终草稿\n"))
    }

    @MainActor
    func testDeleteLeavesOriginalWhenDraftRecoveryFailsAndCleanDeleteCanClose() async throws {
        let (root, documents, store, _) = try libraryFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        let file = try await store.createDocument(named: "原文", in: nil)
        let recovery = documents.appendingPathComponent("Recovered")
        try Data("blocks recovery".utf8).write(to: recovery)
        await store.open(urls: [file])
        let page = try await TestPage(store)
        try page.edit("未保存草稿")
        do {
            try await store.deleteItem(at: file)
            XCTFail("Delete should refuse when the draft cannot be backed up")
        } catch {}
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
        XCTAssertEqual(store.document?.isDeleted, false)
        XCTAssertEqual(store.document?.text, "未保存草稿")

        try page.edit("")
        try await store.deleteItem(at: file)
        XCTAssertEqual(store.document?.isDeleted, true)
        let closed = await store.flushAndCloseCurrent()
        XCTAssertTrue(closed)
        XCTAssertNil(store.document)
    }

    @MainActor
    func testMountPersistsBookmarkAndUnmountKeepsFiles() async throws {
        let (root, documents, store, defaults) = try libraryFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        let external = root.appendingPathComponent("Picked folder", isDirectory: true)
        try FileManager.default.createDirectory(at: external, withIntermediateDirectories: false)
        let source = external.appendingPathComponent("source.md")
        let target = external.appendingPathComponent("other.md")
        try Data().write(to: source)
        try Data().write(to: target)
        let unauthorized = await store.resolveRelativeDocument(from: source, relativePath: "other.md")
        XCTAssertNil(unauthorized)

        await store.addLibraryFolder(at: external)
        await store.addLibraryFolder(at: external)
        XCTAssertNil(store.errorMessage)
        XCTAssertEqual(store.libraryRoots.map(\.name), ["Documents", "Picked folder"])
        XCTAssertEqual(store.libraryRoots.last?.children?.map(\.name), ["other.md", "source.md"])
        let restarted = DocumentStore(defaults: defaults, documentsDirectory: documents)
        await restarted.refreshLibrary()
        XCTAssertEqual(restarted.libraryRoots.map(\.name), ["Documents", "Picked folder"])
        let resolved = await restarted.resolveRelativeDocument(from: source, relativePath: "other.md#title")
        XCTAssertEqual(resolved?.path, target.path)
        let created = try await restarted.createDocument(named: "新建", in: external)
        await restarted.removeLibraryFolder(at: external)
        XCTAssertEqual(restarted.libraryRoots.map(\.name), ["Documents"])
        XCTAssertTrue(FileManager.default.fileExists(atPath: created.path))
        let unmounted = await restarted.resolveRelativeDocument(from: source, relativePath: "other.md")
        XCTAssertNil(unmounted)

        let afterRemoval = DocumentStore(defaults: defaults, documentsDirectory: documents)
        await afterRemoval.refreshLibrary()
        XCTAssertEqual(afterRemoval.libraryRoots.map(\.name), ["Documents"])
    }

    @MainActor
    func testRelativeMarkdownLinksDecodeOnceAndCannotEscapeTheGrantedRoot() async throws {
        let (root, documents, store, _) = try libraryFixture()
        defer { try? FileManager.default.removeItem(at: root) }
        let folder = documents.appendingPathComponent("子目录", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        let source = folder.appendingPathComponent("源.md")
        let chinese = folder.appendingPathComponent("月 球#?.md")
        let literal = folder.appendingPathComponent("%20.md")
        let parent = documents.appendingPathComponent("parent.markdown")
        let forbidden = root.appendingPathComponent("outside.md")
        for url in [source, chinese, literal, parent, forbidden, folder.appendingPathComponent("plain.txt")] {
            try Data().write(to: url)
        }
        try FileManager.default.createSymbolicLink(at: folder.appendingPathComponent("alias.md"), withDestinationURL: forbidden)

        let references = [
            ("./%E6%9C%88%20%E7%90%83%23%3F.md#标题", chinese),
            ("./月 球%23%3F.md?mode=view#标题", chinese),
            ("./%2520.md", literal),
            ("../parent.markdown#heading", parent)
        ]
        for (reference, expected) in references {
            let result = await store.resolveRelativeDocument(from: source, relativePath: reference)
            XCTAssertEqual(result?.path, expected.path, reference)
        }
        for reference in [
            "../../outside.md", "%2e%2e/%2E%2E/outside.md", "../../Documents/parent.markdown",
            "/private/outside.md", "//example.org/note.md", "file:///tmp/note.md", "https://example.org/note.md",
            "%2E%2E%2Fparent.markdown", "a%5cb.md", "bad%QZ.md", "missing.md", "#heading", "alias.md"
        ] {
            let result = await store.resolveRelativeDocument(from: source, relativePath: reference)
            XCTAssertNil(result, reference)
        }
        let siblings = await store.siblingMarkdownFiles(near: source)
        XCTAssertEqual(Set(siblings.map(\.lastPathComponent)), ["%20.md", "源.md", "月 球#?.md"])
    }

    @MainActor
    private func libraryFixture() throws -> (URL, URL, DocumentStore, UserDefaults) {
        let root = try temporaryDirectory().resolvingSymlinksInPath()
        let documents = root.appendingPathComponent("Documents", isDirectory: true)
        try FileManager.default.createDirectory(at: documents, withIntermediateDirectories: false)
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "ColaMDLibraryTests.\(UUID())"))
        return (root, documents, DocumentStore(defaults: defaults, documentsDirectory: documents), defaults)
    }

    @MainActor
    private func editingFixture() async throws -> (URL, URL, DocumentStore, TestPage) {
        let root = try temporaryDirectory()
        let file = root.appendingPathComponent("notes.md")
        try (Data([0xEF, 0xBB, 0xBF]) + Data("原文\r\n".utf8)).write(to: file)
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "ColaMDReaderTests.\(UUID())"))
        let store = DocumentStore(defaults: defaults, documentsDirectory: root)
        await store.open(urls: [file])
        let page = try await TestPage(store)
        return (root, file, store, page)
    }

    private func replace(_ file: URL, with data: Data) async throws {
        // Coordinate as an outside writer while preserving these exact bytes.
        let coordinator = NSFileCoordinator()
        var coordinationError: NSError?
        var writeError: Error?
        coordinator.coordinate(writingItemAt: file, options: .forReplacing, error: &coordinationError) { url in
            do { try data.write(to: url, options: .atomic) } catch { writeError = error }
        }
        if let coordinationError { throw coordinationError }
        if let writeError { throw writeError }
    }

    @MainActor
    private func waitUntil(_ done: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while !done(), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertTrue(done())
    }

    @MainActor
    private final class TestPage {
        private unowned let store: DocumentStore
        let documentID: String
        let generation: Int
        var revision: Int
        var text: String
        var saved: String
        var seq = 1
        var externalAttempts = 0
        var receiptGeneration: Int?
        var beforePrepare: (() throws -> Void)?

        var state: [String: Any] {
            ["docId": documentID, "pageGeneration": generation, "seq": seq,
             "revision": revision, "text": text, "dirty": !text.utf8.elementsEqual(saved.utf8)]
        }

        init(_ store: DocumentStore) async throws {
            self.store = store
            let boot = try await store.handleBridgeInvoke(method: "getBootstrap", body: [:])
            let payload = try XCTUnwrap(boot as? [String: Any])
            documentID = try XCTUnwrap(payload["docId"] as? String)
            generation = try XCTUnwrap(payload["pageGeneration"] as? Int)
            revision = try XCTUnwrap(payload["revision"] as? Int)
            text = try XCTUnwrap(payload["text"] as? String)
            saved = payload["savedText"] as? String ?? text
            store.onBridgeEvent = { [weak self] event, payload in
                try self?.dispatch(event, payload: payload)
            }
            try store.handleBridgeNotify(method: "dirtyChanged", body: state)
        }

        func edit(_ text: String, seq: Int? = nil) throws {
            self.text = text
            self.seq = seq ?? self.seq + 1
            try store.handleBridgeNotify(method: "dirtyChanged", body: state)
        }

        private func dispatch(_ event: String, payload: [String: Any]) throws -> [String: Any]? {
            switch event {
            case "mobile-command":
                switch payload["id"] as? String {
                case "prepareToLeave": try beforePrepare?()
                case "resumeEditing":
                    saved = payload["savedText"] as? String ?? saved
                    revision = payload["revision"] as? Int ?? revision
                default: break
                }
                return state
            case "external-conflict":
                return state
            case "load-document", "external-change":
                if event == "external-change" { externalAttempts += 1 }
                let newRevision = try XCTUnwrap(payload["revision"] as? Int)
                if let receiptGeneration {
                    return ["docId": documentID, "pageGeneration": receiptGeneration, "revision": newRevision, "applied": true]
                }
                XCTAssertEqual(payload["expectedSeq"] as? Int, seq)
                text = try XCTUnwrap(payload["text"] as? String)
                saved = text
                revision = newRevision
                seq += 1
                return ["docId": documentID, "pageGeneration": generation, "revision": revision, "seq": seq, "applied": true]
            default:
                return nil
            }
        }
    }

    private func temporaryDirectory() throws -> URL {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }
}
