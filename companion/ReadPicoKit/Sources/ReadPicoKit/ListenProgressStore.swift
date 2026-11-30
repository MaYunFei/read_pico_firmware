/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：有声书播放进度持久化。按 bookID 记住章节、毫秒位置与倍速，并记住最近
 * 打开的 .readerbook 路径；默认文件在 Application Support/ReadPico 下。可再指定
 * 同步目录的 Progress/<bookID>.json，每本书一个文件，读写时按 updatedAt 最新合并，
 * 避免多设备抢写同一份总文件。
 *
 * English: Audiobook progress persistence. Remembers chapter, millisecond position
 * and rate per bookID, plus the most recently opened .readerbook path; the default
 * file lives under Application Support/ReadPico. An optional sync directory adds one
 * Progress/<bookID>.json per book, merged by the newest updatedAt on read so several
 * devices never overwrite one shared total file.
 *
 * 冻结：只读写自己的 JSON 文件；不碰 .readerbook、不联网。
 * Frozen: Reads and writes its own JSON files only; never touches .readerbook files or the network.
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

/// 同步目录里单本书的进度文件 / the per-book progress file in a sync directory.
///
/// 一个 bookID 一个文件，多个设备各写各的书，iCloud 不会把它们合并冲突。
/// One file per bookID, so each device writes its own book and iCloud never
/// resolves a conflict between them.
public struct ListenBookProgressFile: Codable, Equatable, Sendable {
    /// 书 id / book id.
    public var bookID: String
    /// 章节 id / chapter id.
    public var chapterID: String
    /// 章节内毫秒位置 / position within the chapter in milliseconds.
    public var positionMs: Int
    /// 播放倍速 / playback rate.
    public var rate: Double
    /// 最后保存时间，合并时较新者胜出。/ last save time; the newest wins when merging.
    public var updatedAt: Date

    enum CodingKeys: String, CodingKey {
        case bookID = "book_id"
        case chapterID = "chapter_id"
        case positionMs = "position_ms"
        case rate
        case updatedAt = "updated_at"
    }

    public init(bookID: String, chapterID: String, positionMs: Int,
                rate: Double, updatedAt: Date) {
        self.bookID = bookID
        self.chapterID = chapterID
        self.positionMs = positionMs
        self.rate = rate
        self.updatedAt = updatedAt
    }

    public init(bookID: String, bookmark: ListenBookmark) {
        self.init(bookID: bookID, chapterID: bookmark.chapterID,
                  positionMs: bookmark.positionMs, rate: bookmark.rate,
                  updatedAt: bookmark.updatedAt)
    }

    /// 转成内存断点 / the in-memory bookmark.
    public var bookmark: ListenBookmark {
        ListenBookmark(chapterID: chapterID, positionMs: positionMs,
                       rate: rate, updatedAt: updatedAt)
    }
}

/// 线程安全的进度存储；文件很小，每次读改写都直接落盘。
/// Thread-safe progress store; the file is tiny, so each update reads, edits and writes it.
public final class ListenProgressStore {
    /// 存储文件路径 / the storage file path.
    public let url: URL
    private let lock = NSLock()
    private var _sharedDirectory: URL?

    /// 默认文件：Application Support/ReadPico/listen-progress.json。
    /// Default file: Application Support/ReadPico/listen-progress.json.
    public static var defaultURL: URL {
        let base = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first ?? URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
            .appendingPathComponent("Library/Application Support")
        return base.appendingPathComponent("ReadPico/listen-progress.json")
    }

    /// 初始化。/ Initialize.
    ///
    /// `sharedDirectory` 指向同步目录的 `Progress/` 文件夹；为空时只读写本地总文件。
    /// `sharedDirectory` is the sync directory's `Progress/` folder; nil keeps everything local.
    public init(url: URL = ListenProgressStore.defaultURL,
                sharedDirectory: URL? = nil) {
        self.url = url
        self._sharedDirectory = sharedDirectory
    }

    /// 同步目录的 Progress 文件夹 / the Progress folder inside a sync directory.
    public var sharedDirectory: URL? {
        lock.lock()
        defer { lock.unlock() }
        return _sharedDirectory
    }

    /// 切换同步目录；下次读写即生效。/ Switch the sync folder; the next read or write picks it up.
    public func setSharedDirectory(_ directory: URL?) {
        lock.lock()
        defer { lock.unlock() }
        _sharedDirectory = directory
    }

    /// 单书进度文件名，已做路径安全处理。/ The per-book file name after path sanitising.
    public static func progressFileName(forBookID bookID: String) -> String {
        ReaderbookAudioCache.safeComponent(bookID) + ".json"
    }

    /// 读取完整快照；文件缺失或损坏时返回空快照，并合并同步目录里更新的进度。
    /// Read the snapshot; missing or corrupt files yield an empty one, then newer
    /// progress from the sync folder is merged in.
    public func load() -> ListenProgressSnapshot {
        lock.lock()
        defer { lock.unlock() }
        var snapshot = readUnlocked()
        mergeSharedUnlocked(into: &snapshot)
        return snapshot
    }

    /// 写回完整快照 / write the whole snapshot back.
    public func save(_ snapshot: ListenProgressSnapshot) {
        lock.lock()
        defer { lock.unlock() }
        writeUnlocked(snapshot)
        for (bookID, bookmark) in snapshot.books {
            writeSharedUnlocked(bookID: bookID, bookmark: bookmark)
        }
    }

    /// 一本书的断点 / one book's bookmark.
    public func bookmark(forBookID bookID: String) -> ListenBookmark? {
        load().books[bookID]
    }

    /// 最近打开的 .readerbook 路径 / the most recently opened .readerbook path.
    public func lastBookPath() -> String? {
        load().lastBookPath
    }

    /// 更新一本书的断点，保留其它书，并双写同步目录。
    /// Update one bookmark, keep every other book, and mirror it into the sync folder.
    public func update(bookID: String, chapterID: String, positionMs: Int, rate: Double) {
        lock.lock()
        defer { lock.unlock() }
        var snapshot = readUnlocked()
        let bookmark = ListenBookmark(
            chapterID: chapterID,
            positionMs: max(0, positionMs),
            rate: ListenProgressStore.normalizedRate(rate),
            updatedAt: Date()
        )
        snapshot.books[bookID] = bookmark
        writeUnlocked(snapshot)
        writeSharedUnlocked(bookID: bookID, bookmark: bookmark)
    }

    /// 记住最近打开的书籍路径 / remember the last opened book path.
    public func setLastBookPath(_ path: String?) {
        lock.lock()
        defer { lock.unlock() }
        var snapshot = readUnlocked()
        snapshot.lastBookPath = path
        writeUnlocked(snapshot)
    }

    /// 删除一本书的进度（本地与同步目录）。/ Remove one book's progress locally and in the sync folder.
    public func remove(bookID: String) {
        lock.lock()
        defer { lock.unlock() }
        var snapshot = readUnlocked()
        snapshot.books.removeValue(forKey: bookID)
        writeUnlocked(snapshot)
        if let directory = _sharedDirectory {
            let file = directory.appendingPathComponent(
                ListenProgressStore.progressFileName(forBookID: bookID)
            )
            try? FileManager.default.removeItem(at: file)
        }
    }

    /// 清空本机进度；同步目录保持不动，避免误删另一台设备的进度。
    /// Clear local progress; the sync folder is left alone so another device's progress survives.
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

    /// 合并同步目录里比本地更新的单书进度。/ Merge per-book files newer than the local snapshot.
    private func mergeSharedUnlocked(into snapshot: inout ListenProgressSnapshot) {
        guard let directory = _sharedDirectory else { return }
        let files = (try? FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        )) ?? []
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        for file in files where file.pathExtension.lowercased() == "json" {
            guard let data = try? Data(contentsOf: file),
                  let record = try? decoder.decode(ListenBookProgressFile.self, from: data) else {
                continue
            }
            if let local = snapshot.books[record.bookID],
               local.updatedAt >= record.updatedAt {
                continue
            }
            snapshot.books[record.bookID] = record.bookmark
        }
    }

    /// 写入同步目录的单书文件。/ Write the per-book file into the sync directory.
    private func writeSharedUnlocked(bookID: String, bookmark: ListenBookmark) {
        guard let directory = _sharedDirectory else { return }
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let file = directory.appendingPathComponent(
                ListenProgressStore.progressFileName(forBookID: bookID)
            )
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            encoder.dateEncodingStrategy = .iso8601
            let record = ListenBookProgressFile(bookID: bookID, bookmark: bookmark)
            try encoder.encode(record).write(to: file, options: .atomic)
        } catch {
            // 同步是尽力而为；写失败不影响本机播放。/ Sync is best effort; a failed write must not stop playback.
        }
    }
}
