/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：App 入口。标准 Dock 窗口应用：主窗口装配书架与阅读器，菜单栏保留画布与
 * 虚拟小纸屏快捷入口；上传与播放逻辑全在 ReadPicoKit 和各自的模型里。
 *
 * English: App entry. A regular Dock app: the main window wires the shelf and the
 * reader, and the menu bar keeps canvas and virtual-screen shortcuts; upload and
 * playback logic live in ReadPicoKit and their own models.
 *
 * 冻结：不内置凭据、不发 JPEG；发现与状态都走 ReadPicoKit。
 * Frozen: No embedded credentials and no JPEG; discovery and status go through ReadPicoKit.
 */

import AppKit
import SwiftUI

@main
struct ReadPicoApp: App {
    @StateObject private var model = CanvasUploadModel()
    // 看板同步目录跟着书架；书架换目录时编辑器的通知会再同步一次。
    // Dashboard sync follows the shelf; a later folder change arrives through the editor's notification.
    @StateObject private var editor: DashboardEditorModel
    // 书架与播放器共享同一个进度存储，切同步目录时两边同时生效。
    // The shelf and the player share one progress store, so a folder switch reaches both.
    @StateObject private var library: LibraryModel
    @StateObject private var audiobook: AudiobookPlayerModel
    // 虚拟设备进程归 App 所有，窗口关闭重开仍能接管之前的启动/停止。
    // The virtual device process belongs to the app, so reopening the window keeps track of startup/stop.
    @StateObject private var virtualDevice = VirtualScreenProcess()

    init() {
        let library = LibraryModel()
        _library = StateObject(wrappedValue: library)
        _editor = StateObject(wrappedValue: DashboardEditorModel(
            syncDirectory: library.syncDirectory
        ))
        _audiobook = StateObject(wrappedValue: AudiobookPlayerModel(
            progressStore: library.progressStore
        ))
        // 状态栏与主窗口只留一个实例：先启动的实例让位给新实例。
        // Keep one instance for the menu bar and main window: an older instance yields to the new one.
        SingleInstance.ensureExclusive()
    }

    var body: some Scene {
        WindowGroup("小纸 Pico 阅读器", id: "main-reader") {
            MainWindowView(library: library, player: audiobook,
                           canvas: model, editor: editor,
                           virtualDevice: virtualDevice)
        }
        .defaultSize(width: 1180, height: 820)

        MenuBarExtra {
            CanvasPanelView(model: model, isFloatingWindow: false)
        } label: {
            // 图标反映最近一次发送；文件对话框关掉面板后，结果仍留在菜单栏上。
            // The symbol mirrors the last send, so the result survives a dialog closing the panel.
            Image(systemName: model.iconState.symbolName)
                .accessibilityLabel("小纸 Pico 画布")
        }
        .menuBarExtraStyle(.window)

        Window("小纸 Pico 画布", id: "canvas-window") {
            CanvasPanelView(model: model, isFloatingWindow: true)
        }
        .windowResizability(.contentSize)

        Window("看板编辑器", id: "dashboard-editor") {
            DashboardEditorView(editor: editor, upload: model)
        }
        .defaultSize(width: 1080, height: 760)

        // 保留独立的专注播放窗口；播放器状态与主阅读器共享。
        // Keep the stand-alone player window; its state is shared with the main reader.
        Window("有声书播放器", id: "audiobook-player") {
            AudiobookPlayerView(model: audiobook)
        }
        .defaultSize(width: 1080, height: 760)

        Window("虚拟小纸屏", id: "virtual-screen") {
            VirtualScreenView(device: virtualDevice)
        }
        .defaultSize(width: 460, height: 900)
    }
}

/// 单实例保护：不同构建路径（Xcode Run 与 build/ 里的 .app）共用同一个 bundle id。
/// Single-instance guard: builds from Xcode Run and a copied .app share one bundle id.
private enum SingleInstance {
    /// 终止同 bundle id 的旧实例；最多等 2 秒再强制结束。
    /// Terminate older instances with the same bundle id; wait up to 2 seconds, then force.
    @MainActor
    static func ensureExclusive() {
        guard let bundleID = Bundle.main.bundleIdentifier else { return }
        let ownPID = ProcessInfo.processInfo.processIdentifier
        let others = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
            .filter { $0.processIdentifier != ownPID && !$0.isTerminated }
        for other in others {
            other.terminate()
            let deadline = Date().addingTimeInterval(2)
            while !other.isTerminated, Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if !other.isTerminated {
                other.forceTerminate()
            }
        }
    }
}
