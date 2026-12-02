/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书协议 v1 的编码、校验与事件解码测试，字段顺序对照 docs/PROTOCOL.md 第 7 节。
 *
 * English: Tests for listen protocol v1 encoding, validation and event decoding, with
 * field order matching section 7 of docs/PROTOCOL.md.
 *
 * 冻结：测试只断言协议字节与错误类别，不联网。
 * Frozen: Assertions cover protocol bytes and error kinds only; no network.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class ListenProtocolTests: XCTestCase {
    private func chapter(
        id: String = "ch01", title: String = "chapter", book: String = "book",
        index: Int = 1, total: Int = 2,
        text: String = "Hello world", starts: [Int] = [0, 6]
    ) -> ListenChapter {
        ListenChapter(chapterID: id, title: title, bookTitle: book,
                      chapterIndex: index, chapterTotal: total,
                      text: text, sentenceStarts: starts)
    }

    private func le16(_ data: Data, _ offset: Int) -> Int {
        Int(data[data.startIndex + offset]) | (Int(data[data.startIndex + offset + 1]) << 8)
    }

    private func le32(_ data: Data, _ offset: Int) -> Int {
        le16(data, offset) | (le16(data, offset + 2) << 16)
    }

    func testHeaderLayoutMatchesContract() throws {
        let body = try ListenChapterEncoder.encode(chapter())
        XCTAssertEqual(Array(body.prefix(4)), [0x52, 0x50, 0x4C, 0x31])
        XCTAssertEqual(le16(body, 4), ListenProtocol.version)
        XCTAssertEqual(le16(body, 6), 0)
        XCTAssertEqual(le16(body, 8), 1)
        XCTAssertEqual(le16(body, 10), 2)
        XCTAssertEqual(le16(body, 12), 2)
        XCTAssertEqual(le16(body, 14), 4)
        XCTAssertEqual(le16(body, 16), 7)
        XCTAssertEqual(le16(body, 18), 4)
        XCTAssertEqual(le32(body, 20), 11)
        XCTAssertEqual(body.count, 24 + 4 + 7 + 4 + 8 + 11)

        let base = 24
        XCTAssertEqual(body[(base + 4 + 7 + 4)..<(base + 4 + 7 + 4 + 8)],
                       Data([0, 0, 0, 0, 6, 0, 0, 0]))
        XCTAssertEqual(String(data: body.suffix(11), encoding: .utf8), "Hello world")
    }

    func testHierarchicalChapterIndexIsAllowed() throws {
        let body = try ListenChapterEncoder.encode(chapter(index: 1108, total: 52))
        XCTAssertEqual(le16(body, 8), 1108)
        XCTAssertEqual(le16(body, 10), 52)
    }

    func testPayloadTooLargeIsRejected() {
        let text = String(repeating: "a", count: ListenProtocol.maxTextBytes + 1)
        XCTAssertThrowsError(try ListenChapterEncoder.encode(chapter(text: text, starts: [0]))) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }

    func testFirstStartMustBeZero() {
        XCTAssertThrowsError(try ListenChapterEncoder.encode(chapter(starts: [1, 6]))) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }

    func testStartsMustIncrease() {
        XCTAssertThrowsError(try ListenChapterEncoder.encode(chapter(starts: [0, 0]))) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }

    func testStartInsideCodePointIsRejected() {
        XCTAssertThrowsError(try ListenChapterEncoder.encode(chapter(text: "é", starts: [0, 1]))) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }

    func testChapterIDCharsetAndLength() {
        XCTAssertThrowsError(try ListenChapterEncoder.encode(chapter(id: "bad id"))) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
        let longID = String(repeating: "a", count: ListenProtocol.maxChapterIDBytes + 1)
        XCTAssertThrowsError(try ListenChapterEncoder.encode(chapter(id: longID))) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }

    func testEmptyTextAndNoSentencesAreRejected() {
        XCTAssertThrowsError(try ListenChapterEncoder.encode(chapter(text: "", starts: []))) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }

    func testIndexBounds() {
        XCTAssertThrowsError(try ListenChapterEncoder.encode(chapter(index: 0))) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
        XCTAssertThrowsError(try ListenChapterEncoder.encode(chapter(index: ListenProtocol.maxChapterIndex + 1, total: 2))) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }

    func testSocketURLUsesWebSocketScheme() throws {
        XCTAssertEqual(try ListenProtocol.socketURL(for: "192.168.1.5").absoluteString,
                       "ws://192.168.1.5/listen")
        XCTAssertEqual(try ListenProtocol.socketURL(for: "host:8080").absoluteString,
                       "ws://host:8080/listen")
        XCTAssertEqual(try ListenProtocol.socketURL(for: "https://host").absoluteString,
                       "wss://host/listen")
        XCTAssertThrowsError(try ListenProtocol.socketURL(for: " "))
    }

    func testDecodesServerEvents() throws {
        func event(_ json: String) throws -> ListenServerEvent {
            try ListenProtocol.event(from: Data(json.utf8))
        }
        XCTAssertEqual(try event(#"{"t":"hello","protocol":1,"chapter_id":"ch01","chapter_seq":7,"text_ready":true,"sentences":10,"sentence":2,"playing":true}"#),
                       .hello(ListenHello(chapterID: "ch01", chapterSeq: 7, textReady: true,
                                          sentences: 10, sentence: 2, playing: true)))
        XCTAssertEqual(try event(#"{"t":"ready","chapter_id":"ch01","chapter_seq":7,"sentences":10}"#),
                       .ready(ListenReady(chapterID: "ch01", chapterSeq: 7, sentences: 10)))
        XCTAssertEqual(try event(#"{"t":"tap","chapter_id":"ch01","sentence":4}"#),
                       .tap(ListenTap(chapterID: "ch01", sentence: 4)))
        XCTAssertEqual(try event(#"{"t":"control","chapter_id":"ch01","action":"toggle"}"#),
                       .control(ListenControl(chapterID: "ch01", action: "toggle")))
        XCTAssertEqual(try event(#"{"t":"control","chapter_id":"ch01","action":"set_rate","rate":1.75}"#),
                       .control(ListenControl(chapterID: "ch01", action: "set_rate", rate: 1.75)))
        XCTAssertEqual(try event(#"{"t":"error","chapter_seq":7,"code":"invalid_chapter","message":"bad"}"#),
                       .error(ListenErrorMessage(chapterSeq: 7, code: "invalid_chapter", message: "bad")))
        XCTAssertEqual(try event(#"{"t":"pong"}"#), .pong)
        XCTAssertEqual(try event(#"{"t":"progress","sentence":3}"#), .unknown("progress"))
    }

    func testMalformedEventThrows() {
        XCTAssertThrowsError(try ListenProtocol.event(from: Data("not json".utf8)))
        XCTAssertThrowsError(try ListenProtocol.event(from: Data(#"{"x":1}"#.utf8)))
        XCTAssertThrowsError(try ListenProtocol.event(from: Data(#"{"t":"tap","sentence":1}"#.utf8)))
    }

    func testStateMessageEncodingUsesContractKeys() throws {
        let text = try ListenProtocol.text(ListenStateMessage(
            chapterID: "ch01", chapterSeq: 7, sentence: 3, playing: true, positionMs: 1200, rate: 1.75
        ))
        let object = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
        )
        XCTAssertEqual(object["t"] as? String, "state")
        XCTAssertEqual(object["chapter_id"] as? String, "ch01")
        XCTAssertEqual(object["chapter_seq"] as? Int, 7)
        XCTAssertEqual(object["sentence"] as? Int, 3)
        XCTAssertEqual(object["playing"] as? Bool, true)
        XCTAssertEqual(object["position_ms"] as? Int, 1200)
        XCTAssertEqual(object["rate"] as? Double, 1.75)

        let withoutRate = try ListenProtocol.text(ListenStateMessage(
            chapterID: "ch01", sentence: 0, playing: false
        ))
        let withoutRateObject = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(withoutRate.utf8)) as? [String: Any]
        )
        XCTAssertNil(withoutRateObject["rate"])
        let decoded = try JSONDecoder().decode(ListenStateMessage.self, from: Data(withoutRate.utf8))
        XCTAssertNil(decoded.rate)
    }

    func testControlMessageEncodesSetRate() throws {
        let text = try ListenProtocol.text(ListenControl(chapterID: "ch01", action: "set_rate", rate: 1.25))
        let object = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
        )
        XCTAssertEqual(object["t"] as? String, "control")
        XCTAssertEqual(object["chapter_id"] as? String, "ch01")
        XCTAssertEqual(object["action"] as? String, "set_rate")
        XCTAssertEqual(object["rate"] as? Double, 1.25)

        let toggle = try ListenProtocol.text(ListenControl(chapterID: "ch01", action: "toggle"))
        let toggleObject = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(toggle.utf8)) as? [String: Any]
        )
        XCTAssertNil(toggleObject["rate"])
    }

    func testLayoutMessageEncodesContractKeysAndOmitsUnsetFields() throws {
        let fontOnly = try ListenProtocol.text(ListenLayoutMessage(fontPx: 52))
        let fontObject = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(fontOnly.utf8)) as? [String: Any]
        )
        XCTAssertEqual(fontObject["t"] as? String, "layout")
        XCTAssertEqual(fontObject["font_px"] as? Int, 52)
        XCTAssertNil(fontObject["line_spacing"])

        let both = try ListenProtocol.text(ListenLayoutMessage(fontPx: 48, lineSpacing: 175))
        let bothObject = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(both.utf8)) as? [String: Any]
        )
        XCTAssertEqual(bothObject["font_px"] as? Int, 48)
        XCTAssertEqual(bothObject["line_spacing"] as? Int, 175)

        let decoded = try JSONDecoder().decode(ListenLayoutMessage.self, from: Data(both.utf8))
        XCTAssertEqual(decoded, ListenLayoutMessage(fontPx: 48, lineSpacing: 175))
    }

    func testListenStatusDecodesFromState() throws {
        let json = """
        {"protocol":1,"page":"listen","mode":"sta","ready":true,"ssid":"Home","ip":"192.168.1.5",
         "url":"http://192.168.1.5","width":684,"height":1216,"frames":0,"failures":0,
         "last_ms":0,"last_upload_ms":0,"uptime_ms":1000,
         "listen":{"connected":true,"chapter_id":"ch01","chapter_index":1,"chapter_total":2,
                   "chapter_seq":7,"text_ready":true,"sentence":4,"sentences":10,"playing":true}}
        """
        let state = try JSONDecoder().decode(CanvasState.self, from: Data(json.utf8))
        XCTAssertEqual(state.page, "listen")
        XCTAssertEqual(state.listen?.chapterID, "ch01")
        XCTAssertEqual(state.listen?.sentence, 4)
        XCTAssertEqual(state.listen?.textReady, true)
    }
}
