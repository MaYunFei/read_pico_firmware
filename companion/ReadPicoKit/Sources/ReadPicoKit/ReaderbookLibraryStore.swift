/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：本地书架。解析同步目录（优先 iCloud Drive 的 ReadPico/，否则本地
 * Application Support/ReadPico/Library），在 Books/ 里导入、扫描和删除
 * .readerbook，并把 ListenProgressStore 的断点折算成每本书的阅读进度。
 *
 * English: The local shelf. Resolves a sync directory (iCloud Drive's ReadPico/
 * first, otherwise local Application Support/ReadPico/Library), imports, scans and
 * removes .readerbook files under Books/, and folds ListenProgressStore bookmarks
 * into per-book reading progress.
 *
 * 冻结：只读包内 meta.json 与封面；不改包内容、不联网、不算句子。
 * Frozen: Reads only meta.json and the cover; never edits packages, uses the network or computes sentences.
 */

import Foundation

/// 书架里的一本书 / one book on the shelf.
public struct LibraryBookItem: Identifiable, Equatable, Sendable {
    /// 稳定书名 id / stable book id.
    public let bookID: String
    /// 书名 / title.
    public let title: String
    /// 作者 / author.
    public let author: String
    /// 章节数 / chapter count.
    public let totalChapters: Int
    /// 全书时长（秒），可能缺失 / total duration in seconds, optional.
    public let totalDurationSec: Double?
    /// 封面原始数据 / raw cover bytes.
    public let coverData: Data?
    /// 包在书架里的位置 / package location inside the shelf.
    public let fileURL: URL
    /// 文件修改时间 / file modification date.
    public let modifiedAt: Date
    /// 上次阅读/收听进度；从未打开时为 nil / last progress, nil when never opened.
    public let progress: LibraryBookProgress?

    public var id: String { bookID }
}

/// 一本书的阅读进度摘要 / reading-progress summary for one book.
public struct LibraryBookProgress: Equatable, Sendable {
    /// 全书进度 0...1 / whole-book progress in 0...1.
    public let fraction: Double
    /// 当前章节 id / current chapter id.
    public let chapterID: String
    /// 当前章节标题 / current chapter title.
    public let chapterTitle: String
    /// 当前章节序号（从 1 开始）/ current chapter ordinal, one-based.
    public let chapterIndex: Int
    /// 章节内毫秒位置 / position within the chapter in milliseconds.
    public let positionMs: Int
    /// 最后保存时间 / last save time.
    public let updatedAt: Date

    public init(fraction: Double, chapterID: String, chapterTitle: String,
                chapterIndex: Int, positionMs: Int, updatedAt: Date) {
        self.fraction = fraction
        self.chapterID = chapterID
        self.chapterTitle = chapterTitle
        self.chapterIndex = chapterIndex
        self.positionMs = positionMs
        self.updatedAt = updatedAt
    }
}

/// 书架错误 / shelf errors.
public enum ReaderbookLibraryError: Error, Equatable, CustomStringConvertible {
    case notAReaderbook(String)
    case notDownloaded(String)
    case missingBook(String)
    case io(String)

    public var description: String {
        switch self {
        case .notAReaderbook(let name):
            return "不是 .readerbook 文件 / not a .readerbook file: \(name)"
        case .notDownloaded(let name):
            return "iCloud 文件尚未下载 / not downloaded from iCloud yet: \(name)"
        case .missingBook(let bookID):
            return "书架里找不到这本书 / book not on the shelf: \(bookID)"
        case .io(let reason):
            return "书架读写失败 / shelf I/O failed: \(reason)"
        }
    }
}

/// 同步目录里的书架；所有路径都在这层解析，界面只拿结果。
/// The shelf inside a sync directory; all paths resolve here, and the UI only reads results.
public final class ReaderbookLibraryStore {
    /// 自定义同步目录在 UserDefaults 里的键 / UserDefaults key for a custom sync folder.
    public static let customDirectoryKey = "readerbook.library.directory"

    /// 当前同步目录（含 Books/ 与 Progress/）/ current sync directory (holds Books/ and Progress/).
    public private(set) var syncDirectory: URL
    /// .readerbook 存放目录 / where .readerbook files live.
    public private(set) var booksDirectory: URL
    /// 单书进度文件目录 / where per-book progress files live.
    public private(set) var progressDirectory: URL
    /// 进度存储；与播放器共享同一个实例，目录切换会同步生效。
    /// Progress store; shared with the player, so a folder switch takes effect at once.
    public let progressStore: ListenProgressStore

    private let fileManager: FileManager
    private let userDefaults: UserDefaults

    /// 初始化；`syncDirectory` 为空时优先自定义目录，其次 iCloud Drive，最后本地回退。
    /// Initialize; a nil `syncDirectory` prefers the custom folder, then iCloud Drive, then the local fallback.
    public init(syncDirectory: URL? = nil,
                progressStore: ListenProgressStore? = nil,
                fileManager: FileManager = .default,
                userDefaults: UserDefaults = .standard) {
        self.fileManager = fileManager
        self.userDefaults = userDefaults

        let resolved = syncDirectory
            ?? Self.storedCustomDirectory(userDefaults: userDefaults)
            ?? Self.defaultSyncDirectory(fileManager: fileManager)
        self.syncDirectory = resolved.standardizedFileURL
        self.booksDirectory = resolved.appendingPathComponent("Books", isDirectory: true)
        self.progressDirectory = resolved.appendingPathComponent("Progress", isDirectory: true)

        let store = progressStore ?? ListenProgressStore()
        store.setSharedDirectory(self.progressDirectory)
        self.progressStore = store
    }

    /* ---- 目录解析 / Directory resolution ---- */

    /// iCloud Drive 根目录；未登录或未开启时为 nil。/ iCloud Drive root; nil when signed out or off.
    public static func iCloudDriveRoot(homeDirectory: URL? = nil,
                                       fileManager: FileManager = .default) -> URL? {
        let home = homeDirectory ?? URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
        let root = home.appendingPathComponent(
            "Library/Mobile Documents/com~apple~CloudDocs", isDirectory: true
        )
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: root.path, isDirectory: &isDirectory),
              isDirectory.boolValue else { return nil }
        return root
    }

    /// 本地回退目录：Application Support/ReadPico/Library。
    /// Local fallback: Application Support/ReadPico/Library.
    public static func fallbackDirectory(homeDirectory: URL? = nil,
                                         fileManager: FileManager = .default) -> URL {
        let base: URL
        if let homeDirectory {
            base = homeDirectory.appendingPathComponent("Library/Application Support", isDirectory: true)
        } else {
            base = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
                    .appendingPathComponent("Library/Application Support", isDirectory: true)
        }
        return base.appendingPathComponent("ReadPico/Library", isDirectory: true)
    }

    /// 默认同步目录：iCloud Drive 存在时用 ReadPico/，否则本地回退。
    /// Default sync directory: iCloud Drive's ReadPico/ when present, otherwise the local fallback.
    public static func defaultSyncDirectory(homeDirectory: URL? = nil,
                                            fileManager: FileManager = .default) -> URL {
        if let root = iCloudDriveRoot(homeDirectory: homeDirectory, fileManager: fileManager) {
            return root.appendingPathComponent("ReadPico", isDirectory: true)
        }
        return fallbackDirectory(homeDirectory: homeDirectory, fileManager: fileManager)
    }

    /// 用户保存的自定义目录 / the custom folder saved by the user.
    public static func storedCustomDirectory(userDefaults: UserDefaults = .standard) -> URL? {
        guard let path = userDefaults.string(forKey: customDirectoryKey),
              !path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return URL(fileURLWithPath: path, isDirectory: true)
    }

    /// 切换同步目录；nil 表示恢复默认，自定义路径会持久化。
    /// `persistPath` 为假时只在本进程生效，iOS 用 Security-Scoped Bookmark 自己保存授权。
    /// Switch the sync directory; nil restores the default and a custom path is persisted.
    /// With `persistPath` false it only applies to this process, so iOS can keep a security-scoped bookmark instead.
    public func setSyncDirectory(_ url: URL?, persistPath: Bool = true) {
        if persistPath {
            if let url {
                userDefaults.set(url.path, forKey: Self.customDirectoryKey)
            } else {
                userDefaults.removeObject(forKey: Self.customDirectoryKey)
            }
        }
        let resolved = (url ?? Self.defaultSyncDirectory(fileManager: fileManager)).standardizedFileURL
        syncDirectory = resolved
        booksDirectory = resolved.appendingPathComponent("Books", isDirectory: true)
        progressDirectory = resolved.appendingPathComponent("Progress", isDirectory: true)
        progressStore.setSharedDirectory(progressDirectory)
    }

    /// 当前目录是否落在 iCloud Drive 里 / whether the current folder sits in iCloud Drive.
    public var isUsingICloudDrive: Bool {
        guard let root = Self.iCloudDriveRoot(fileManager: fileManager) else { return false }
        return syncDirectory.path.hasPrefix(root.standardizedFileURL.path + "/")
    }

    /// 确保 Books/ 与 Progress/ 存在 / make sure Books/ and Progress/ exist.
    public func ensureDirectories() throws {
        do {
            try fileManager.createDirectory(at: booksDirectory, withIntermediateDirectories: true)
            try fileManager.createDirectory(at: progressDirectory, withIntermediateDirectories: true)
        } catch {
            throw ReaderbookLibraryError.io(error.localizedDescription)
        }
    }

    /* ---- 导入 / Import ---- */

    /// 把外部 .readerbook 复制进书架；同 bookID 更新原文件，同名不同书另起名字。
    /// Copy an external .readerbook into the shelf; the same bookID overwrites,
    /// while a different book with the same file name gets a unique one.
    @discardableResult
    public func importBook(from sourceURL: URL) throws -> LibraryBookItem {
        let name = sourceURL.lastPathComponent
        if name.lowercased().hasSuffix(".icloud") {
            throw ReaderbookLibraryError.notDownloaded(name)
        }
        guard sourceURL.pathExtension.lowercased() == "readerbook" else {
            throw ReaderbookLibraryError.notAReaderbook(name)
        }
        let meta: ReaderbookMeta
        do {
            meta = try ReaderbookPackage(url: sourceURL).meta()
        } catch {
            throw ReaderbookLibraryError.io("\(name): \(error)")
        }

        try ensureDirectories()
        let source = sourceURL.standardizedFileURL
        let destination: URL
        if let existing = try existingBookURL(bookID: meta.bookID) {
            destination = existing
        } else {
            destination = uniqueDestination(fileName: name)
        }

        if source != destination.standardizedFileURL {
            do {
                if fileManager.fileExists(atPath: destination.path) {
                    try fileManager.removeItem(at: destination)
                }
                try fileManager.copyItem(at: source, to: destination)
            } catch {
                throw ReaderbookLibraryError.io(error.localizedDescription)
            }
        }
        return try item(at: destination, meta: meta)
    }

    /// 找出同 bookID 的现有文件。/ Locate an existing file with the same bookID.
    private func existingBookURL(bookID: String) throws -> URL? {
        for file in try readerbookFiles() {
            guard let meta = try? ReaderbookPackage(url: file).meta() else { continue }
            if meta.bookID == bookID { return file }
        }
        return nil
    }

    /// 同名的不同书加序号，避免覆盖。/ Append a counter for a different book with a taken name.
    private func uniqueDestination(fileName: String) -> URL {
        let base = (fileName as NSString).deletingPathExtension
        let ext = (fileName as NSString).pathExtension
        var candidate = booksDirectory.appendingPathComponent(fileName)
        var counter = 2
        while fileManager.fileExists(atPath: candidate.path) {
            candidate = booksDirectory.appendingPathComponent("\(base) (\(counter)).\(ext)")
            counter += 1
        }
        return candidate
    }

    /* ---- 扫描 / Scan ---- */

    /// 扫描书架，按修改时间从新到旧；读不出 meta 的文件跳过。
    /// Scan the shelf newest first; files whose meta cannot be read are skipped.
    public func scanBooks() -> [LibraryBookItem] {
        guard let files = try? readerbookFiles() else { return [] }
        var items: [LibraryBookItem] = []
        var seen = Set<String>()
        for file in files {
            guard let meta = try? ReaderbookPackage(url: file).meta() else { continue }
            guard seen.insert(meta.bookID).inserted else { continue }
            guard let item = try? item(at: file, meta: meta) else { continue }
            items.append(item)
        }
        return items.sorted {
            if $0.modifiedAt != $1.modifiedAt { return $0.modifiedAt > $1.modifiedAt }
            return $0.title.localizedStandardCompare($1.title) == .orderedAscending
        }
    }

    /// 删除一本书（包与进度），返回是否真的删了文件。/ Remove a book (package and progress); true when a file was removed.
    @discardableResult
    public func removeBook(bookID: String) throws -> Bool {
        let files = try readerbookFiles()
        var removed = false
        for file in files {
            guard let meta = try? ReaderbookPackage(url: file).meta(),
                  meta.bookID == bookID else { continue }
            do {
                try fileManager.removeItem(at: file)
                removed = true
            } catch {
                throw ReaderbookLibraryError.io(error.localizedDescription)
            }
        }
        progressStore.remove(bookID: bookID)
        if !removed { throw ReaderbookLibraryError.missingBook(bookID) }
        return true
    }

    /// Books/ 下可作为书籍的文件，跳过隐藏文件与 iCloud 占位。
    /// Candidate files under Books/, skipping hidden files and iCloud placeholders.
    private func readerbookFiles() throws -> [URL] {
        guard fileManager.fileExists(atPath: booksDirectory.path) else { return [] }
        let files: [URL]
        do {
            files = try fileManager.contentsOfDirectory(
                at: booksDirectory,
                includingPropertiesForKeys: [.contentModificationDateKey, .isRegularFileKey],
                options: [.skipsHiddenFiles]
            )
        } catch {
            throw ReaderbookLibraryError.io(error.localizedDescription)
        }
        return files.filter {
            let name = $0.lastPathComponent
            guard $0.pathExtension.lowercased() == "readerbook" else { return false }
            return !name.hasPrefix(".") && !name.lowercased().hasSuffix(".icloud")
        }
    }

    /// 从包和进度组装书架条目 / assemble one shelf item from the package and progress.
    private func item(at file: URL, meta: ReaderbookMeta) throws -> LibraryBookItem {
        let attributes = try? fileManager.attributesOfItem(atPath: file.path)
        let modified = (attributes?[.modificationDate] as? Date) ?? .distantPast
        let cover = meta.coverImage.flatMap { path in
            try? ReaderbookPackage(url: file).data(for: path)
        }
        let bookmark = progressStore.bookmark(forBookID: meta.bookID)
        return LibraryBookItem(
            bookID: meta.bookID,
            title: meta.title,
            author: meta.author,
            totalChapters: meta.totalChapters,
            totalDurationSec: meta.totalDurationSec,
            coverData: cover,
            fileURL: file,
            modifiedAt: modified,
            progress: Self.progress(for: meta, bookmark: bookmark)
        )
    }

    /// 把断点折算成全书百分比 / fold a bookmark into whole-book progress.
    private static func progress(for meta: ReaderbookMeta,
                                 bookmark: ListenBookmark?) -> LibraryBookProgress? {
        guard let bookmark,
              let index = meta.chapters.firstIndex(where: { $0.id == bookmark.chapterID }) else {
            return nil
        }
        let chapter = meta.chapters[index]
        let positionSec = min(Double(max(0, bookmark.positionMs)) / 1000,
                              max(0, chapter.durationSec))
        let total = (meta.totalDurationSec ?? meta.chapters.reduce(0) { $0 + $1.durationSec })
        let before = meta.chapters.prefix(index).reduce(0) { $0 + $1.durationSec }
        let fraction: Double
        if total > 0 {
            fraction = (before + positionSec) / total
        } else {
            let count = max(meta.chapters.count, 1)
            fraction = Double(index) / Double(count)
        }
        return LibraryBookProgress(
            fraction: min(max(fraction, 0), 1),
            chapterID: chapter.id,
            chapterTitle: chapter.title,
            chapterIndex: index + 1,
            positionMs: max(0, bookmark.positionMs),
            updatedAt: bookmark.updatedAt
        )
    }
}
