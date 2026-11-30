/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：书架页。网格展示 LibraryModel 里的书（封面、书名、作者、进度），支持拖拽
 * 导入、文件选择导入、在访达中显示（仅 Mac）、长按/右键删除，以及同步文件夹的
 * 关联与切换；iOS 用系统文件选择器关联 iCloud 文件夹。所有文件操作都经
 * LibraryModel 与 ReadPicoKit。
 *
 * English: Shelf page. A grid of LibraryModel books (cover, title, author, progress)
 * with drag-and-drop import, a file picker, Reveal in Finder (Mac only), long-press
 * or context-menu removal, and linking or switching the sync folder; iOS uses the
 * system document picker to link an iCloud folder. All file work goes through
 * LibraryModel and ReadPicoKit.
 *
 * 冻结：视图不复制、不解析 .readerbook；导入与删除只调用模型。
 * Frozen: The view never copies or parses .readerbook files; import and removal only call the model.
 */

import ReadPicoKit
import SwiftUI
import UniformTypeIdentifiers

#if os(macOS)
import AppKit
#endif

struct LibraryShelfView: View {
    @ObservedObject var library: LibraryModel
    @ObservedObject var player: AudiobookPlayerModel
    /// 打开一本书并切到阅读器 / open a book and switch to the reader.
    let openBook: (LibraryBookItem) -> Void

    @State private var isDropTargeted = false
    @State private var pendingDeletion: LibraryBookItem?
    /// iOS 的书籍与文件夹选择器；macOS 上由 NSOpenPanel 承担。
    /// iOS book and folder pickers; NSOpenPanel handles macOS.
    @State private var isImportingBooks = false
    @State private var isLinkingFolder = false

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            content
        }
        .background(Color.platformWindowBackground)
        .overlay(dropOverlay)
        .onDrop(of: [UTType.fileURL.identifier], isTargeted: $isDropTargeted) { providers in
            acceptDrop(providers)
        }
        .modifier(ShelfFileImporters(
            isImportingBooks: $isImportingBooks,
            isLinkingFolder: $isLinkingFolder,
            library: library
        ))
        .confirmationDialog(
            "从书架删除《\(pendingDeletion?.title ?? "")》？",
            isPresented: Binding(
                get: { pendingDeletion != nil },
                set: { if !$0 { pendingDeletion = nil } }
            ),
            presenting: pendingDeletion
        ) { book in
            Button("删除", role: .destructive) {
                library.remove(book: book)
                pendingDeletion = nil
            }
            Button("取消", role: .cancel) { pendingDeletion = nil }
        } message: { _ in
            Text("只会删除书架里的 .readerbook 与它的阅读进度，书本身不会被改写。")
        }
    }

    /* ---- 顶栏 / Header ---- */

    private var header: some View {
        VStack(spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text("书架")
                    .font(.largeTitle.weight(.semibold))
                Text("\(library.books.count) 本")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                if library.isImporting {
                    ProgressView()
                        .controlSize(.small)
                }
                Spacer()
                Button {
                    chooseBooks()
                } label: {
                    #if os(macOS)
                    Label("导入书籍…", systemImage: "plus")
                    #else
                    Label("导入", systemImage: "plus")
                    #endif
                }
                .disabled(library.isImporting)
                syncMenu
            }
            HStack(spacing: 6) {
                Image(systemName: library.isUsingICloudDrive ? "icloud.fill" : "internaldrive")
                    .foregroundStyle(.secondary)
                Text(library.syncDirectory.path)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
                Spacer()
                #if os(macOS)
                Button("在访达中打开") {
                    NSWorkspace.shared.activateFileViewerSelecting([library.syncDirectory])
                }
                .font(.caption)
                #endif
            }
            #if os(iOS)
            if !library.isUsingICloudDrive {
                HStack(spacing: 8) {
                    Image(systemName: "icloud")
                        .foregroundStyle(.secondary)
                    Text("关联 iCloud 文件夹，书籍、进度与任务就能和 Mac 共用。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("关联") { isLinkingFolder = true }
                        .font(.caption)
                }
                .padding(8)
                .background(Color.accentColor.opacity(0.08),
                            in: RoundedRectangle(cornerRadius: 8))
            }
            #endif
            if let error = library.lastError {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(error)
                        .font(.caption)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button("关闭") { library.clearError() }
                        .font(.caption)
                }
                .padding(8)
                .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
            }
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 16)
    }

    private var syncMenu: some View {
        Menu {
            Section("同步文件夹") {
                #if os(macOS)
                Button("在访达中打开") {
                    NSWorkspace.shared.activateFileViewerSelecting([library.syncDirectory])
                }
                Button("选择自定义文件夹…") { chooseSyncDirectory() }
                Divider()
                Button("恢复默认（优先 iCloud Drive）") { library.setSyncDirectory(nil) }
                #else
                Button("关联 iCloud 同步文件夹…") { isLinkingFolder = true }
                Divider()
                Button("使用本机文件夹") { library.setSyncDirectory(nil) }
                #endif
            }
        } label: {
            #if os(macOS)
            Label("同步文件夹…", systemImage: "folder.badge.gearshape")
            #else
            Label("同步", systemImage: "folder.badge.gearshape")
            #endif
        }
        .fixedSize()
        .platformHelp("书与进度保存在这个目录；默认在 iCloud Drive 的 ReadPico/ 下。")
    }

    /* ---- 内容 / Content ---- */

    @ViewBuilder
    private var content: some View {
        if library.books.isEmpty {
            emptyState
        } else {
            ScrollView {
                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 156, maximum: 196), spacing: 22)],
                    spacing: 26
                ) {
                    ForEach(library.books) { book in
                        BookCard(
                            book: book,
                            isCurrent: isCurrent(book),
                            open: { openBook(book) },
                            reveal: revealAction(for: book),
                            remove: { pendingDeletion = book }
                        )
                    }
                }
                .padding(24)
            }
        }
    }

    private var emptyState: some View {
        VStack(spacing: 14) {
            Image(systemName: "books.vertical")
                .font(.system(size: 56, weight: .light))
                .foregroundStyle(.secondary)
            Text("书架还是空的")
                .font(.title3.weight(.medium))
            Text(emptyHint)
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button("导入书籍…") { chooseBooks() }
                .controlSize(.large)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// 空书架提示按平台给出不同入口。/ the empty-shelf hint differs by platform.
    private var emptyHint: String {
        #if os(macOS)
        return "把 .readerbook 拖到这里，或点右上角「导入书籍…」。\n书与进度会存进同步文件夹。"
        #else
        return "点「导入书籍…」从「文件」选择 .readerbook。\n书与进度会存进同步文件夹，也可以在「同步文件夹…」里关联 iCloud 文件夹。"
        #endif
    }

    /// 「在访达中显示」只在 Mac 上存在。/ Reveal in Finder only exists on the Mac.
    private func revealAction(for book: LibraryBookItem) -> (() -> Void)? {
        #if os(macOS)
        return { NSWorkspace.shared.activateFileViewerSelecting([book.fileURL]) }
        #else
        return nil
        #endif
    }

    private func isCurrent(_ book: LibraryBookItem) -> Bool {
        guard let open = player.bookURL else { return false }
        return open.standardizedFileURL == book.fileURL.standardizedFileURL
    }

    /* ---- 拖拽 / Drop ---- */

    @ViewBuilder
    private var dropOverlay: some View {
        if isDropTargeted {
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(Color.accentColor, style: StrokeStyle(lineWidth: 2, dash: [7, 5]))
                .padding(10)
                .allowsHitTesting(false)
                .overlay(
                    Text("松手导入 .readerbook")
                        .font(.title3.weight(.medium))
                        .foregroundStyle(Color.accentColor)
                        .allowsHitTesting(false)
                )
        }
    }

    private func acceptDrop(_ providers: [NSItemProvider]) -> Bool {
        Task { @MainActor in
            var urls: [URL] = []
            for provider in providers {
                if let url = await loadURL(from: provider),
                   url.pathExtension.lowercased() == "readerbook" {
                    urls.append(url)
                }
            }
            library.importBooks(from: urls)
        }
        return true
    }

    private func loadURL(from provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            _ = provider.loadObject(ofClass: URL.self) { url, _ in
                continuation.resume(returning: url)
            }
        }
    }

    /* ---- 面板 / Panels ---- */

    private func chooseBooks() {
        #if os(macOS)
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [UTType(filenameExtension: "readerbook") ?? .data]
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.message = "选择要放进书架的 .readerbook"
        panel.prompt = "导入"
        guard panel.runModal() == .OK else { return }
        library.importBooks(from: panel.urls)
        #else
        isImportingBooks = true
        #endif
    }

    private func chooseSyncDirectory() {
        #if os(macOS)
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.message = "选择书与进度的同步文件夹"
        panel.prompt = "使用此文件夹"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        library.setSyncDirectory(url)
        #else
        isLinkingFolder = true
        #endif
    }
}

/* ---- iOS 文件选择 / iOS file pickers ---- */

/// iOS 用系统文件选择器导入书籍与关联 iCloud 文件夹；macOS 上是空修饰器。
/// iOS imports books and links an iCloud folder through the document picker; a no-op on macOS.
private struct ShelfFileImporters: ViewModifier {
    @Binding var isImportingBooks: Bool
    @Binding var isLinkingFolder: Bool
    let library: LibraryModel

    func body(content: Content) -> some View {
        #if os(iOS)
        content
            .fileImporter(
                isPresented: $isImportingBooks,
                allowedContentTypes: [Self.readerbookType],
                allowsMultipleSelection: true
            ) { result in
                switch result {
                case .success(let urls):
                    library.importBooks(from: urls)
                case .failure(let error):
                    library.reportError("选择文件失败 / file picker failed: \(error.localizedDescription)")
                }
            }
            .fileImporter(
                isPresented: $isLinkingFolder,
                allowedContentTypes: [.folder],
                allowsMultipleSelection: false
            ) { result in
                switch result {
                case .success(let urls):
                    guard let url = urls.first else { return }
                    library.setSyncDirectory(url)
                case .failure(let error):
                    library.reportError("选择文件夹失败 / folder picker failed: \(error.localizedDescription)")
                }
            }
        #else
        content
        #endif
    }

    /// 自定的 .readerbook 类型优先，系统未注册时退回按扩展名识别。
    /// Prefer the declared .readerbook type, falling back to the extension when unregistered.
    private static var readerbookType: UTType {
        UTType(filenameExtension: "readerbook") ?? UTType(importedAs: "com.mayunfei.readerbook")
    }
}

/* ---- 书卡 / Book card ---- */

private struct BookCard: View {
    let book: LibraryBookItem
    let isCurrent: Bool
    let open: () -> Void
    /// 仅 macOS 传入；iOS 为 nil。/ passed on macOS only; nil on iOS.
    let reveal: (() -> Void)?
    let remove: () -> Void

    @State private var hovering = false

    var body: some View {
        Button(action: open) {
            VStack(alignment: .leading, spacing: 8) {
                cover
                Text(book.title.isEmpty ? book.bookID : book.title)
                    .font(.callout.weight(.semibold))
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(book.author.isEmpty ? "未知作者" : book.author)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                progress
            }
            .padding(10)
            .background(
                RoundedRectangle(cornerRadius: 12)
                    .fill(Color.platformControlBackground)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12)
                    .stroke(isCurrent ? Color.accentColor : Color.secondary.opacity(0.15),
                            lineWidth: isCurrent ? 2 : 1)
            )
            .shadow(color: .black.opacity(hovering ? 0.16 : 0.06),
                    radius: hovering ? 12 : 4, y: hovering ? 6 : 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .platformHover { hovering = $0 }
        .contextMenu {
            Button("打开") { open() }
            if let reveal {
                Button("在访达中显示") { reveal() }
            }
            Divider()
            Button("从书架删除…", role: .destructive) { remove() }
        }
        .platformHelp(book.fileURL.lastPathComponent)
    }

    @ViewBuilder
    private var cover: some View {
        ZStack {
            if let data = book.coverData, let image = PlatformImage(data: data) {
                Image(platformImage: image)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fill)
            } else {
                RoundedRectangle(cornerRadius: 8)
                    .fill(LinearGradient(colors: [tint.opacity(0.85), tint.opacity(0.45)],
                                         startPoint: .topLeading, endPoint: .bottomTrailing))
                VStack(spacing: 6) {
                    Image(systemName: "book.closed.fill")
                        .font(.system(size: 28))
                    Text(String(book.title.prefix(6)))
                        .font(.caption.weight(.medium))
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                }
                .foregroundStyle(.white.opacity(0.92))
                .padding(10)
            }
        }
        .frame(maxWidth: .infinity)
        .aspectRatio(3.0 / 4.0, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(alignment: .topTrailing) {
            if isCurrent {
                Label("在读", systemImage: "book.fill")
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(.thinMaterial, in: Capsule())
                    .padding(6)
            }
        }
    }

    @ViewBuilder
    private var progress: some View {
        if let progress = book.progress {
            VStack(alignment: .leading, spacing: 3) {
                ProgressView(value: progress.fraction)
                    .controlSize(.small)
                HStack(spacing: 4) {
                    Text("第 \(progress.chapterIndex) 章")
                    Spacer()
                    Text("\(Int((progress.fraction * 100).rounded()))%")
                        .monospacedDigit()
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
        } else {
            Text("未开始")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }

    private var tint: Color {
        let palette: [Color] = [.blue, .teal, .indigo, .orange, .pink, .green, .purple]
        let hash = book.bookID.unicodeScalars.reduce(0) {
            ($0 &* 31 &+ Int($1.value)) & 0x7fff_ffff
        }
        return palette[hash % palette.count]
    }
}
