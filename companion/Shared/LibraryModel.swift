/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：书架界面状态。把 ReaderbookLibraryStore 的扫描、导入、删除与同步目录切换
 * 整理成 SwiftUI 可直接展示的 @Published 状态；不画界面、不拼请求。iOS 额外把
 * 文件夹授权保存成 Security-Scoped Bookmark，启动时恢复并保持访问权限。
 *
 * English: Shelf UI state. Turns ReaderbookLibraryStore scanning, importing, removal
 * and sync-folder switching into @Published state SwiftUI can render directly; it
 * paints no UI and builds no requests. On iOS it also stores folder access as a
 * security-scoped bookmark, restores it at launch and keeps the scope open.
 *
 * 冻结：导入/删除只经 ReadPicoKit；不在这里解析 .readerbook。
 * Frozen: Import and removal go through ReadPicoKit only; no package parsing here.
 */

import Combine
import Foundation
import ReadPicoKit

/// 同步目录切换通知；看板同步跟着换目录。/ sync-folder change notice; dashboard sync follows it.
extension Notification.Name {
    static let readPicoSyncDirectoryChanged = Notification.Name("readpico.syncDirectoryChanged")
}

@MainActor
final class LibraryModel: ObservableObject {
    /// iOS 保存文件夹授权的 UserDefaults 键 / UserDefaults key for the iOS folder bookmark.
    static let bookmarkKey = "readerbook.library.securityBookmark"

    /// 书架底层（目录、导入、扫描、进度）。/ the shelf store (directories, import, scan, progress).
    let store: ReaderbookLibraryStore
    /// 当前书架内容 / current shelf contents.
    @Published private(set) var books: [LibraryBookItem] = []
    /// 最近一次导入或删除失败的原因 / why the last import or removal failed.
    @Published private(set) var lastError: String?
    /// 正在复制文件 / a copy is in flight.
    @Published private(set) var isImporting = false
    /// 当前同步目录；切换后界面立即刷新。/ current sync folder; a switch refreshes the UI at once.
    @Published private(set) var syncDirectory: URL

    /// iOS 上仍保持访问权限的文件夹。/ the folder whose security scope is held on iOS.
    #if os(iOS)
    private var scopedURL: URL?
    #endif

    init(store: ReaderbookLibraryStore? = nil) {
        let resolved = store ?? Self.makeStore()
        self.store = resolved
        self.syncDirectory = resolved.syncDirectory
        refresh()
    }

    /// 解析 iOS 书签后交给书架；没有书签或解析失败时用默认目录。
    /// Resolve the iOS bookmark before handing the folder to the shelf; fall back to the default.
    private static func makeStore() -> ReaderbookLibraryStore {
        #if os(iOS)
        if let url = resolveBookmark() {
            return ReaderbookLibraryStore(syncDirectory: url)
        }
        #endif
        return ReaderbookLibraryStore()
    }

    /* ---- iOS 文件夹授权 / iOS folder scope ---- */

    #if os(iOS)
    /// 读取保存的书签并打开安全作用域。/ Read the saved bookmark and open its security scope.
    private static func resolveBookmark() -> URL? {
        guard let data = UserDefaults.standard.data(forKey: bookmarkKey) else { return nil }
        var stale = false
        guard let url = try? URL(
            resolvingBookmarkData: data,
            options: [],
            relativeTo: nil,
            bookmarkDataIsStale: &stale
        ) else { return nil }
        guard url.startAccessingSecurityScopedResource() else { return nil }
        return url
    }

    /// 保存授权并从现在起保持访问。/ Persist the scope and keep it open from now on.
    private func adoptScopedDirectory(_ url: URL) {
        if let old = scopedURL, old != url {
            old.stopAccessingSecurityScopedResource()
            scopedURL = nil
        }
        if url.startAccessingSecurityScopedResource() {
            scopedURL = url
            if let data = try? url.bookmarkData(options: .minimalBookmark,
                                                includingResourceValuesForKeys: nil,
                                                relativeTo: nil) {
                UserDefaults.standard.set(data, forKey: Self.bookmarkKey)
            }
        }
    }

    /// 放弃已保存的授权 / drop the saved scope.
    private func releaseScopedDirectory() {
        scopedURL?.stopAccessingSecurityScopedResource()
        scopedURL = nil
        UserDefaults.standard.removeObject(forKey: Self.bookmarkKey)
    }
    #endif

    /// iCloud 标记：iOS 看路径，macOS 问书架。
    /// iCloud flag: iOS inspects the path, macOS asks the shelf.
    var isUsingICloudDrive: Bool {
        #if os(iOS)
        let path = store.syncDirectory.path
        return path.contains("Mobile Documents") || path.contains("CloudDocs")
        #else
        return store.isUsingICloudDrive
        #endif
    }

    /// 与播放器共享的进度存储 / progress store shared with the player.
    var progressStore: ListenProgressStore { store.progressStore }

    /// 重新扫描书架 / rescan the shelf.
    func refresh() {
        books = store.scanBooks()
    }

    /// 清掉错误提示 / clear the error message.
    func clearError() {
        lastError = nil
    }

    /// 由视图上报一次可读错误。/ let a view report a readable error.
    func reportError(_ message: String) {
        lastError = message
    }

    /// 导入一个或多个 .readerbook；失败项汇总成一条提示。
    /// Import one or more .readerbook files; failures are summarised into one message.
    func importBooks(from urls: [URL]) {
        guard !isImporting, !urls.isEmpty else { return }
        isImporting = true
        lastError = nil
        var failures: [String] = []
        var imported = 0
        for url in urls {
            do {
                try store.importBook(from: url)
                imported += 1
            } catch {
                failures.append("\(url.lastPathComponent)：\(error)")
            }
        }
        refresh()
        isImporting = false
        if !failures.isEmpty {
            lastError = failures.joined(separator: "\n")
        } else if imported == 0 {
            lastError = "没有可导入的 .readerbook / no .readerbook to import"
        }
    }

    /// 从书架删除一本（包与进度）。/ Remove one book (package and progress).
    func remove(book: LibraryBookItem) {
        do {
            try store.removeBook(bookID: book.bookID)
            refresh()
        } catch {
            lastError = "\(error)"
        }
    }

    /// 切换同步目录；nil 恢复默认（优先 iCloud Drive）。
    /// iOS 只把授权存成书签，不写沙盒里会变的绝对路径。
    /// Switch the sync folder; nil restores the default (iCloud Drive first).
    /// iOS keeps only a bookmark, never the absolute sandbox path that changes between launches.
    func setSyncDirectory(_ url: URL?) {
        #if os(iOS)
        if let url {
            adoptScopedDirectory(url)
        } else {
            releaseScopedDirectory()
        }
        store.setSyncDirectory(url, persistPath: false)
        #else
        store.setSyncDirectory(url)
        #endif
        syncDirectory = store.syncDirectory
        refresh()
        NotificationCenter.default.post(
            name: .readPicoSyncDirectoryChanged,
            object: syncDirectory
        )
    }
}
