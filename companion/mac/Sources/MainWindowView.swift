/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：主窗口。侧边栏在「书架 / 正在阅读」与「画布 / 看板 / 虚拟小纸屏」之间切换；
 * 书架点书直接进阅读器，工具页复用原有视图，不复制实现。
 *
 * English: The main window. The sidebar switches between Shelf / Reading and Canvas /
 * Dashboard / Virtual screen; picking a book on the shelf opens the reader, while
 * tool pages reuse the existing views instead of duplicating them.
 *
 * 冻结：这里只做导航与装配；页面逻辑留在各自视图与模型。
 * Frozen: Navigation and wiring only; page logic stays in its own views and models.
 */

import ReadPicoKit
import SwiftUI

/// 主窗口侧边栏入口 / main-window sidebar entries.
enum MainSection: String, CaseIterable, Identifiable {
    case shelf
    case reading
    case canvas
    case dashboard
    case virtualScreen

    var id: String { rawValue }

    var title: String {
        switch self {
        case .shelf: return "书架"
        case .reading: return "正在阅读"
        case .canvas: return "画布传图"
        case .dashboard: return "看板"
        case .virtualScreen: return "虚拟小纸屏"
        }
    }

    var symbol: String {
        switch self {
        case .shelf: return "books.vertical"
        case .reading: return "book"
        case .canvas: return "photo.on.rectangle.angled"
        case .dashboard: return "list.bullet.rectangle"
        case .virtualScreen: return "rectangle.on.rectangle"
        }
    }
}

struct MainWindowView: View {
    @ObservedObject var library: LibraryModel
    @ObservedObject var player: AudiobookPlayerModel
    @ObservedObject var canvas: CanvasUploadModel
    @ObservedObject var editor: DashboardEditorModel
    @ObservedObject var virtualDevice: VirtualScreenProcess
    @Environment(\.openWindow) private var openWindow

    @State private var section: MainSection = .shelf

    var body: some View {
        NavigationSplitView {
            sidebar
        } detail: {
            detail
        }
        // 最小宽度按三栏预算：侧边栏 210 + 分隔 + 看板两栏最小 760。再窄分栏视图只能压缩
        // 侧边栏，切到看板时整个界面会横向跳动。
        // Minimum width budget: 210 sidebar + divider + the dashboard's 760 minimum. Any
        // narrower and the split view squeezes the sidebar, shifting the whole UI on page switch.
        .frame(minWidth: 980, minHeight: 640)
        // 定时推送的出口只装一次：Timer 在编辑器模型里，发送走同一个上传模型。
        // The auto-push outlet is installed once: the timer lives in the editor model and sending
        // goes through the same upload model.
        .onAppear {
            editor.autoPushSink = { [weak canvas, weak editor] document in
                guard let canvas, let editor else { return }
                // 指纹没变就不发帧：任务改过就推，只到点而内容一样就空过。
                // No frame when the fingerprint is unchanged: an edit pushes, an elapsed
                // interval alone does not.
                canvas.pushDashboardDocumentIfChanged(
                    document,
                    bitmap: editor.useMono1bpp,
                    orientation: editor.orientation,
                    source: "定时推送"
                )
            }
        }
    }

    /* ---- 侧边栏 / Sidebar ---- */

    private var sidebar: some View {
        List(selection: $section) {
            Section("阅读") {
                row(.shelf)
                row(.reading)
            }
            Section("工具") {
                row(.canvas)
                row(.dashboard)
                row(.virtualScreen)
            }
        }
        .listStyle(.sidebar)
        .navigationSplitViewColumnWidth(min: 190, ideal: 210, max: 260)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            sidebarFooter
        }
    }

    private func row(_ item: MainSection) -> some View {
        Label(item.title, systemImage: item.symbol)
            .tag(item)
    }

    private var sidebarFooter: some View {
        VStack(alignment: .leading, spacing: 4) {
            Divider()
            HStack(spacing: 6) {
                Image(systemName: library.isUsingICloudDrive ? "icloud.fill" : "internaldrive")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(library.isUsingICloudDrive ? "iCloud Drive 同步" : "本机书架")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Text("\(library.books.count) 本 · 进度按书保存")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14)
        .padding(.bottom, 10)
        .padding(.top, 4)
        .background(.bar)
    }

    /* ---- 详情 / Detail ---- */

    @ViewBuilder
    private var detail: some View {
        switch section {
        case .shelf:
            LibraryShelfView(library: library, player: player) { book in
                player.open(url: book.fileURL)
                library.refresh()
                section = .reading
            }
        case .reading:
            ReaderView(player: player, library: library, canvas: canvas)
        case .canvas:
            canvasTool
        case .dashboard:
            DashboardEditorView(editor: editor, upload: canvas)
        case .virtualScreen:
            VirtualScreenView(device: virtualDevice)
        }
    }

    private var canvasTool: some View {
        VStack(spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text("画布传图")
                    .font(.largeTitle.weight(.semibold))
                Spacer()
            }
            .padding(.horizontal, 24)
            .padding(.top, 18)
            ScrollView {
                CanvasPanelView(model: canvas, isFloatingWindow: true)
                    .padding(.vertical, 18)
                    .frame(maxWidth: .infinity)
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
    }
}
