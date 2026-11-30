/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：iOS 配套端入口。书架、阅读、任务、传图四个 Tab 共用 companion/Shared
 * 里的模型与视图；书架与播放器共享同一个进度存储，任务页与 Mac 编辑器共享
 * DashboardSyncStore 的 iCloud 文件夹同步。
 *
 * English: The iOS companion entry. The Shelf, Reading, Tasks and Canvas tabs share
 * the models and views in companion/Shared; the shelf and player share one progress
 * store, and the tasks tab shares DashboardSyncStore's iCloud folder sync with the
 * Mac editor.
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
        case shelf
        case reading
        case tasks
        case canvas
    }

    @State private var tab: Tab = .shelf

    /// 模拟器验证时可用 READPICO_START_TAB 指定首屏；正常启动停在书架。
    /// The simulator can pick a first tab with READPICO_START_TAB; a normal launch starts on the shelf.
    init(library: LibraryModel,
         player: AudiobookPlayerModel,
         editor: DashboardEditorModel,
         canvas: CanvasUploadModel) {
        self.library = library
        self.player = player
        self.editor = editor
        self.canvas = canvas
        switch ProcessInfo.processInfo.environment["READPICO_START_TAB"]?.lowercased() {
        case "reading": _tab = State(initialValue: .reading)
        case "tasks": _tab = State(initialValue: .tasks)
        case "canvas": _tab = State(initialValue: .canvas)
        default: _tab = State(initialValue: .shelf)
        }
    }

    var body: some View {
        TabView(selection: $tab) {
            LibraryShelfView(library: library, player: player) { book in
                player.open(url: book.fileURL)
                library.refresh()
                tab = .reading
            }
            .tabItem { Label("书架", systemImage: "books.vertical") }
            .tag(Tab.shelf)

            ReaderView(player: player, library: library, canvas: canvas)
                .tabItem { Label("阅读", systemImage: "book") }
                .tag(Tab.reading)

            TasksTabView(editor: editor, canvas: canvas, library: library)
                .tabItem { Label("任务", systemImage: "list.bullet.rectangle") }
                .tag(Tab.tasks)

            CanvasTabView(model: canvas)
                .tabItem { Label("传图", systemImage: "photo.on.rectangle.angled") }
                .tag(Tab.canvas)
        }
        .tint(.accentColor)
    }
}
