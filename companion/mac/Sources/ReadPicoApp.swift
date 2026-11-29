/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：菜单栏 App 入口。这里只装配菜单栏图标和面板，上传逻辑全在 ReadPicoKit。
 *
 * English: Menu bar app entry. It only wires the menu bar symbol and the panel;
 * all upload logic lives in ReadPicoKit.
 *
 * 冻结：不内置凭据、不发 JPEG；发现与状态都走 ReadPicoKit。
 * Frozen: No embedded credentials and no JPEG; discovery and status go through ReadPicoKit.
 */

import AppKit
import SwiftUI

@main
struct ReadPicoApp: App {
    @StateObject private var model = CanvasUploadModel()
    @StateObject private var editor = DashboardEditorModel()
    @StateObject private var audiobook = AudiobookPlayerModel()
    // 虚拟设备进程归 App 所有，窗口关闭重开仍能接管之前的启动/停止。
    // The virtual device process belongs to the app, so reopening the window keeps track of startup/stop.
    @StateObject private var virtualDevice = VirtualScreenProcess()

    init() {
        // 状态栏只留一个图标：先启动的实例让位给新实例。
        // Keep exactly one menu bar icon: an older instance yields to the new one.
        SingleInstance.ensureExclusive()
    }

    var body: some Scene {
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
