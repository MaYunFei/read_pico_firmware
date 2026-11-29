/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：测试用 .readerbook 组装器：把正文、sync、封面编码进一个可被
 * ReaderbookPackage 读取的最小包；不写音频，除非用例自己指定。
 *
 * English: Test .readerbook assembler: encode chapters, sync and a cover into a
 * minimal package ReaderbookPackage can read; audio entries are optional.
 *
 * 冻结：只服务测试；不读真实书籍、不联网。
 * Frozen: Test-only; no real books and no network.
 */

import Foundation

@testable import ReadPicoKit

enum TestReaderbookBook {
    struct Chapter {
        var id: String = "ch01"
        var index: Int = 1
        var title: String = "第一章"
        var durationSec: Double = 10
        var chapterTitle: String?
        var paragraphs: [ReaderbookParagraph] = []
        var sync: [ReaderbookSyncEntry] = []

        var textFile: String { "chapters/\(id).json" }
        var syncFile: String { "sync/\(id)_sync.json" }
        var audioFile: String { "audio/\(id).mp3" }
    }

    /// 拼一个包；返回 ZIP 数据。/ Assemble a package and return ZIP bytes.
    static func make(bookID: String = "book-1",
                     title: String = "测试书",
                     author: String = "测试作者",
                     cover: Data? = nil,
                     chapters: [Chapter],
                     extraFiles: [TestReaderbookArchive.File] = []) throws -> Data {
        let encoder = JSONEncoder()
        let metaChapters = chapters.map {
            ReaderbookMetaChapter(
                id: $0.id,
                index: $0.index,
                title: $0.title,
                audioFile: $0.audioFile,
                textFile: $0.textFile,
                syncFile: $0.syncFile,
                durationSec: $0.durationSec
            )
        }
        let meta = ReaderbookMeta(
            bookID: bookID,
            title: title,
            author: author,
            coverImage: cover == nil ? nil : "cover.png",
            totalChapters: chapters.count,
            totalDurationSec: chapters.reduce(0) { $0 + $1.durationSec },
            chapters: metaChapters
        )

        var files: [TestReaderbookArchive.File] = [
            .init(name: "meta.json", data: try encoder.encode(meta))
        ]
        if let cover {
            files.append(.init(name: "cover.png", data: cover))
        }
        for chapter in chapters {
            let text = ReaderbookChapter(
                chapterID: chapter.id,
                title: chapter.chapterTitle ?? chapter.title,
                paragraphs: chapter.paragraphs
            )
            files.append(.init(name: chapter.textFile, data: try encoder.encode(text)))
            files.append(.init(name: chapter.syncFile, data: try encoder.encode(chapter.sync)))
        }
        files.append(contentsOf: extraFiles)
        return try TestReaderbookArchive.make(files)
    }

    /// 把包写到指定目录下的指定文件名。/ Write the package under a directory with a chosen name.
    @discardableResult
    static func write(_ data: Data, named name: String, in directory: URL) throws -> URL {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent(name)
        try data.write(to: url, options: .atomic)
        return url
    }

    /// 一段普通正文 / a simple sentence.
    static func sentence(_ id: String, _ text: String) -> ReaderbookSentence {
        ReaderbookSentence(id: id, text: text)
    }

    /// 一个普通段落 / a simple paragraph.
    static func paragraph(_ id: String, _ sentences: [ReaderbookSentence]) -> ReaderbookParagraph {
        ReaderbookParagraph(id: id, sentences: sentences)
    }

    /// sync 条目，秒为单位 / a sync entry in seconds.
    static func sync(_ id: String, _ start: Double, _ end: Double) -> ReaderbookSyncEntry {
        ReaderbookSyncEntry(sentenceID: id, start: start, end: end)
    }
}
