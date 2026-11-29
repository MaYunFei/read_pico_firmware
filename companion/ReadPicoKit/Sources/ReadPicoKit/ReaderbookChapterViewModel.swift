/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把一章正文组装成阅读器直接可用的段落模型：标题、正文段落（每句带段落内
 * 文本、样式区间与设备句号）和插图段落。设备句号取 ListenSyncIndex，与听书页
 * 的高亮和点句跳转完全一致；空句按 ListenChapterBuilder 的规则跳过。
 *
 * English: Assemble one chapter into paragraphs a reader can render directly:
 * heading or body paragraphs (each sentence carrying its display text, style spans
 * and device sentence index) plus image paragraphs. Device indices come from
 * ListenSyncIndex, so highlighting and tap-to-seek match the Listen page exactly;
 * empty sentences are skipped exactly as ListenChapterBuilder does.
 *
 * 冻结：不做排版、不读音频；设备句号只从 ListenSyncIndex 取，绝不按文本重算。
 * Frozen: No layout and no audio; device indices come only from ListenSyncIndex and are never recomputed from text.
 */

import Foundation

/// 一句在阅读器里的样子 / one sentence as the reader sees it.
public struct ReaderbookSentenceView: Identifiable, Equatable, Sendable {
    /// 原句 id / source sentence id.
    public let id: String
    /// 展示原文 / display text.
    public let text: String
    /// 句内样式区间 / inline style spans.
    public let spans: [ReaderbookSpan]
    /// 设备句号；空句被跳过时为 nil / device index; nil for skipped empty sentences.
    public let deviceIndex: Int?
    /// 音频起点毫秒 / audio start in milliseconds.
    public let startMs: Int?
    /// 音频终点毫秒 / audio end in milliseconds.
    public let endMs: Int?

    /// 是否拥有正音频区间 / whether it owns a positive audio interval.
    public var hasAudio: Bool {
        guard let startMs, let endMs else { return false }
        return endMs > startMs
    }
}

/// 正文段落 / a body paragraph.
public struct ReaderbookParagraphView: Identifiable, Equatable, Sendable {
    /// 原段落 id / source paragraph id.
    public let id: String
    /// 原 type 字段 / the source type field.
    public let type: String?
    /// 是否作为小标题渲染 / render as a subheading.
    public let isHeading: Bool
    /// 段落内可见句子 / visible sentences inside the paragraph.
    public let sentences: [ReaderbookSentenceView]
}

/// 插图段落 / an illustration paragraph.
public struct ReaderbookImageBlock: Identifiable, Equatable, Sendable {
    /// 原段落 id / source paragraph id.
    public let id: String
    /// 包内相对路径 / package-relative path.
    public let source: String
    /// 图片原始数据；缺失时为 nil / raw image bytes, nil when missing.
    public let data: Data?
}

/// 阅读器的一个块 / one reader block.
public enum ReaderbookChapterBlock: Identifiable, Equatable, Sendable {
    /// 正文或小标题 / body text or a subheading.
    case paragraph(ReaderbookParagraphView)
    /// 插图 / illustration.
    case image(ReaderbookImageBlock)

    public var id: String {
        switch self {
        case .paragraph(let paragraph): return paragraph.id
        case .image(let image): return image.id
        }
    }
}

/// 一章的阅读器模型 / the reader model for one chapter.
public struct ReaderbookChapterViewModel: Equatable, Sendable {
    /// 章节 id / chapter id.
    public let chapterID: String
    /// 章节标题 / chapter title.
    public let title: String
    /// 按原书顺序的块 / blocks in book order.
    public let blocks: [ReaderbookChapterBlock]
    /// 展平后的可见句，按设备句号顺序 / flattened visible sentences in device order.
    public let sentences: [ReaderbookSentenceView]
    /// 与本模型共享的音频对齐索引 / the audio alignment index shared with the player.
    public let syncIndex: ListenSyncIndex
    /// payload 构建时跳过的空句 / empty sentences skipped when building the payload.
    public let skippedSentenceIDs: [String]
    /// 章节时长毫秒 / chapter duration in milliseconds.
    public let durationMs: Int
    /// 章节序号（从 1 开始）/ chapter ordinal, one-based.
    public let chapterIndex: Int
    /// 章节总数 / total chapters.
    public let chapterTotal: Int

    /// 用已解码的章节与 payload 构建，图片通过闭包加载。
    /// Build from a decoded chapter and payload; images come through a loader closure.
    public init(chapter: ReaderbookChapter,
                built: BuiltListenChapter,
                syncEntries: [ReaderbookSyncEntry],
                imageData: (String) -> Data? = { _ in nil }) {
        let syncIndex = ListenSyncIndex(syncEntries: syncEntries, chapter: built)
        var blocks: [ReaderbookChapterBlock] = []
        var flattened: [ReaderbookSentenceView] = []

        for paragraph in chapter.paragraphs {
            if paragraph.type == "image" {
                guard let source = paragraph.src, !source.isEmpty else { continue }
                blocks.append(.image(ReaderbookImageBlock(
                    id: paragraph.id,
                    source: source,
                    data: imageData(source)
                )))
                continue
            }
            guard let sourceSentences = paragraph.sentences, !sourceSentences.isEmpty else {
                continue
            }
            var visible: [ReaderbookSentenceView] = []
            for sentence in sourceSentences {
                guard !sentence.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    continue
                }
                let deviceIndex = syncIndex.deviceIndex(forSentenceID: sentence.id)
                let aligned = deviceIndex.flatMap { syncIndex.sentence(atDeviceIndex: $0) }
                visible.append(ReaderbookSentenceView(
                    id: sentence.id,
                    text: sentence.text,
                    spans: sentence.spans ?? [],
                    deviceIndex: deviceIndex,
                    startMs: aligned?.startMs,
                    endMs: aligned?.endMs
                ))
            }
            guard !visible.isEmpty else { continue }
            blocks.append(.paragraph(ReaderbookParagraphView(
                id: paragraph.id,
                type: paragraph.type,
                isHeading: Self.isHeading(paragraph.type),
                sentences: visible
            )))
            flattened.append(contentsOf: visible)
        }

        self.chapterID = chapter.chapterID.isEmpty ? built.chapter.chapterID : chapter.chapterID
        self.title = chapter.title.isEmpty ? built.chapter.title : chapter.title
        self.blocks = blocks
        self.sentences = flattened
        self.syncIndex = syncIndex
        self.skippedSentenceIDs = built.skippedSentenceIDs
        self.durationMs = syncIndex.durationMs
        self.chapterIndex = built.chapter.chapterIndex
        self.chapterTotal = built.chapter.chapterTotal
    }

    /// 直接从包里读正文、sync 与插图。/ Read the chapter, sync and images straight from a package.
    public init(package: ReaderbookPackage,
                chapterInfo: ReaderbookMetaChapter,
                built: BuiltListenChapter,
                syncEntries: [ReaderbookSyncEntry]) throws {
        let chapter = try package.chapter(chapterInfo)
        self.init(chapter: chapter, built: built, syncEntries: syncEntries,
                  imageData: { try? package.data(for: $0) })
    }

    /// 设备句号取第 index 句 / the sentence at a device index.
    public func sentence(atDeviceIndex index: Int) -> ReaderbookSentenceView? {
        sentences.first { $0.deviceIndex == index }
    }

    /// 原句 id 对应的设备句号 / device index for a source sentence id.
    public func deviceIndex(forSentenceID id: String) -> Int? {
        syncIndex.deviceIndex(forSentenceID: id)
    }

    private static func isHeading(_ type: String?) -> Bool {
        guard let type = type?.lowercased() else { return false }
        return ["heading", "title", "h1", "h2", "h3", "h4"].contains(type)
    }
}
