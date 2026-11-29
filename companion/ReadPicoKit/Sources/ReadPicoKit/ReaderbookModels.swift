/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：.readerbook 包内的 JSON 模型，字段严格对应 epub_read/docs/CONTRACTS.md v1。
 * 只做解码；路径解析在 ReaderbookPackage，播放与界面不在这里。
 *
 * English: JSON models inside a .readerbook package, matching v1 of
 * epub_read/docs/CONTRACTS.md exactly. Decoding only; ReaderbookPackage resolves
 * paths, while playback and UI live elsewhere.
 *
 * 冻结：字段名与契约一致；新增字段保持可选，不改变已有语义。
 * Frozen: Field names follow the contract; new fields stay optional without changing existing meaning.
 */

import Foundation

/// meta.json / the package manifest.
public struct ReaderbookMeta: Codable, Equatable, Sendable {
    public let bookID: String
    public let title: String
    public let author: String
    public let coverImage: String?
    public let version: Int
    public let totalChapters: Int
    public let totalDurationSec: Double?
    public let chapters: [ReaderbookMetaChapter]

    enum CodingKeys: String, CodingKey {
        case bookID = "book_id"
        case title, author, version, chapters
        case coverImage = "cover_image"
        case totalChapters = "total_chapters"
        case totalDurationSec = "total_duration_sec"
    }

    public init(
        bookID: String,
        title: String,
        author: String,
        coverImage: String? = nil,
        version: Int = 1,
        totalChapters: Int,
        totalDurationSec: Double? = nil,
        chapters: [ReaderbookMetaChapter]
    ) {
        self.bookID = bookID
        self.title = title
        self.author = author
        self.coverImage = coverImage
        self.version = version
        self.totalChapters = totalChapters
        self.totalDurationSec = totalDurationSec
        self.chapters = chapters
    }
}

/// meta.json 的 chapters[] 条目。/ One entry of meta.json's chapters[].
public struct ReaderbookMetaChapter: Codable, Equatable, Sendable {
    public let id: String
    public let index: Int
    public let title: String
    public let group: String?
    public let audioFile: String
    public let textFile: String
    public let syncFile: String
    public let durationSec: Double

    enum CodingKeys: String, CodingKey {
        case id, index, title, group
        case audioFile = "audio_file"
        case textFile = "text_file"
        case syncFile = "sync_file"
        case durationSec = "duration_sec"
    }

    public init(
        id: String,
        index: Int,
        title: String,
        group: String? = nil,
        audioFile: String,
        textFile: String,
        syncFile: String,
        durationSec: Double = 0
    ) {
        self.id = id
        self.index = index
        self.title = title
        self.group = group
        self.audioFile = audioFile
        self.textFile = textFile
        self.syncFile = syncFile
        self.durationSec = durationSec
    }
}

/// chapters/chXX.json / a chapter body.
public struct ReaderbookChapter: Codable, Equatable, Sendable {
    public let chapterID: String
    public let title: String
    public let paragraphs: [ReaderbookParagraph]

    enum CodingKeys: String, CodingKey {
        case chapterID = "chapter_id"
        case title, paragraphs
    }

    public init(chapterID: String, title: String, paragraphs: [ReaderbookParagraph]) {
        self.chapterID = chapterID
        self.title = title
        self.paragraphs = paragraphs
    }
}

/// 段落；type == "image" 时由 src 指向插图。/ A paragraph; type == "image" points at an illustration through src.
public struct ReaderbookParagraph: Codable, Equatable, Sendable {
    public let id: String
    public let type: String?
    public let src: String?
    public let sentences: [ReaderbookSentence]?

    public init(id: String, type: String? = nil, src: String? = nil,
                sentences: [ReaderbookSentence]? = nil) {
        self.id = id
        self.type = type
        self.src = src
        self.sentences = sentences
    }
}

/// 展示原文与句内样式；spans 偏移按 Unicode 码点计。/ Display text and inline spans; span offsets count Unicode code points.
public struct ReaderbookSentence: Codable, Equatable, Sendable {
    public let id: String
    public let text: String
    public let spans: [ReaderbookSpan]?

    public init(id: String, text: String, spans: [ReaderbookSpan]? = nil) {
        self.id = id
        self.text = text
        self.spans = spans
    }
}

public struct ReaderbookSpan: Codable, Equatable, Hashable, Sendable {
    public let start: Int
    public let end: Int
    public let bold: Bool?
    public let italic: Bool?

    public init(start: Int, end: Int, bold: Bool? = nil, italic: Bool? = nil) {
        self.start = start
        self.end = end
        self.bold = bold
        self.italic = italic
    }
}

/// sync/chXX_sync.json 一行。/ One line of sync/chXX_sync.json.
public struct ReaderbookSyncEntry: Codable, Equatable, Sendable {
    public let sentenceID: String
    public let start: Double
    public let end: Double
    public let degraded: Bool?

    enum CodingKeys: String, CodingKey {
        case sentenceID = "sentence_id"
        case start, end, degraded
    }

    public init(sentenceID: String, start: Double, end: Double, degraded: Bool? = nil) {
        self.sentenceID = sentenceID
        self.start = start
        self.end = end
        self.degraded = degraded
    }
}
