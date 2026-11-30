/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：iOS 配套端入口。阅读、任务、传图三个 Tab 共用 companion/Shared 里的模型与
 * 视图；阅读 Tab 以书架为根，选书后在同一个导航栈里进入阅读器，书架底部保留一条
 * 继续阅读迷你条。书架与播放器共享同一个进度存储，任务页与 Mac 编辑器共享
 * DashboardSyncStore 的 iCloud 文件夹同步。
 *
 * English: The iOS companion entry. The Reading, Tasks and Canvas tabs share the models
 * and views in companion/Shared; the Reading tab roots at the shelf and pushes the
 * reader inside the same navigation stack, with a continue-reading mini bar under the
 * shelf. The shelf and player share one progress store, and the tasks tab shares
 * DashboardSyncStore's iCloud folder sync with the Mac editor.
 *
 * 冻结：这里只装配与导航；页面逻辑留在各 Tab 视图和共享模型里。
 * Frozen: Wiring and navigation only; page logic lives in each tab view and the shared models.
 */

import SwiftUI

@main
struct ReadPicoIOSApp: App {
    @StateObject private var library: LibraryModel
    @StateObject private var player: AudiobookPlayerModel
    @StateObject private var editor: DashboardEditorModel
    @StateObject private var canvas = CanvasUploadModel()

    @Environment(\.scenePhase) private var scenePhase

    init() {
        let library = LibraryModel()
        _library = StateObject(wrappedValue: library)
        _player = StateObject(wrappedValue: AudiobookPlayerModel(
            progressStore: library.progressStore
        ))
        _editor = StateObject(wrappedValue: DashboardEditorModel(
            syncDirectory: library.syncDirectory
        ))
    }

    var body: some Scene {
        WindowGroup {
            RootTabView(library: library, player: player, editor: editor, canvas: canvas)
                // 书架换同步目录后，任务页立刻指向同一个文件夹。
                // After the shelf switches folders, the tasks tab points at the same one at once.
                .onChange(of: library.syncDirectory) { url in
                    editor.setSyncDirectory(url)
                }
                .onChange(of: scenePhase) { phase in
                    guard phase == .active else { return }
                    // 回到前台先拉一次云端任务与书架。/ Pull shared tasks and shelf when returning to the foreground.
                    library.refresh()
                    editor.refreshFromSync()
                }
        }
    }
}

/* ---- 根 Tab / Root tabs ---- */

struct RootTabView: View {
    @ObservedObject var library: LibraryModel
    @ObservedObject var player: AudiobookPlayerModel
    @ObservedObject var editor: DashboardEditorModel
    @ObservedObject var canvas: CanvasUploadModel

    private enum Tab: Hashable {
        case reading
        case tasks
        case canvas
    }

    @State private var tab: Tab = .reading

    /// 模拟器验证时可用 READPICO_START_TAB 指定首屏；旧的 shelf 也落到阅读。
    /// The simulator can pick a first tab with READPICO_START_TAB; the old shelf value also lands on Reading.
    init(library: LibraryModel,
         player: AudiobookPlayerModel,
         editor: DashboardEditorModel,
         canvas: CanvasUploadModel) {
        self.library = library
        self.player = player
        self.editor = editor
        self.canvas = canvas
        switch ProcessInfo.processInfo.environment["READPICO_START_TAB"]?.lowercased() {
        case "shelf", "reading": _tab = State(initialValue: .reading)
        case "tasks": _tab = State(initialValue: .tasks)
        case "canvas": _tab = State(initialValue: .canvas)
        default: _tab = State(initialValue: .reading)
        }
    }

    var body: some View {
        TabView(selection: $tab) {
            ReadingTabView(library: library, player: player, canvas: canvas)
                .tabItem { Label("阅读", systemImage: "book") }
                .tag(Tab.reading)

            TasksTabView(editor: editor, canvas: canvas, library: library, player: player)
                .tabItem { Label("任务", systemImage: "list.bullet.rectangle") }
                .tag(Tab.tasks)

            CanvasTabView(model: canvas, player: player)
                .tabItem { Label("传图", systemImage: "photo.on.rectangle.angled") }
                .tag(Tab.canvas)
        }
        .tint(.accentColor)
    }
}

/* ---- 阅读 Tab / Reading tab ---- */

/// 阅读 Tab：书架是根视图，选书后 push 阅读器并隐藏 TabBar；底部迷你条回到当前书。
/// The Reading tab: the shelf is the root, a book pushes the reader with the tab bar hidden, and the mini bar returns to the current book.
private struct ReadingTabView: View {
    @ObservedObject var library: LibraryModel
    @ObservedObject var player: AudiobookPlayerModel
    @ObservedObject var canvas: CanvasUploadModel

    @State private var readerPresented = false
    @State private var showsDeviceSheet = false

    var body: some View {
        NavigationStack {
            LibraryShelfView(library: library, player: player) { book in
                // 点同一本已就绪的书只回到阅读器，不重开包，播放与投屏都不中断。
                // Re-entering the same ready book only returns to the reader; it never reopens the package, so playback and casting continue.
                let isSameBook = player.bookURL?.standardizedFileURL
                    == book.fileURL.standardizedFileURL
                if !(isSameBook && player.loadState == .ready) {
                    player.open(url: book.fileURL)
                }
                library.refresh()
                readerPresented = true
            }
            // 书架自带大标题，系统导航栏只承载右上角连接入口。
            // The shelf draws its own large title, so the system bar only carries the connection entry.
            .navigationTitle("")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    DeviceConnectButton(canvas: canvas, isPresented: $showsDeviceSheet)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if player.bookURL != nil {
                    ReadingContinueBar(player: player) {
                        readerPresented = true
                    }
                }
            }
            .navigationDestination(isPresented: $readerPresented) {
                ReaderView(player: player, library: library, canvas: canvas)
                    .toolbar(.hidden, for: .tabBar)
            }
        }
        .sheet(isPresented: $showsDeviceSheet) {
            DeviceConnectSheet(canvas: canvas, player: player)
        }
    }
}

/* ---- 继续阅读条 / Continue-reading bar ---- */

/// 书架底部的紧凑迷你条：整条回到阅读器，右侧按钮播放或暂停。
/// The compact bar under the shelf: the row returns to the reader, the trailing button plays or pauses.
private struct ReadingContinueBar: View {
    @ObservedObject var player: AudiobookPlayerModel
    let open: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Button(action: open) {
                HStack(spacing: 10) {
                    Image(systemName: player.isPlaying ? "waveform" : "book.fill")
                        .font(.callout)
                        .foregroundStyle(Color.accentColor)
                        .frame(width: 28, height: 28)
                        .background(
                            Color.accentColor.opacity(0.12),
                            in: RoundedRectangle(cornerRadius: 7)
                        )
                    VStack(alignment: .leading, spacing: 2) {
                        Text(player.bookTitle.isEmpty ? "继续阅读" : player.bookTitle)
                            .font(.callout.weight(.medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        ReadingContinueSubtitle(player: player, progress: player.progress)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
                player.togglePlay()
            } label: {
                Image(systemName: player.isPlaying ? "pause.circle.fill" : "play.circle.fill")
                    .font(.title2)
            }
            .buttonStyle(.plain)
            .disabled(player.loadState != .ready)
            .accessibilityLabel(player.isPlaying ? "暂停" : "播放")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 9)
        .background(.bar)
        .overlay(alignment: .top) { Divider() }
    }
}

/// 继续阅读条的副标题；百分比只订阅高频进度，播放时书架底栏本身不重绘。
/// The continue bar's subtitle; the percent observes high-frequency progress only, so the shelf bar itself never redraws while playing.
private struct ReadingContinueSubtitle: View {
    @ObservedObject var player: AudiobookPlayerModel
    @ObservedObject var progress: AudiobookPlaybackProgress

    var body: some View {
        Text(text)
            .font(.caption2)
            .foregroundStyle(.secondary)
            .lineLimit(1)
    }

    /// 章名与本章进度；没有章节时只提示继续阅读。
    /// Chapter name and progress within it; a bare hint when no chapter is loaded yet.
    private var text: String {
        let chapter = player.currentChapterTitle.isEmpty
            ? "继续阅读"
            : "第 \(player.currentChapterIndex + 1) 章 · \(player.currentChapterTitle)"
        guard progress.durationMs > 0 else { return chapter }
        let fraction = min(max(Double(progress.currentTimeMs) / Double(progress.durationMs), 0), 1)
        return "\(chapter) · \(Int((fraction * 100).rounded()))%"
    }
}
