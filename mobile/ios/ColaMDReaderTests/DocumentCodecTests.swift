import Foundation
import XCTest
@testable import ColaMD_Reader

final class DocumentCodecTests: XCTestCase {
    func testUTF8BOMCRLFYAMLIsVisibleAndRoundTripsExactly() throws {
        let original = Data([0xEF, 0xBB, 0xBF]) + Data("---\r\ntitle: ColaMD\r\n---\r\n\r\n中文\r\n".utf8)
        let snapshot = try DocumentCodec.decode(original)
        XCTAssertEqual(snapshot.encoding, .utf8)
        XCTAssertTrue(snapshot.hasBOM)
        XCTAssertEqual(snapshot.lineEnding, .crlf)
        XCTAssertEqual(snapshot.text, "---\ntitle: ColaMD\n---\n\n中文\n")
        XCTAssertEqual(try DocumentCodec.encode(snapshot.text, matching: snapshot), original)
    }

    func testEditingOneCRLFLinePreservesTheRemainingBytes() throws {
        let bom = Data([0xEF, 0xBB, 0xBF])
        let original = bom + Data("---\r\ntitle: ColaMD\r\n---\r\n\r\n| X | Y |\r\n| - | - |\r\n".utf8)
        let expected = bom + Data("---\r\ntitle: 新标题\r\n---\r\n\r\n| X | Y |\r\n| - | - |\r\n".utf8)
        let snapshot = try DocumentCodec.decode(original)
        let edited = snapshot.text.replacingOccurrences(of: "ColaMD", with: "新标题")
        XCTAssertEqual(try DocumentCodec.encode(edited, matching: snapshot), expected)
    }

    func testUTF16BothByteOrdersWithBOM() throws {
        let original = "---\r\ntitle: 月球 🌙\r\n---\n正文\r\n"
        let edited = "---\r\ntitle: 火星 🪐\r\n---\n正文\r\n"
        for (encoding, expectedOrder, bom) in [
            (String.Encoding.utf16LittleEndian, DocumentCodec.Encoding.utf16LittleEndian, Data([0xFF, 0xFE])),
            (.utf16BigEndian, .utf16BigEndian, Data([0xFE, 0xFF]))
        ] {
            let bytes = try bom + XCTUnwrap(original.data(using: encoding))
            let snapshot = try DocumentCodec.decode(bytes)
            XCTAssertEqual(snapshot.encoding, expectedOrder)
            XCTAssertTrue(snapshot.hasBOM)
            XCTAssertEqual(snapshot.lineEnding, .mixed)
            XCTAssertEqual(snapshot.text, "---\ntitle: 月球 🌙\n---\n正文\n")
            XCTAssertEqual(try DocumentCodec.encode(snapshot.text, matching: snapshot), bytes)
            XCTAssertEqual(
                try DocumentCodec.encode(snapshot.text.replacingOccurrences(of: "月球 🌙", with: "火星 🪐"), matching: snapshot),
                try bom + XCTUnwrap(edited.data(using: encoding))
            )
        }
    }

    func testUTF16WithoutBOMRetainsByteOrder() throws {
        let input = "---\ntitle: 中文\n---\n"
        for encoding in [String.Encoding.utf16LittleEndian, .utf16BigEndian] {
            let bytes = try XCTUnwrap(input.data(using: encoding))
            let snapshot = try DocumentCodec.decode(bytes)
            XCTAssertFalse(snapshot.hasBOM)
            XCTAssertEqual(snapshot.text, input)
            XCTAssertEqual(try DocumentCodec.encode(snapshot.text, matching: snapshot), bytes)
        }
    }

    func testMixedNewlinesFollowUnchangedLinesAfterInsertionAndDeletion() throws {
        let snapshot = try DocumentCodec.decode(Data("introduce\r\nmove\nchange\r\nend\n".utf8))
        let edited = "new\nintroduce\nupdate\nend\n"
        let expected = Data("new\r\nintroduce\r\nupdate\nend\n".utf8)
        XCTAssertEqual(try DocumentCodec.encode(edited, matching: snapshot), expected)
    }

    func testMixedEndingAtFinalLineWithoutTrailingNewline() throws {
        let snapshot = try DocumentCodec.decode(Data("first\r\nmiddle\nlast".utf8))
        XCTAssertEqual(try DocumentCodec.encode("first\nedited\nlast", matching: snapshot), Data("first\r\nedited\nlast".utf8))
    }

    func testLoneCRAndMissingFinalNewlineArePreserved() throws {
        let original = Data("a\rb\r\nc".utf8)
        let snapshot = try DocumentCodec.decode(original)
        XCTAssertEqual(snapshot.text, "a\nb\nc")
        XCTAssertEqual(try DocumentCodec.encode(snapshot.text, matching: snapshot), original)
        XCTAssertEqual(try DocumentCodec.encode("a\nupdated\nc", matching: snapshot), Data("a\rupdated\r\nc".utf8))
    }

    func testCanonicallyEquivalentEditStillRewritesRawUnicode() throws {
        let original = Data("café\r\n正文".utf8)
        let snapshot = try DocumentCodec.decode(original)
        let edited = "cafe\u{0301}\n正文"
        XCTAssertEqual(try DocumentCodec.encode(edited, matching: snapshot), Data("cafe\u{0301}\r\n正文".utf8))
    }

    func testOnlyTheInitialBOMIsRemoved() throws {
        let original = Data([0xEF, 0xBB, 0xBF]) + Data("a\u{FEFF}b\n".utf8)
        let snapshot = try DocumentCodec.decode(original)
        XCTAssertEqual(snapshot.text, "a\u{FEFF}b\n")
        XCTAssertEqual(try DocumentCodec.encode(snapshot.text, matching: snapshot), original)
    }

    func testEmptyPlainAndBOMOnlyDocuments() throws {
        for original in [Data(), Data([0xEF, 0xBB, 0xBF]), Data([0xFF, 0xFE]), Data([0xFE, 0xFF])] {
            let snapshot = try DocumentCodec.decode(original)
            XCTAssertEqual(snapshot.text, "")
            XCTAssertEqual(try DocumentCodec.encode("", matching: snapshot), original)
        }
    }

    func testMalformedEncodingIsRejected() {
        XCTAssertThrowsError(try DocumentCodec.decode(Data([0xC0, 0xAF])))
        XCTAssertThrowsError(try DocumentCodec.decode(Data([0xFF, 0xFE, 0x01])))
        XCTAssertThrowsError(try DocumentCodec.decode(Data([0xFE, 0xFF, 0xD8, 0x00])))
    }

    func testLargeMixedDocumentKeepsOrderedUnchangedLines() throws {
        let old = (0..<2500).map { "\($0)" + ($0.isMultiple(of: 2) ? "\r\n" : "\n") }
        let snapshot = try DocumentCodec.decode(Data(old.joined().utf8))
        var expected = old
        expected[0] = "first\r\n"
        expected[2499] = "last\n"
        let edited = expected.joined().replacingOccurrences(of: "\r\n", with: "\n")
        XCTAssertEqual(try DocumentCodec.encode(edited, matching: snapshot), Data(expected.joined().utf8))
    }
}
