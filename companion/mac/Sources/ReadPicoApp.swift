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

import SwiftUI

@main
struct ReadPicoApp: App {
    @StateObject private var model = CanvasUploadModel()
    @StateObject private var editor = DashboardEditorModel()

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
    }
}
