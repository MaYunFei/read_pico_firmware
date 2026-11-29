/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：音文对齐索引测试：空句跳过后设备句号与 sync 时间戳的严格对齐、句间
 * 空隙、开头与末句、缺失时间戳与越界。
 *
 * English: Alignment index tests: exact device-index alignment after skipping empty
 * sentences, inter-sentence gaps, the start and the last sentence, missing timestamps
 * and out-of-range input.
 *
 * 冻结：只测纯逻辑；不读真实书籍、不联网。
 * Frozen: Pure logic only; no real books and no network.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class ListenSyncIndexTests: XCTestCase {
    private func meta(chapters: [ReaderbookMetaChapter]) -> ReaderbookMeta {
        ReaderbookMeta(bookID: "b1", title: "书名", author: "作者",
                       totalChapters: chapters.count, chapters: chapters)
    }

    private func info(_ id: String, index: Int = 1) -> ReaderbookMetaChapter {
        ReaderbookMetaChapter(id: id, index: index, title: "第 \(index) 章",
                              audioFile: "audio/\(id).m4a",
                              textFile: "chapters/\(id).json",
                              syncFile: "sync/\(id)_sync.json")
    }

    private func sentence(_ id: String, _ text: String) -> ReaderbookSentence {
        ReaderbookSentence(id: id, text: text)
    }

    private func build(_ sentences: [ReaderbookSentence]) throws -> BuiltListenChapter {
        let chapter = ReaderbookChapter(
            chapterID: "ch01", title: "第一章",
            paragraphs: [ReaderbookParagraph(id: "p1", sentences: sentences)]
        )
        return try ListenChapterBuilder.build(meta: meta(chapters: [info("ch01")]),
                                              chapterInfo: info("ch01"), chapter: chapter)
    }

    private func sync(_ values: [(String, Double, Double)]) -> [ReaderbookSyncEntry] {
        values.map { ReaderbookSyncEntry(sentenceID: $0.0, start: $0.1, end: $0.2) }
    }

    func testEmptySentenceKeepsDeviceIndicesAligned() throws {
        let built = try build([
            sentence("s1", "甲。"),
            sentence("s2", "   "),
            sentence("s3", "乙。"),
        ])
        XCTAssertEqual(built.sentenceIDs, ["s1", "s3"])

        let index = ListenSyncIndex(
            syncEntries: sync([("s1", 0.0, 1.0), ("s2", 1.0, 2.0), ("s3", 2.0, 3.0)]),
            chapter: built
        )
        XCTAssertEqual(index.count, 2)
        XCTAssertEqual(index.skippedSentenceIDs, ["s2"])
        XCTAssertEqual(index.sentence(atDeviceIndex: 0)?.sentenceID, "s1")
        XCTAssertEqual(index.sentence(atDeviceIndex: 1)?.sentenceID, "s3")
        XCTAssertEqual(index.seekTimeMs(forSentenceIndex: 1), 2_000)

        // 空句的音频区间没有设备句号，画面停在上一句。
        // The skipped sentence has no device index, so the screen stays on the previous one.
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 1_500), 0)
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 1_999), 0)
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 2_000), 1)
    }

    func testBoundariesGapsAndEnd() throws {
        let built = try build([sentence("s1", "A"), sentence("s2", "B"), sentence("s3", "C")])
        let index = ListenSyncIndex(
            syncEntries: sync([("s1", 0.0, 2.0), ("s2", 3.0, 4.0), ("s3", 5.0, 6.0)]),
            chapter: built
        )
        XCTAssertEqual(index.sentenceIndex(atTimeMs: -1), 0)
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 0), 0)
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 1_999), 0)
        // 句间空隙仍算前一句。/ A gap still belongs to the previous sentence.
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 2_999), 0)
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 3_000), 1)
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 4_999), 1)
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 5_000), 2)
        // 末句之后停在末句。/ After the last sentence, stay on the last one.
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 60_000), 2)
        XCTAssertEqual(index.durationMs, 6_000)
    }

    func testMissingSyncEntryCollapsesToPreviousEnd() throws {
        let built = try build([sentence("s1", "A"), sentence("s2", "B")])
        let index = ListenSyncIndex(
            syncEntries: sync([("s1", 0.0, 1.0)]),
            chapter: built
        )
        XCTAssertEqual(index.seekTimeMs(forSentenceIndex: 1), 1_000)
        XCTAssertEqual(index.sentence(atDeviceIndex: 1)?.startMs, 1_000)
        XCTAssertEqual(index.sentence(atDeviceIndex: 1)?.endMs, 1_000)
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 1_000), 1)
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 10_000), 1)
    }

    func testNonMonotonicSyncIsClamped() throws {
        let built = try build([sentence("s1", "A"), sentence("s2", "B")])
        let index = ListenSyncIndex(
            syncEntries: sync([("s1", 3.0, 4.0), ("s2", 1.0, 2.0)]),
            chapter: built
        )
        XCTAssertEqual(index.seekTimeMs(forSentenceIndex: 0), 3_000)
        XCTAssertEqual(index.seekTimeMs(forSentenceIndex: 1), 3_000)
        XCTAssertEqual(index.sentenceIndex(atTimeMs: 3_500), 1)
    }

    func testRoundTripThroughSeekTimes() throws {
        let built = try build([sentence("s1", "A"), sentence("s2", "B"), sentence("s3", "C")])
        let index = ListenSyncIndex(
            syncEntries: sync([("s1", 0.1, 1.2), ("s2", 1.3, 2.4), ("s3", 2.5, 3.6)]),
            chapter: built
        )
        for deviceIndex in 0..<index.count {
            let time = try XCTUnwrap(index.seekTimeMs(forSentenceIndex: deviceIndex))
            XCTAssertEqual(index.sentenceIndex(atTimeMs: time), deviceIndex)
        }
        XCTAssertEqual(index.deviceIndex(forSentenceID: "s2"), 1)
        XCTAssertNil(index.deviceIndex(forSentenceID: "missing"))
    }

    func testOutOfRangeReturnsNil() {
        let empty = BuiltListenChapter(
            chapter: ListenChapter(chapterID: "ch01", title: "", bookTitle: "",
                                   chapterIndex: 1, chapterTotal: 1,
                                   text: "A", sentenceStarts: [0]),
            sentenceIDs: [], skippedSentenceIDs: [], orderedSentenceIDs: [],
            indexBySentenceID: [:]
        )
        let index = ListenSyncIndex(syncEntries: [], chapter: empty)
        XCTAssertNil(index.sentenceIndex(atTimeMs: 0))
        XCTAssertNil(index.seekTimeMs(forSentenceIndex: 0))
        XCTAssertNil(index.sentence(atDeviceIndex: 0))
        XCTAssertEqual(index.durationMs, 0)
    }
}
