/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板任务的跨设备同步。本地存档仍在 Application Support/ReadPico/
 * dashboard-editor.json；同步目录存在时，同一份 DashboardDocument 再写成
 * Dashboard/dashboard.json，Mac 与 iOS 各写各的目录，读取时按较新的修改时间合并。
 *
 * English: Cross-device sync for dashboard tasks. The local archive stays at
 * Application Support/ReadPico/dashboard-editor.json; when a sync directory is
 * set, the same DashboardDocument is also written to Dashboard/dashboard.json.
 * Each device writes the shared folder and reads merge by the newest timestamp.
 *
 * 冻结：只读写自己的 JSON 文件；不碰 .readerbook、不联网、不渲染。
 * Frozen: Reads and writes its own JSON files only; no .readerbook, network or rendering.
 */

import Foundation

/// 一次读取结果及它的时间来源 / one read result and where its timestamp came from.
public struct DashboardSyncSnapshot: Equatable, Sendable {
    /// 合并来源 / which side won the merge.
    public enum Source: String, Equatable, Sendable {
        /// 本地存档 / the local archive.
        case local
        /// 同步目录 / the shared folder.
        case shared
    }

    /// 读到的文档 / the decoded document.
    public let document: DashboardDocument
    /// 合并用的修改时间 / modification time used for merging.
    public let modifiedAt: Date
    /// 胜出来源 / the winning side.
    public let source: Source

    public init(document: DashboardDocument, modifiedAt: Date, source: Source) {
        self.document = document
        self.modifiedAt = modifiedAt
        self.source = source
    }
}

/// 本地与同步目录双写的看板存储；每次读都取较新的一份。
/// A dashboard store that double-writes local and shared files and reads the newer one.
public final class DashboardSyncStore {
    /// 本地存档文件名 / local archive file name.
    public static let localFileName = "dashboard-editor.json"
    /// 同步目录里的子目录名 / sub-directory inside the sync folder.
    public static let sharedFolderName = "Dashboard"
    /// 同步目录里的文件名 / file name inside the sync folder.
    public static let sharedFileName = "dashboard.json"

    /// 本地存档路径：Application Support/ReadPico/dashboard-editor.json。
    /// Local archive: Application Support/ReadPico/dashboard-editor.json.
    public static var defaultLocalURL: URL {
        let base = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first ?? URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
            .appendingPathComponent("Library/Application Support")
        return base.appendingPathComponent("ReadPico/\(localFileName)")
    }

    /// 本地存档文件 / the local archive file.
    public let localURL: URL

    private let fileManager: FileManager
    private let lock = NSLock()
    private var _syncDirectory: URL?

    /// 初始化；`syncDirectory` 通常是 ReaderbookLibraryStore 的同步根目录。
    /// Initialize; `syncDirectory` is normally the ReaderbookLibraryStore sync root.
    public init(localURL: URL = DashboardSyncStore.defaultLocalURL,
                syncDirectory: URL? = nil,
                fileManager: FileManager = .default) {
        self.localURL = localURL
        self.fileManager = fileManager
        self._syncDirectory = syncDirectory?.standardizedFileURL
    }

    /// 当前同步目录；nil 表示只在本地存档。/ the current sync folder; nil keeps everything local.
    public var syncDirectory: URL? {
        lock.lock()
        defer { lock.unlock() }
        return _syncDirectory
    }

    /// 同步文件位置：<sync>/Dashboard/dashboard.json。/ the shared file under the sync folder.
    public var syncFileURL: URL? {
        lock.lock()
        defer { lock.unlock() }
        return sharedFileURLUnlocked()
    }

    /// 切换同步目录；下次读写即生效。/ Switch the sync folder; the next read or write picks it up.
    public func setSyncDirectory(_ url: URL?) {
        lock.lock()
        defer { lock.unlock() }
        _syncDirectory = url?.standardizedFileURL
    }

    /// 读取较新的一份；两边都没有或都损坏时为 nil。
    /// Read the newer side; nil when both sides are missing or corrupt.
    public func load() -> DashboardDocument? {
        loadSnapshot()?.document
    }

    /// 读取较新的一份并保留来源，界面可以提示“来自同步文件夹”。
    /// Read the newer side and keep its source so the UI can say where it came from.
    public func loadSnapshot() -> DashboardSyncSnapshot? {
        lock.lock()
        defer { lock.unlock() }
        let local = readSnapshotUnlocked(at: localURL, source: .local)
        let shared = sharedFileURLUnlocked().flatMap {
            readSnapshotUnlocked(at: $0, source: .shared)
        }
        switch (local, shared) {
        case (nil, nil):
            return nil
        case (let local?, nil):
            return local
        case (nil, let shared?):
            return shared
        case (let local?, let shared?):
            // 时间相等时保留本地，避免刚做的编辑被对端同刻状态覆盖。
            // On a tie keep local, so a fresh edit is not overwritten by an equal remote state.
            return shared.modifiedAt > local.modifiedAt ? shared : local
        }
    }

    /// 双写本地与同步目录；同步不可写时静默跳过，本地照常保存。
    /// Double-write local and shared files; an unwritable sync folder is skipped silently.
    public func save(_ document: DashboardDocument) {
        lock.lock()
        defer { lock.unlock() }
        writeUnlocked(document, to: localURL)
        if let shared = sharedFileURLUnlocked() {
            writeUnlocked(document, to: shared)
        }
    }

    /// 把已经解码的 `updated` 标签还原成时间，供合并比较。
    /// Parse the `updated` label back into a date for merge comparison.
    public static func parseTimestamp(_ text: String) -> Date? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        return formatter.date(from: trimmed)
    }

    /* ---- 读写 / Read and write ---- */

    /// 已持锁时计算同步文件路径，避免 NSLock 重入死锁。
    /// Compute the shared path while holding the lock, so the non-recursive NSLock cannot deadlock.
    private func sharedFileURLUnlocked() -> URL? {
        _syncDirectory?
            .appendingPathComponent(Self.sharedFolderName, isDirectory: true)
            .appendingPathComponent(Self.sharedFileName)
    }

    private func readSnapshotUnlocked(at url: URL,
                                      source: DashboardSyncSnapshot.Source) -> DashboardSyncSnapshot? {
        guard let data = try? Data(contentsOf: url),
              let document = try? DashboardDocument.decode(data) else {
            return nil
        }
        let fileDate = (try? fileManager.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date
        let labelDate = document.updated.flatMap { Self.parseTimestamp($0) }
        let modifiedAt = [fileDate, labelDate].compactMap { $0 }.max() ?? .distantPast
        return DashboardSyncSnapshot(document: document, modifiedAt: modifiedAt, source: source)
    }

    private func writeUnlocked(_ document: DashboardDocument, to url: URL) {
        do {
            try fileManager.createDirectory(
                at: url.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            let data = try encoder.encode(document)
            try data.write(to: url, options: .atomic)
        } catch {
            // 同步是尽力而为；写失败不影响本地编辑。/ Sync is best effort; a failed write must not block editing.
        }
    }
}
