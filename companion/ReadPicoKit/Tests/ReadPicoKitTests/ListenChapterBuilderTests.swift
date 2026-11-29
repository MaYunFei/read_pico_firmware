/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：听书 payload 构建测试：段落拼接、英文补空格、空句跳过与 id 映射。
 *
 * English: Listen payload builder tests: paragraph joining, English spacing, empty
 * sentence skipping and id mapping.
 *
 * 冻结：只测拼接规则，不联网、不读真实书籍。
 * Frozen: Only joining rules are tested; no network and no real books.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class ListenChapterBuilderTests: XCTestCase {
    private func meta(chapters: [ReaderbookMetaChapter]) -> ReaderbookMeta {
        ReaderbookMeta(bookID: "b1", title: "书名", author: "作者",
                       totalChapters: chapters.count, chapters: chapters)
    }

    private func info(_ id: String, index: Int = 1, title: String = "第一章") -> ReaderbookMetaChapter {
        ReaderbookMetaChapter(id: id, index: index, title: title,
                              audioFile: "audio/\(id).m4a",
                              textFile: "chapters/\(id).json",
                              syncFile: "sync/\(id)_sync.json")
    }

    private func paragraph(_ id: String, _ sentences: [ReaderbookSentence]) -> ReaderbookParagraph {
        ReaderbookParagraph(id: id, sentences: sentences)
    }

    private func build(_ paragraphs: [ReaderbookParagraph]) throws -> BuiltListenChapter {
        let chapter = ReaderbookChapter(chapterID: "ch01", title: "第一章", paragraphs: paragraphs)
        return try ListenChapterBuilder.build(meta: meta(chapters: [info("ch01")]),
                                              chapterInfo: info("ch01"), chapter: chapter)
    }

    func testEnglishSentencesShareOneSpace() throws {
        let built = try build([paragraph("p1", [
            ReaderbookSentence(id: "s1", text: "Hello"),
            ReaderbookSentence(id: "s2", text: "World"),
        ])])
        XCTAssertEqual(built.chapter.text, "Hello World")
        XCTAssertEqual(built.chapter.sentenceStarts, [0, 6])
        XCTAssertEqual(built.sentenceIDs, ["s1", "s2"])
        XCTAssertEqual(built.visibleIndex(forSentenceID: "s2"), 1)
    }

    func testPunctuationBoundaryDoesNotDoubleSpace() throws {
        let built = try build([paragraph("p1", [
            ReaderbookSentence(id: "s1", text: "Hello."),
            ReaderbookSentence(id: "s2", text: "World."),
        ])])
        XCTAssertEqual(built.chapter.text, "Hello.World.")
        XCTAssertEqual(built.chapter.sentenceStarts, [0, 6])
    }

    func testChineseSentencesAddNoSpace() throws {
        let built = try build([paragraph("p1", [
            ReaderbookSentence(id: "s1", text: "你好。"),
            ReaderbookSentence(id: "s2", text: "再见。"),
        ])])
        XCTAssertEqual(built.chapter.text, "你好。再见。")
        XCTAssertEqual(built.chapter.sentenceStarts, [0, 9])
    }

    func testParagraphsJoinWithNewline() throws {
        let built = try build([
            paragraph("p1", [ReaderbookSentence(id: "s1", text: "A")]),
            paragraph("p2", [ReaderbookSentence(id: "s2", text: "B")]),
        ])
        XCTAssertEqual(built.chapter.text, "A\nB")
        XCTAssertEqual(built.chapter.sentenceStarts, [0, 2])
        XCTAssertEqual(built.chapter.sentenceCount, 2)
    }

    func testEmptySentenceIsSkippedButMapped() throws {
        let built = try build([paragraph("p1", [
            ReaderbookSentence(id: "s1", text: "甲。"),
            ReaderbookSentence(id: "s2", text: "   "),
            ReaderbookSentence(id: "s3", text: "乙。"),
        ])])
        XCTAssertEqual(built.chapter.text, "甲。乙。")
        XCTAssertEqual(built.chapter.sentenceStarts, [0, 6])
        XCTAssertEqual(built.sentenceIDs, ["s1", "s3"])
        XCTAssertEqual(built.skippedSentenceIDs, ["s2"])
        XCTAssertEqual(built.orderedSentenceIDs, ["s1", "s2", "s3"])
        XCTAssertEqual(built.visibleIndex(forSentenceID: "s2"), 1)
        XCTAssertEqual(built.visibleIndex(forSentenceID: "s3"), 1)
    }

    func testSkippedSentenceAtEndFallsBackToPreviousVisible() throws {
        let built = try build([paragraph("p1", [
            ReaderbookSentence(id: "s1", text: "甲。"),
            ReaderbookSentence(id: "s2", text: ""),
        ])])
        XCTAssertEqual(built.visibleIndex(forSentenceID: "s2"), 0)
        XCTAssertNil(built.visibleIndex(forSentenceID: "missing"))
    }

    func testImageParagraphsAreIgnored() throws {
        let built = try build([
            ReaderbookParagraph(id: "img", type: "image", src: "images/1.png"),
            paragraph("p1", [ReaderbookSentence(id: "s1", text: "正文。")]),
        ])
        XCTAssertEqual(built.chapter.text, "正文。")
        XCTAssertEqual(built.chapter.sentenceStarts, [0])
    }

    func testTitlesFallBackToMetaChapter() throws {
        let info = info("ch01")
        let chapter = ReaderbookChapter(chapterID: "ch01", title: "",
                                        paragraphs: [paragraph("p1", [ReaderbookSentence(id: "s1", text: "A")])])
        let built = try ListenChapterBuilder.build(meta: meta(chapters: [info]),
                                                   chapterInfo: info, chapter: chapter)
        XCTAssertEqual(built.chapter.title, "第一章")
        XCTAssertEqual(built.chapter.bookTitle, "书名")
        XCTAssertEqual(built.chapter.chapterIndex, 1)
        XCTAssertEqual(built.chapter.chapterTotal, 1)
    }

    func testSyncEntriesMapToVisibleSentenceIndices() throws {
        let built = try build([paragraph("p1", [
            ReaderbookSentence(id: "s1", text: "甲。"),
            ReaderbookSentence(id: "s2", text: " "),
            ReaderbookSentence(id: "s3", text: "乙。"),
        ])])
        let sync = [
            ReaderbookSyncEntry(sentenceID: "s1", start: 0, end: 1),
            ReaderbookSyncEntry(sentenceID: "s2", start: 1, end: 2),
            ReaderbookSyncEntry(sentenceID: "s3", start: 2, end: 3),
        ]
        XCTAssertEqual(sync.map { built.visibleIndex(forSentenceID: $0.sentenceID) }, [0, 1, 1])
    }

    func testDuplicateSentenceIDThrows() {
        let paragraphs = [paragraph("p1", [
            ReaderbookSentence(id: "s1", text: "A"),
            ReaderbookSentence(id: "s1", text: "B"),
        ])]
        XCTAssertThrowsError(try build(paragraphs)) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }

    func testChapterIDMismatchThrows() {
        let chapter = ReaderbookChapter(chapterID: "ch99", title: "",
                                        paragraphs: [paragraph("p1", [ReaderbookSentence(id: "s1", text: "A")])])
        XCTAssertThrowsError(try ListenChapterBuilder.build(meta: meta(chapters: [info("ch01")]),
                                                            chapterInfo: info("ch01"), chapter: chapter)) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }

    func testChapterWithoutSentencesThrows() {
        XCTAssertThrowsError(try build([])) { error in
            guard case ListenError.invalidChapter = error else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }
}
