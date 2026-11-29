/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：阅读器段落模型测试：空句跳过、多段落句号连续、插图独立成块、标题识别，
 * 并验证设备句号与 ListenSyncIndex 完全一致。
 *
 * English: Reader paragraph-model tests: empty sentences skipped, device indices
 * continuing across paragraphs, illustrations becoming their own blocks, headings
 * detected, and device indices matching ListenSyncIndex exactly.
 *
 * 冻结：全部在内存或临时目录完成。/ Frozen: Everything runs in memory or a temporary directory.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class ReaderbookChapterViewModelTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("ReaderbookChapterViewModelTests-\(UUID().uuidString)",
                                    isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func meta(_ chapters: [ReaderbookMetaChapter], title: String = "测试书") -> ReaderbookMeta {
        ReaderbookMeta(bookID: "book-1", title: title, author: "作者",
                       totalChapters: chapters.count,
                       totalDurationSec: chapters.reduce(0) { $0 + $1.durationSec },
                       chapters: chapters)
    }

    private func info(id: String, index: Int, duration: Double = 10) -> ReaderbookMetaChapter {
        ReaderbookMetaChapter(id: id, index: index, title: "第\(index)章",
                              audioFile: "audio/\(id).mp3",
                              textFile: "chapters/\(id).json",
                              syncFile: "sync/\(id)_sync.json",
                              durationSec: duration)
    }

    func testEmptySentencesAreSkippedAndIndicesStayAligned() throws {
        let chapter = ReaderbookChapter(
            chapterID: "ch01",
            title: "第一章",
            paragraphs: [
                TestReaderbookBook.paragraph("p1", [
                    TestReaderbookBook.sentence("s1", "第一句。"),
                    TestReaderbookBook.sentence("s2", "   "),
                    TestReaderbookBook.sentence("s3", "第二句。")
                ])
            ]
        )
        let info = self.info(id: "ch01", index: 1)
        let built = try ListenChapterBuilder.build(meta: meta([info]),
                                                   chapterInfo: info, chapter: chapter)
        let sync = [TestReaderbookBook.sync("s1", 0, 2),
                    TestReaderbookBook.sync("s2", 2, 2.5),
                    TestReaderbookBook.sync("s3", 2.5, 5)]
        let model = ReaderbookChapterViewModel(chapter: chapter, built: built, syncEntries: sync)

        XCTAssertEqual(model.blocks.count, 1)
        XCTAssertEqual(model.sentences.map(\.id), ["s1", "s3"])
        XCTAssertEqual(model.sentences.compactMap(\.deviceIndex), [0, 1])
        XCTAssertEqual(model.skippedSentenceIDs, ["s2"])
        XCTAssertEqual(model.sentences[1].startMs, 2500)
        XCTAssertEqual(model.sentences[1].endMs, 5000)
    }

    func testDeviceIndicesMatchListenSyncIndexAcrossParagraphs() throws {
        let chapter = ReaderbookChapter(
            chapterID: "ch01",
            title: "第一章",
            paragraphs: [
                TestReaderbookBook.paragraph("p1", [
                    TestReaderbookBook.sentence("s1", "A"),
                    TestReaderbookBook.sentence("s2", "B")
                ]),
                TestReaderbookBook.paragraph("p2", [
                    TestReaderbookBook.sentence("s3", "C")
                ]),
                ReaderbookParagraph(id: "p3", type: "heading",
                                    sentences: [TestReaderbookBook.sentence("s4", "标题")])
            ]
        )
        let info = self.info(id: "ch01", index: 1)
        let built = try ListenChapterBuilder.build(meta: meta([info]),
                                                   chapterInfo: info, chapter: chapter)
        let sync = [TestReaderbookBook.sync("s1", 0, 1),
                    TestReaderbookBook.sync("s2", 1, 2),
                    TestReaderbookBook.sync("s3", 2, 3),
                    TestReaderbookBook.sync("s4", 3, 4)]
        let model = ReaderbookChapterViewModel(chapter: chapter, built: built, syncEntries: sync)

        XCTAssertEqual(model.blocks.count, 3)
        XCTAssertEqual(model.sentences.compactMap(\.deviceIndex), [0, 1, 2, 3])
        XCTAssertEqual(model.syncIndex.sentences.map(\.sentenceID), ["s1", "s2", "s3", "s4"])
        for sentence in model.sentences {
            XCTAssertEqual(sentence.deviceIndex,
                           model.syncIndex.deviceIndex(forSentenceID: sentence.id))
        }
        if case .paragraph(let heading) = model.blocks[2] {
            XCTAssertTrue(heading.isHeading)
        } else {
            XCTFail("第三个块应是标题段落 / third block should be a heading paragraph")
        }
        XCTAssertFalse(model.blocks[0].isHeadingParagraph)
    }

    func testImageParagraphBecomesImageBlockWithData() throws {
        let imageBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x00, 0x01])
        let chapter = ReaderbookChapter(
            chapterID: "ch01",
            title: "第一章",
            paragraphs: [
                TestReaderbookBook.paragraph("p1", [TestReaderbookBook.sentence("s1", "前文")]),
                ReaderbookParagraph(id: "img1", type: "image", src: "images/a.png"),
                TestReaderbookBook.paragraph("p2", [TestReaderbookBook.sentence("s2", "后文")])
            ]
        )
        let info = self.info(id: "ch01", index: 1)
        let built = try ListenChapterBuilder.build(meta: meta([info]),
                                                   chapterInfo: info, chapter: chapter)
        let sync = [TestReaderbookBook.sync("s1", 0, 1),
                    TestReaderbookBook.sync("s2", 1, 2)]
        let model = ReaderbookChapterViewModel(
            chapter: chapter, built: built, syncEntries: sync,
            imageData: { path in path == "images/a.png" ? imageBytes : nil }
        )

        XCTAssertEqual(model.blocks.count, 3)
        guard case .image(let image) = model.blocks[1] else {
            return XCTFail("第二个块应是插图 / second block should be an image")
        }
        XCTAssertEqual(image.source, "images/a.png")
        XCTAssertEqual(image.data, imageBytes)
        XCTAssertEqual(model.sentences.compactMap(\.deviceIndex), [0, 1])
    }

    func testMissingImageDataStillKeepsBlock() throws {
        let chapter = ReaderbookChapter(
            chapterID: "ch01",
            title: "第一章",
            paragraphs: [
                ReaderbookParagraph(id: "img1", type: "image", src: "images/missing.png"),
                TestReaderbookBook.paragraph("p1", [TestReaderbookBook.sentence("s1", "正文")])
            ]
        )
        let info = self.info(id: "ch01", index: 1)
        let built = try ListenChapterBuilder.build(meta: meta([info]),
                                                   chapterInfo: info, chapter: chapter)
        let model = ReaderbookChapterViewModel(
            chapter: chapter, built: built,
            syncEntries: [TestReaderbookBook.sync("s1", 0, 1)],
            imageData: { _ in nil }
        )
        guard case .image(let image) = model.blocks.first else {
            return XCTFail("插图块应保留 / image block should remain")
        }
        XCTAssertNil(image.data)
    }

    func testPackageInitializerReadsChapterSyncAndImage() throws {
        let imageBytes = Data([1, 2, 3, 4])
        let paragraph = TestReaderbookBook.paragraph("p1", [
            TestReaderbookBook.sentence("s1", "从包里读出的正文。")
        ])
        let chapterSpec = TestReaderbookBook.Chapter(
            id: "ch01", index: 1, title: "第一章",
            paragraphs: [
                ReaderbookParagraph(id: "img1", type: "image", src: "images/pic.png"),
                paragraph
            ],
            sync: [TestReaderbookBook.sync("s1", 0.5, 2.5)]
        )
        let data = try TestReaderbookBook.make(
            chapters: [chapterSpec],
            extraFiles: [.init(name: "images/pic.png", data: imageBytes)]
        )
        let url = try TestReaderbookBook.write(data, named: "book.readerbook", in: directory)
        let package = try ReaderbookPackage(url: url)
        let manifest = try package.meta()
        let info = manifest.chapters[0]
        let chapter = try package.chapter(info)
        let built = try ListenChapterBuilder.build(meta: manifest, chapterInfo: info, chapter: chapter)
        let sync = try package.sync(info)
        let model = try ReaderbookChapterViewModel(
            package: package, chapterInfo: info, built: built, syncEntries: sync
        )

        XCTAssertEqual(model.chapterID, "ch01")
        XCTAssertEqual(model.title, "第一章")
        XCTAssertEqual(model.blocks.count, 2)
        guard case .image(let image) = model.blocks[0] else {
            return XCTFail("第一个块应是插图 / first block should be an image")
        }
        XCTAssertEqual(image.data, imageBytes)
        XCTAssertEqual(model.sentences.compactMap(\.deviceIndex), [0])
        XCTAssertEqual(model.sentences[0].startMs, 500)
        XCTAssertEqual(model.sentences[0].endMs, 2500)
    }
}

private extension ReaderbookChapterBlock {
    /// 测试用：判断是否为标题段落。/ Test helper: whether the block is a heading paragraph.
    var isHeadingParagraph: Bool {
        if case .paragraph(let paragraph) = self { return paragraph.isHeading }
        return false
    }
}
