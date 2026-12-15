import XCTest
import UIKit

/// End-to-end flow on a headless simulator:
/// settings → privacy note → 文件夹 tab (create a document from the tree) → open the
/// first-launch sample → edit → save → keyboard bar (「Aa」 tray, long-press hint,
/// code block Enter exit, link sheet with a sibling document) → tap the link to open
/// the other document → theme → outline → source mode (exclusive, raw markers, edit
/// round trip, code fence and link written right) → find → type and leave at once →
/// reopen from disk and check every edit landed.
///
/// Screenshots go to XCTest attachments and, when `COLAMD_SHOTS` is set (pass
/// `TEST_RUNNER_COLAMD_SHOTS=<dir>` to xcodebuild), to PNG files in that folder.
final class EditorFlowUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments += ["-colamd-uitest"]
        app.launch()
    }

    func testOpenEditSaveThemeOutlineKeyboardBar() throws {
        let isPad = UIDevice.current.userInterfaceIdiom == .pad

        // 1. Library with the first-launch sample, two clear actions, and the privacy
        //    note inside the 设置 menu.
        let sample = app.buttons["recent.欢迎使用 ColaMD.md"]
        XCTAssertTrue(sample.waitForExistence(timeout: 15), "first-launch sample is listed")
        XCTAssertTrue(app.buttons["home.new"].exists && app.buttons["home.open"].exists, "both actions on the library")
        shot("ui-01-library")
        let settings = app.buttons["home.more"]
        XCTAssertTrue(settings.waitForExistence(timeout: 5), "settings entry on the library")
        settings.tap()
        let privacy = app.buttons["隐私说明"]
        XCTAssertTrue(privacy.waitForExistence(timeout: 5), "privacy inside settings")
        XCTAssertTrue(app.buttons["主题"].exists && app.buttons["字号"].exists, "theme and text size inside settings")
        shot("ui-01a-settings")
        privacy.tap()
        XCTAssertTrue(app.staticTexts["网络图片默认不加载"].waitForExistence(timeout: 5), "privacy note explains remote images")
        XCTAssertTrue(app.staticTexts["恢复副本"].exists)
        shot("ui-01b-privacy")
        app.buttons["privacy.done"].tap()
        XCTAssertTrue(app.buttons["privacy.done"].waitForNonExistence(timeout: 5))

        // 1b. 文件夹: the app's folder as a tree; a document made from the tree opens.
        app.buttons["home.tab.folders"].tap()
        XCTAssertTrue(app.buttons["folders.item.欢迎使用 ColaMD.md"].waitForExistence(timeout: 10), "tree lists the sample")
        shot("ui-01c-folders")
        app.buttons["folders.root.local.add"].tap()
        var newDocItem = app.buttons["folders.menu.newDocument"]
        if !newDocItem.waitForExistence(timeout: 3) {
            newDocItem = app.collectionViews.buttons["新建文档"]
        }
        XCTAssertTrue(newDocItem.waitForExistence(timeout: 5), "menu offers 新建文档")
        newDocItem.tap()
        let nameField = app.alerts.textFields.firstMatch
        XCTAssertTrue(nameField.waitForExistence(timeout: 5), "name prompt")
        nameField.typeText("目标笔记")
        shot("ui-01c2-name-prompt")
        app.alerts.buttons.matching(NSPredicate(format: "label == %@", "新建")).firstMatch.tap()
        let title = app.staticTexts["editor.title"]
        XCTAssertTrue(title.waitForExistence(timeout: 15))
        expectLabel(of: title, toBecome: "目标笔记", within: 10)
        shot("ui-01d-created-from-tree")
        // Let the new page finish loading before leaving. Leaving mid-load raises
        // 「暂时无法备份未保存草稿」 (store-side race, reported separately).
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 15))
        Thread.sleep(forTimeInterval: 1.5)
        if isPad {
            app.buttons["home.tab.recents"].tap()
        } else {
            app.buttons["editor.back"].tap()
            let home = app.buttons["home.tab.recents"].waitForExistence(timeout: 10)
            if !home { shot("ui-01e-back-failed") }
            XCTAssertTrue(home, "back to the library")
            XCTAssertTrue(app.buttons["folders.item.目标笔记.md"].waitForExistence(timeout: 5), "new document in the tree")
            app.buttons["home.tab.recents"].tap()
        }

        // 2. Open the sample: the editor bar shows the name without the extension.
        XCTAssertTrue(sample.waitForExistence(timeout: 10))
        sample.tap()
        expectLabel(of: title, toBecome: "欢迎使用 ColaMD", within: 15)
        let canvas = app.webViews.firstMatch
        XCTAssertTrue(canvas.waitForExistence(timeout: 15))
        let sampleHeading = canvas.staticTexts["键盘上方那一排"]
        XCTAssertTrue(sampleHeading.waitForExistence(timeout: 15), "the sample is rendered")
        let plainAfterStrike = canvas.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "PlainAfter")).firstMatch
        shot("ui-02-editor")

        // 3. Edit: tap into the body text, type, and wait for the autosave to land.
        let body = canvas.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "这篇本身就能编辑")).firstMatch
        XCTAssertTrue(body.waitForExistence(timeout: 10))
        body.tap()
        let keyboardBar = app.buttons["kbbar.format"]
        // First keyboard use on a fresh simulator shows a one-time typing tip.
        let tip = app.buttons["Continue"]
        if tip.waitForExistence(timeout: 3) { tip.tap() }
        let keyboardShown = keyboardBar.waitForExistence(timeout: 6)
        app.typeText("你好")
        XCTAssertTrue(canvas.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "你好")).firstMatch.waitForExistence(timeout: 5))
        let dirty = app.descendants(matching: .any)["editor.dirty"]
        XCTAssertTrue(dirty.waitForExistence(timeout: 5))
        expectLabel(of: dirty, toBecome: "已保存", within: 8)
        shot("ui-03-edited-saved")

        // 4. Keyboard bar: an app view on the keyboard layout guide, shown only while
        //    the canvas holds the caret and the keyboard is docked. iPad has no undo /
        //    redo of its own there (the system shortcut bar has them).
        if keyboardShown {
            shot("ui-04-keyboard-bar")
            XCTAssertEqual(app.buttons["kbbar.undo"].exists, !isPad, "undo key only where the system has none")

            // Long press: a plain-words hint, and the key does not run.
            app.buttons["kbbar.task"].press(forDuration: 0.9)
            XCTAssertTrue(app.descendants(matching: .any)["kbbar.hint"].waitForExistence(timeout: 3), "long-press hint shown")
            shot("ui-04a-long-press-hint")

            // 「Aa」: 正文 and all six heading levels, plus inline marks.
            app.buttons["kbbar.format"].tap()
            let trayOpen = app.buttons["format.h1"].waitForExistence(timeout: 5)
            shot("ui-04b0-format-tray")
            XCTAssertTrue(trayOpen, "tray opens")
            XCTAssertTrue(app.buttons["format.h6"].waitForExistence(timeout: 5), "tray offers 标题 6")
            for id in ["format.paragraph", "format.h1", "format.h2", "format.h3", "format.h4", "format.h5", "format.bold", "format.italic", "format.strike", "format.highlight"] {
                XCTAssertTrue(app.buttons[id].exists, "\(id) in the format tray")
            }
            app.buttons["format.h2"].tap()
            expectSelected(app.buttons["format.h2"], within: 5)
            shot("ui-04b-format-tray-h2")
            app.buttons["format.paragraph"].tap()
            expectSelected(app.buttons["format.paragraph"], within: 5)
            app.buttons["kbbar.format"].tap()
            XCTAssertTrue(app.buttons["format.h6"].waitForNonExistence(timeout: 5), "tray closes")

            // Code block: Enter inside stays inside; Enter on the empty last line leaves.
            app.buttons["kbbar.codeBlock"].tap()
            expectLabel(of: app.buttons["kbbar.codeBlock"], toBecome: "跳出代码块", within: 5)
            app.typeText("let a = 1")
            app.typeText("\n")
            app.typeText("\n")
            expectLabel(of: app.buttons["kbbar.codeBlock"], toBecome: "代码块", within: 5)
            app.typeText("AfterCode")
            shot("ui-04c-code-block-exit")

            // 删除线 on an empty line: a placeholder word, never a bare `~~~~` (which
            // is a code fence that swallows everything after it); Enter after the span
            // is a plain new paragraph, outside any code block.
            app.typeText("\n")
            app.buttons["kbbar.format"].tap()
            XCTAssertTrue(app.buttons["format.strike"].waitForExistence(timeout: 5))
            app.buttons["format.strike"].tap()
            expectLabel(of: app.buttons["kbbar.codeBlock"], toBecome: "代码块", within: 5)
            shot("ui-04g0-strike-placeholder")
            app.buttons["kbbar.format"].tap()
            XCTAssertTrue(app.buttons["format.h6"].waitForNonExistence(timeout: 5), "tray closes")
            app.typeText("Struck")
            app.typeText("\n")
            app.typeText("PlainAfter")
            XCTAssertTrue(plainAfterStrike.waitForExistence(timeout: 5), "typing after the span shows up")
            expectLabel(of: app.buttons["kbbar.codeBlock"], toBecome: "代码块", within: 5)
            shot("ui-04g-strike-enter")

            // Link: the native sheet, a document from the same folder, caret after it.
            app.typeText(" ")
            app.buttons["kbbar.link"].tap()
            let sibling = app.buttons["link.sibling.目标笔记"]
            XCTAssertTrue(sibling.waitForExistence(timeout: 8), "same-folder document offered")
            shot("ui-04d-link-sheet")
            sibling.tap()
            app.buttons["link.insert"].tap()
            XCTAssertTrue(app.buttons["link.insert"].waitForNonExistence(timeout: 5))
            let linkText = canvas.staticTexts["目标笔记"]
            XCTAssertTrue(linkText.waitForExistence(timeout: 5), "link rendered with its label")
            shot("ui-04e-link-inserted")
            app.buttons["kbbar.table"].tap()
            XCTAssertTrue(canvas.descendants(matching: .any).containing(NSPredicate(format: "label CONTAINS %@", "列 1")).firstMatch.waitForExistence(timeout: 5), "table inserted")
            shot("ui-05-table-inserted")
            undo(times: 1, isPad: isPad)
            app.buttons["kbbar.dismiss"].tap()
            XCTAssertTrue(keyboardBar.waitForNonExistence(timeout: 5))
        } else {
            XCTContext.runActivity(named: "software keyboard not shown: keyboard bar skipped") { _ in }
        }
        expectLabel(of: dirty, toBecome: "已保存", within: 8)

        // 4b. Reading tap on the link opens the other document in the app (after a
        //     safe write of this one), and the way back works.
        if keyboardShown {
            let link = canvas.staticTexts["目标笔记"]
            XCTAssertTrue(link.waitForExistence(timeout: 5))
            link.tap()
            expectLabel(of: title, toBecome: "目标笔记", within: 10)
            shot("ui-04f-link-opened")
            XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 15))
            Thread.sleep(forTimeInterval: 1.5) // page loaded before leaving (see step 1b)
            if isPad {
                app.buttons["recent.欢迎使用 ColaMD.md"].tap()
            } else {
                app.buttons["editor.back"].tap()
                XCTAssertTrue(sample.waitForExistence(timeout: 10))
                sample.tap()
            }
            expectLabel(of: title, toBecome: "欢迎使用 ColaMD", within: 10)
        }

        // 5. Theme: switch to Dracula from the menu.
        app.buttons["editor.more"].tap()
        let themeMenu = app.buttons["主题"]
        XCTAssertTrue(themeMenu.waitForExistence(timeout: 5))
        themeMenu.tap()
        let dracula = app.buttons["德古拉"]
        XCTAssertTrue(dracula.waitForExistence(timeout: 5))
        dracula.tap()
        sleep(1)
        shot("ui-06-theme-dracula")

        // 6. Outline: open the drawer and jump to the second heading.
        app.buttons["editor.outline"].tap()
        let item = app.buttons["outline.item.1"]
        XCTAssertTrue(item.waitForExistence(timeout: 5), "outline lists the headings")
        shot("ui-07-outline")
        item.tap()
        XCTAssertTrue(item.waitForNonExistence(timeout: 5))
        shot("ui-08-after-jump")

        // 7. Source mode: the textarea replaces the rendered view (it is the one you
        //    can tap), it holds the raw Markdown, and an edit there survives the trip
        //    back and the write to disk.
        app.buttons["editor.source"].tap()
        // The textarea is labelled "Markdown"; CodeMirror's editable is a text view too.
        let source = canvas.textViews["Markdown"]
        XCTAssertTrue(source.waitForExistence(timeout: 5), "source textarea exists")
        XCTAssertTrue(source.isHittable, "source textarea is on top and tappable")
        XCTAssertEqual(canvas.textViews.count, 1, "only the source textarea is exposed")
        let raw = (source.value as? String) ?? ""
        XCTAssertTrue(raw.contains("# 欢迎使用 ColaMD"), "raw heading marker shown")
        XCTAssertTrue(raw.contains("- [ ] "), "raw task marker shown")
        if keyboardShown {
            XCTAssertTrue(raw.contains("let a = 1\n```\n"), "code block closed right after the code")
            XCTAssertTrue(raw.contains("AfterCode") && !raw.contains("```AfterCode") && !raw.contains("let a = 1\nAfterCode"), "text after the block is outside it")
            XCTAssertNotNil(raw.range(of: #"(?m)^~~Struck~~\n+PlainAfter"#, options: .regularExpression),
                            "typing replaces the placeholder and Enter leaves the span")
            XCTAssertTrue(raw.contains("[目标笔记](./目标笔记.md)"), "link written with a relative path")
        }
        shot("ui-09-source")
        source.tap()
        source.typeText("SrcEdit42")
        XCTAssertTrue(waitFor(source, valueContains: "SrcEdit42", within: 5), "typed into the source textarea")
        app.buttons["editor.source"].tap()
        XCTAssertTrue(canvas.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "SrcEdit42")).firstMatch.waitForExistence(timeout: 5), "source edit shown in the rendered view")
        XCTAssertFalse(canvas.textViews["Markdown"].exists, "textarea hidden again")
        expectLabel(of: dirty, toBecome: "已保存", within: 8)
        shot("ui-09b-source-roundtrip")

        // 8. Find bar; the keyboard bar stays away while the find field has the keyboard.
        app.buttons["editor.more"].tap()
        app.buttons["查找"].tap()
        let field = app.textFields["findbar.field"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText("SrcEdit42")
        let count = app.staticTexts["findbar.count"]
        XCTAssertTrue(count.waitForExistence(timeout: 5))
        expectLabel(of: count, toBecome: "1/1", within: 5)
        XCTAssertFalse(app.buttons["kbbar.format"].exists, "no Markdown bar for the find field")
        shot("ui-10-find")
        app.buttons["findbar.done"].tap()

        // 9. Type and leave at once (inside the 700ms autosave delay): leaving must
        //    write first. iPhone: back to the library. iPad: switch to a new document.
        let line = canvas.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "SrcEdit42")).firstMatch
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        // Type at the trailing edge so the source-edit marker stays intact.
        line.coordinate(withNormalizedOffset: CGVector(dx: 0.99, dy: 0.5)).tap()
        app.typeText("QuickLeave7")
        if isPad {
            app.buttons["home.new"].tap()
            XCTAssertTrue(title.waitForExistence(timeout: 10))
            expectLabel(of: title, toBecome: "未命名", within: 10)
        } else {
            app.buttons["editor.back"].tap()
        }
        let home = app.buttons["home.open"].waitForExistence(timeout: 10)
        if !home { shot("ui-11-back-failed") }
        XCTAssertTrue(home)
        shot("ui-11-library-dark")

        // 10. Reopen from disk: both the source edit and the last-second edit are there.
        let again = app.buttons["recent.欢迎使用 ColaMD.md"]
        XCTAssertTrue(again.waitForExistence(timeout: 10))
        again.tap()
        expectLabel(of: title, toBecome: "欢迎使用 ColaMD", within: 10)
        let reopened = app.webViews.firstMatch
        XCTAssertTrue(reopened.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "SrcEdit42")).firstMatch.waitForExistence(timeout: 10), "source edit on disk")
        XCTAssertTrue(reopened.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "QuickLeave7")).firstMatch.waitForExistence(timeout: 10), "last edit before leaving on disk")
        XCTAssertEqual(app.buttons["editor.source"].label, "查看源码", "a reopened document starts in the rendered view")
        shot("ui-12-reopened")
    }

    // MARK: Helpers

    private func expectSelected(_ element: XCUIElement, within seconds: TimeInterval) {
        let predicate = NSPredicate(format: "isSelected == true")
        let expectation = XCTNSPredicateExpectation(predicate: predicate, object: element)
        XCTAssertEqual(XCTWaiter().wait(for: [expectation], timeout: seconds), .completed, "\(element) selected")
    }

    private func expectLabel(of element: XCUIElement, toBecome label: String, within seconds: TimeInterval) {
        let predicate = NSPredicate(format: "label == %@", label)
        let expectation = XCTNSPredicateExpectation(predicate: predicate, object: element)
        XCTAssertEqual(XCTWaiter().wait(for: [expectation], timeout: seconds), .completed, "\(element) label → \(label)")
    }

    /// iPhone: the bar's undo key. iPad: the system shortcut bar's undo (the bar has
    /// none there); if the simulator shows no shortcut bar, the step is recorded and skipped.
    private func undo(times: Int, isPad: Bool) {
        for _ in 0..<times {
            if !isPad {
                app.buttons["kbbar.undo"].tap()
                continue
            }
            let names = ["Undo", "撤销", "撤销键入", "还原"]
            let system = app.buttons.matching(NSPredicate(format: "label IN %@ OR identifier IN %@", names, names)).firstMatch
            if system.waitForExistence(timeout: 2) {
                system.tap()
            } else {
                // The shortcut bar above the iPad keyboard is not in the app's
                // accessibility tree; the web self-test covers historyUndo routing.
                XCTContext.runActivity(named: "iPad: system undo key not exposed; undo skipped") { _ in }
            }
        }
    }

    private func waitFor(_ element: XCUIElement, valueContains text: String, within seconds: TimeInterval) -> Bool {
        let predicate = NSPredicate(format: "value CONTAINS %@", text)
        let expectation = XCTNSPredicateExpectation(predicate: predicate, object: element)
        return XCTWaiter().wait(for: [expectation], timeout: seconds) == .completed
    }

    private func shot(_ name: String) {
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = ProcessInfo.processInfo.environment["COLAMD_SHOTS"], !dir.isEmpty {
            let prefix = UIDevice.current.userInterfaceIdiom == .pad ? "ipad-" : ""
            let url = URL(fileURLWithPath: dir).appendingPathComponent("\(prefix)\(name).png")
            try? screenshot.pngRepresentation.write(to: url)
        }
    }
}
