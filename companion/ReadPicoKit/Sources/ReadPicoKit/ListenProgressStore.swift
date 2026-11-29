/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：有声书播放进度持久化。按 bookID 记住章节、毫秒位置与倍速，并记住最近
 * 打开的 .readerbook 路径；默认文件在 Application Support/ReadPico 下。
 *
 * English: Audiobook progress persistence. Remembers chapter, millisecond position
 * and rate per bookID, plus the most recently opened .readerbook path; the default
 * file lives under Application Support/ReadPico.
 *
 * 冻结：只读写自己的 JSON 文件；不碰 .readerbook、不联网。
 * Frozen: Reads and writes its own JSON file only; never touches .readerbook files or the network.
 */

import Foundation

/// 一本书的断点 / one book's bookmark.
public struct ListenBookmark: Codable, Equatable, Sendable {
    /// 章节 id / chapter id.
    public var chapterID: String
    /// 章节内毫秒位置 / position within the chapter in milliseconds.
    public var positionMs: Int
    /// 播放倍速 / playback rate.
    public var rate: Double
    /// 最后保存时间 / last save time.
    public var updatedAt: Date

    public init(chapterID: String, positionMs: Int, rate: Double, updatedAt: Date = Date()) {
        self.chapterID = chapterID
        self.positionMs = positionMs
        self.rate = rate
        self.updatedAt = updatedAt
    }
}

/// 进度文件的完整内容 / the whole progress file.
public struct ListenProgressSnapshot: Codable, Equatable, Sendable {
    /// 最近打开的 .readerbook 路径 / most recently opened .readerbook path.
    public var lastBookPath: String?
    /// 每本书的断点，键为 bookID / bookmarks keyed by bookID.
    public var books: [String: ListenBookmark]

    public init(lastBookPath: String? = nil, books: [String: ListenBookmark] = [:]) {
        self.lastBookPath = lastBookPath
        self.books = books
    }
}

/// 线程安全的进度存储；文件很小，每次读改写都直接落盘。
/// Thread-safe progress store; the file is tiny, so each update reads, edits and writes it.
public final class ListenProgressStore {
    /// 存储文件路径 / the storage file path.
    public let url: URL
    private let lock = NSLock()

    /// 默认文件：Application Support/ReadPico/listen-progress.json。
    /// Default file: Application Support/ReadPico/listen-progress.json.
    public static var defaultURL: URL {
        let base = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first ?? FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support")
        return base.appendingPathComponent("ReadPico/listen-progress.json")
    }

    public init(url: URL = ListenProgressStore.defaultURL) {
        self.url = url
    }

    /// 读取完整快照；文件缺失或损坏时返回空快照。/ Read the snapshot; missing or corrupt files yield an empty one.
    public func load() -> ListenProgressSnapshot {
        lock.lock()
        defer { lock.unlock() }
        return readUnlocked()
    }

    /// 写回完整快照 / write the whole snapshot back.
    public func save(_ snapshot: ListenProgressSnapshot) {
        lock.lock()
        defer { lock.unlock() }
        writeUnlocked(snapshot)
    }

    /// 一本书的断点 / one book's bookmark.
    public func bookmark(forBookID bookID: String) -> ListenBookmark? {
        load().books[bookID]
    }

    /// 最近打开的 .readerbook 路径 / the most recently opened .readerbook path.
    public func lastBookPath() -> String? {
        load().lastBookPath
    }

    /// 更新一本书的断点，保留其它书。/ Update one bookmark, keeping every other book.
    public func update(bookID: String, chapterID: String, positionMs: Int, rate: Double) {
        lock.lock()
        defer { lock.unlock() }
        var snapshot = readUnlocked()
        snapshot.books[bookID] = ListenBookmark(
            chapterID: chapterID,
            positionMs: max(0, positionMs),
            rate: ListenProgressStore.normalizedRate(rate),
            updatedAt: Date()
        )
        writeUnlocked(snapshot)
    }

    /// 记住最近打开的书籍路径 / remember the last opened book path.
    public func setLastBookPath(_ path: String?) {
        lock.lock()
        defer { lock.unlock() }
        var snapshot = readUnlocked()
        snapshot.lastBookPath = path
        writeUnlocked(snapshot)
    }

    /// 清空全部进度 / clear all progress.
    public func clear() {
        lock.lock()
        defer { lock.unlock() }
        try? FileManager.default.removeItem(at: url)
    }

    /// 把倍速收敛到可播放范围。/ Clamp a rate into the playable range.
    public static func normalizedRate(_ rate: Double) -> Double {
        guard rate.isFinite, rate > 0 else { return 1.0 }
        return min(max(rate, 0.5), 3.0)
    }

    /* ---- 读改写 / Read and write ---- */

    private func readUnlocked() -> ListenProgressSnapshot {
        guard let data = try? Data(contentsOf: url) else { return ListenProgressSnapshot() }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return (try? decoder.decode(ListenProgressSnapshot.self, from: data)) ?? ListenProgressSnapshot()
    }

    private func writeUnlocked(_ snapshot: ListenProgressSnapshot) {
        do {
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            encoder.dateEncodingStrategy = .iso8601
            try encoder.encode(snapshot).write(to: url, options: .atomic)
        } catch {
            // 进度是尽力而为；写失败不打断播放。/ Progress is best effort; a failed write must not stop playback.
        }
    }
}
