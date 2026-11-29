/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：书架界面状态。把 ReaderbookLibraryStore 的扫描、导入、删除与同步目录切换
 * 整理成 SwiftUI 可直接展示的 @Published 状态；不画界面、不拼请求。
 *
 * English: Shelf UI state. Turns ReaderbookLibraryStore scanning, importing, removal
 * and sync-folder switching into @Published state SwiftUI can render directly; it
 * paints no UI and builds no requests.
 *
 * 冻结：导入/删除只经 ReadPicoKit；不在这里解析 .readerbook。
 * Frozen: Import and removal go through ReadPicoKit only; no package parsing here.
 */

import Foundation
import ReadPicoKit

@MainActor
final class LibraryModel: ObservableObject {
    /// 书架底层（目录、导入、扫描、进度）。/ the shelf store (directories, import, scan, progress).
    let store: ReaderbookLibraryStore
    /// 当前书架内容 / current shelf contents.
    @Published private(set) var books: [LibraryBookItem] = []
    /// 最近一次导入或删除失败的原因 / why the last import or removal failed.
    @Published private(set) var lastError: String?
    /// 正在复制文件 / a copy is in flight.
    @Published private(set) var isImporting = false

    init(store: ReaderbookLibraryStore = ReaderbookLibraryStore()) {
        self.store = store
        refresh()
    }

    /// 同步目录与 iCloud 标记 / the sync folder and its iCloud flag.
    var syncDirectory: URL { store.syncDirectory }
    var isUsingICloudDrive: Bool { store.isUsingICloudDrive }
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
    /// Switch the sync folder; nil restores the default (iCloud Drive first).
    func setSyncDirectory(_ url: URL?) {
        store.setSyncDirectory(url)
        refresh()
    }
}
