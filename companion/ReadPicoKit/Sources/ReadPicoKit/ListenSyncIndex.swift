/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：音文对齐索引。把 sync 章节文件里的句子时间戳映射到设备实际收到的 payload
 * 句号（ListenChapterBuilder 已跳过空句），提供时间→句号与句号→时间的二分查找。
 *
 * English: Audio/text alignment index. Maps sentence timestamps from the sync chapter
 * files onto
 * the payload sentence numbers the device actually receives (ListenChapterBuilder
 * has already skipped empty sentences), with binary searches in both directions.
 *
 * 冻结：句号只按 payload 顺序；空句不占设备句号，其音频时间归到前一个可见句。
 * Frozen: Device indices follow payload order only; skipped sentences take no
 * device index and their audio time belongs to the previous visible sentence.
 */

import Foundation

/// 一句的对齐结果 / one aligned sentence.
public struct ListenSyncSentence: Equatable, Sendable {
    /// 设备句号（0 基，payload 顺序）/ device sentence index (zero-based, payload order).
    public let deviceIndex: Int
    /// 原章节句 id / source sentence id.
    public let sentenceID: String
    /// 音频起点毫秒 / audio start in milliseconds.
    public let startMs: Int
    /// 音频终点毫秒 / audio end in milliseconds.
    public let endMs: Int

    public init(deviceIndex: Int, sentenceID: String, startMs: Int, endMs: Int) {
        self.deviceIndex = deviceIndex
        self.sentenceID = sentenceID
        self.startMs = startMs
        self.endMs = endMs
    }

    /// 是否有实际音频区间 / whether the sentence owns a positive audio interval.
    public var hasAudio: Bool { endMs > startMs }
}

/// 时间轴与设备句号的双向映射 / two-way mapping between the timeline and device indices.
public struct ListenSyncIndex: Equatable, Sendable {
    /// 按设备句号排列的句子 / sentences ordered by device index.
    public let sentences: [ListenSyncSentence]
    /// payload 构建时跳过的空句 / empty sentences skipped while building the payload.
    public let skippedSentenceIDs: [String]

    private let starts: [Int]
    private let indicesBySentenceID: [String: Int]

    /// 用 sync 条目与构建结果建立索引。/ Build the index from sync entries and the built payload.
    public init(syncEntries: [ReaderbookSyncEntry], chapter: BuiltListenChapter) {
        var byID: [String: ReaderbookSyncEntry] = [:]
        for entry in syncEntries where byID[entry.sentenceID] == nil {
            byID[entry.sentenceID] = entry
        }

        var sentences: [ListenSyncSentence] = []
        sentences.reserveCapacity(chapter.sentenceIDs.count)
        var starts: [Int] = []
        starts.reserveCapacity(chapter.sentenceIDs.count)
        var indices: [String: Int] = [:]
        var previousStart = 0
        var previousEnd = 0

        for (deviceIndex, sentenceID) in chapter.sentenceIDs.enumerated() {
            let rawStart: Int
            let rawEnd: Int
            if let entry = byID[sentenceID] {
                rawStart = Self.milliseconds(entry.start)
                rawEnd = Self.milliseconds(entry.end)
            } else {
                // 没有时间戳的句子退化成上一句结束处的零长区间。
                // A sentence without a timestamp collapses to a zero-length point at the previous end.
                rawStart = previousEnd
                rawEnd = previousEnd
            }
            // 保持时间轴单调，二分查找才成立。/ Keep the timeline monotonic so binary search stays valid.
            let start = max(rawStart, previousStart)
            let end = max(rawEnd, start)
            sentences.append(ListenSyncSentence(deviceIndex: deviceIndex, sentenceID: sentenceID,
                                                startMs: start, endMs: end))
            starts.append(start)
            indices[sentenceID] = deviceIndex
            previousStart = start
            previousEnd = end
        }

        self.sentences = sentences
        self.skippedSentenceIDs = chapter.skippedSentenceIDs
        self.starts = starts
        self.indicesBySentenceID = indices
    }

    /// 设备句号数量 / number of device sentences.
    public var count: Int { sentences.count }

    /// 时间轴总长（末句终点）/ timeline length in milliseconds (last sentence end).
    public var durationMs: Int { sentences.last?.endMs ?? 0 }

    /// 取一句；越界返回 nil。/ One sentence; nil when out of range.
    public func sentence(atDeviceIndex index: Int) -> ListenSyncSentence? {
        guard sentences.indices.contains(index) else { return nil }
        return sentences[index]
    }

    /// 原句 id 对应的设备句号。/ Device index for a source sentence id.
    public func deviceIndex(forSentenceID id: String) -> Int? {
        indicesBySentenceID[id]
    }

    /// 当前播放时间命中哪一句。/ Which sentence the current time falls in.
    ///
    /// 句间空隙归前一句；开头之前钳到第一句；末句之后停在末句。
    /// Gaps belong to the previous sentence; before the first start clamps to the
    /// first sentence, and after the last start stays on the last sentence.
    public func sentenceIndex(atTimeMs timeMs: Int) -> Int? {
        guard !starts.isEmpty else { return nil }
        if timeMs <= starts[0] { return 0 }

        var low = 0
        var high = starts.count - 1
        var found = 0
        while low <= high {
            let middle = (low + high) / 2
            if starts[middle] <= timeMs {
                found = middle
                low = middle + 1
            } else {
                high = middle - 1
            }
        }
        return found
    }

    /// 点击设备第 index 句时应跳到的音频毫秒。/ Audio millisecond to seek to for device sentence index.
    public func seekTimeMs(forSentenceIndex index: Int) -> Int? {
        guard starts.indices.contains(index) else { return nil }
        return starts[index]
    }

    /// 秒转毫秒，四舍五入到整数。/ Seconds to whole milliseconds, rounded.
    private static func milliseconds(_ seconds: Double) -> Int {
        guard seconds.isFinite else { return 0 }
        return max(0, Int((seconds * 1000).rounded()))
    }
}
