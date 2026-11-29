/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把一章 .readerbook 正文拼成听书 payload：按段落接句、段落间单换行、
 * 英文相邻字母/数字补一个空格，并计算每句的 UTF-8 起点。空句跳过但保留映射。
 *
 * English: Turn one .readerbook chapter into a listen payload: join sentences in
 * paragraph order with a single newline between paragraphs, add a space between
 * adjacent English letters/digits, and compute each sentence's UTF-8 start.
 * Empty sentences are skipped while keeping the id mapping.
 *
 * 冻结：不做 TTS 文本替换、不按文本匹配；只按句子 id 和拼接结果计算偏移。
 * Frozen: No TTS text substitution and no text matching; offsets come only from ids and the joined text.
 */

import Foundation

/// 构建结果：payload 之外保留句子 id 映射，供播放端和 M5-B 使用。
/// Build result: keeps sentence-id mappings beyond the payload for the player and M5-B.
public struct BuiltListenChapter: Equatable, Sendable {
    public let chapter: ListenChapter
    /// payload 句序 → 原句 id / payload order to source sentence id.
    public let sentenceIDs: [String]
    /// 被跳过的空句 / skipped empty sentences.
    public let skippedSentenceIDs: [String]
    /// 原章节里的全部句 id（含空句），按出现顺序 / all source ids, including empty ones, in order.
    public let orderedSentenceIDs: [String]
    private let indexBySentenceID: [String: Int]

    init(chapter: ListenChapter, sentenceIDs: [String], skippedSentenceIDs: [String],
         orderedSentenceIDs: [String], indexBySentenceID: [String: Int]) {
        self.chapter = chapter
        self.sentenceIDs = sentenceIDs
        self.skippedSentenceIDs = skippedSentenceIDs
        self.orderedSentenceIDs = orderedSentenceIDs
        self.indexBySentenceID = indexBySentenceID
    }

    /// 状态里的 sentence id 若被跳过，取下一个可见句；末尾则取上一个。
    /// If a state sentence id was skipped, use the next visible one; at the end, the previous.
    public func visibleIndex(forSentenceID id: String) -> Int? {
        if let index = indexBySentenceID[id] { return index }
        guard let ordinal = orderedSentenceIDs.firstIndex(of: id) else { return nil }
        var index = ordinal + 1
        while index < orderedSentenceIDs.count {
            if let found = indexBySentenceID[orderedSentenceIDs[index]] { return found }
            index += 1
        }
        index = ordinal
        while index > 0 {
            index -= 1
            if let found = indexBySentenceID[orderedSentenceIDs[index]] { return found }
        }
        return nil
    }
}

public enum ListenChapterBuilder {
    public static func build(meta: ReaderbookMeta, chapterInfo: ReaderbookMetaChapter,
                             chapter: ReaderbookChapter) throws -> BuiltListenChapter {
        if !chapter.chapterID.isEmpty, chapter.chapterID != chapterInfo.id {
            throw ListenError.invalidChapter("chapter id \(chapter.chapterID) does not match \(chapterInfo.id)")
        }

        var text = ""
        var offset = 0
        var starts: [Int] = []
        var ids: [String] = []
        var skipped: [String] = []
        var ordered: [String] = []
        var indexByID: [String: Int] = [:]
        var seen = Set<String>()
        var previousText: String?
        var wroteParagraph = false

        for paragraph in chapter.paragraphs {
            guard let sentences = paragraph.sentences, !sentences.isEmpty else { continue }
            var firstInParagraph = true
            var contributed = false
            for sentence in sentences {
                guard seen.insert(sentence.id).inserted else {
                    throw ListenError.invalidChapter("duplicate sentence id \(sentence.id)")
                }
                ordered.append(sentence.id)
                if sentence.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    skipped.append(sentence.id)
                    continue
                }
                if wroteParagraph, firstInParagraph {
                    text += "\n"
                    offset += 1
                }
                if !firstInParagraph, let previousText, needsSpace(previousText, sentence.text) {
                    text += " "
                    offset += 1
                }
                starts.append(offset)
                ids.append(sentence.id)
                indexByID[sentence.id] = ids.count - 1
                text += sentence.text
                offset += sentence.text.utf8.count
                previousText = sentence.text
                firstInParagraph = false
                contributed = true
            }
            if contributed { wroteParagraph = true }
        }

        guard !ids.isEmpty else {
            throw ListenError.invalidChapter("chapter has no non-empty sentences")
        }
        let total = meta.totalChapters > 0 ? meta.totalChapters : meta.chapters.count
        let payload = ListenChapter(
            chapterID: chapterInfo.id,
            title: chapter.title.isEmpty ? chapterInfo.title : chapter.title,
            bookTitle: meta.title,
            chapterIndex: chapterInfo.index,
            chapterTotal: total,
            text: text,
            sentenceStarts: starts
        )
        // 编码阶段统一校验上限与 UTF-8 边界。/ Encoding validates limits and UTF-8 boundaries once.
        _ = try ListenChapterEncoder.encode(payload)
        return BuiltListenChapter(
            chapter: payload,
            sentenceIDs: ids,
            skippedSentenceIDs: skipped,
            orderedSentenceIDs: ordered,
            indexBySentenceID: indexByID
        )
    }

    private static func needsSpace(_ previous: String, _ next: String) -> Bool {
        guard let last = previous.last, let first = next.first else { return false }
        guard !last.isWhitespace, !first.isWhitespace else { return false }
        return isASCIIAlphanumeric(last) && isASCIIAlphanumeric(first)
    }

    private static func isASCIIAlphanumeric(_ character: Character) -> Bool {
        character.isASCII && (character.isLetter || character.isNumber)
    }
}
