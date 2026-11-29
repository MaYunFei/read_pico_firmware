/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：菜单栏面板。设备地址、选图、拖拽、剪贴板、发送状态都在这一页，
 * 不碰网络，也不做图片转换。
 *
 * English: The menu bar panel. Device address, file picking, drop, clipboard and
 * status all live here; it touches neither the network nor image conversion.
 *
 * 冻结：面板只呈现 CanvasUploadModel 的状态，不另存一份上传逻辑。
 * Frozen: The panel only renders CanvasUploadModel state; it holds no upload logic.
 */

import AppKit
import ReadPicoKit
import SwiftUI
import UniformTypeIdentifiers

struct CanvasPanelView: View {
    @ObservedObject var model: CanvasUploadModel
    let isFloatingWindow: Bool
    @Environment(\.openWindow) private var openWindow
    @State private var isDropTargeted = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("小纸 Pico 画布")
                    .font(.headline)
                Spacer()
                if !isFloatingWindow {
                    Button("独立窗口") {
                        openWindow(id: "canvas-window")
                        NSApp.activate(ignoringOtherApps: true)
                    }
                    .font(.caption)
                    .help("打开不会自动收起的独立窗口，方便从访达拖放图片")
                }
            }
            hostField
            linkStatus
            actions
            persistToggle
            if isFloatingWindow {
                dropZone
            }
            status
            Divider()
            footer
        }
        .padding(14)
        .frame(width: 320)
    }

    /* ---- 设备地址 / Device address ---- */

    private var hostField: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("设备地址")
                .font(.caption)
                .foregroundStyle(.secondary)
            TextField("readpico.local 或 192.168.1.50", text: $model.host)
                .textFieldStyle(.roundedBorder)
                .disabled(model.isBusy)
            if model.devices.isEmpty {
                Text("同一局域网内会自动发现设备，也可以手填屏幕上的 IP。")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(model.devices) { device in
                            Button(device.name) { model.selectDevice(device) }
                                .font(.caption)
                                .buttonStyle(.bordered)
                                .help(device.host)
                        }
                    }
                }
            }
        }
    }

    /* ---- 连接状态 / Link status ---- */

    private var linkStatus: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(linkColor)
                .frame(width: 8, height: 8)
            Text(linkText)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var linkColor: Color {
        if model.host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .gray }
        if let state = model.deviceState { return state.ready ? .green : .orange }
        if model.stateError != nil { return .orange }
        return model.isProbing ? .orange : .gray
    }

    private var linkText: String {
        if model.host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "未选择设备" }
        if let state = model.deviceState {
            let mode = state.isHotspot ? "热点" : "局域网"
            let address = state.ip.isEmpty ? state.url : state.ip
            return state.ready ? "已连接 · \(mode) · \(state.ssid) · \(address)" : "设备在线但画布未就绪"
        }
        if let error = model.stateError { return "未连接：\(error)" }
        return model.isProbing ? "正在连接…" : "等待设备响应"
    }

    /* ---- 操作 / Actions ---- */

    private var actions: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Button("选择图片…") { chooseImage() }
                    .disabled(model.isBusy)
                Button("发送剪贴板") { model.sendClipboard() }
                    .disabled(model.isBusy)
                if model.isBusy {
                    Button("取消") { model.cancel() }
                }
            }
            HStack(spacing: 8) {
                Button("编辑看板…") { openEditor() }
                    .disabled(model.isBusy)
                    .help("打开可视化编辑器，实时预览 684×1216 画布后发送；内容超出会分页")
                Button("发送看板…") { chooseDashboard() }
                    .disabled(model.isBusy)
                    .help("选择一个看板 JSON，渲染成文字卡片与列表后发送")
            }
            Button("打开虚拟小纸屏…") { openVirtualScreen() }
                .help("1:1 预览本地虚拟听书设备，点击画面模拟触摸，底栏按钮模拟 KEY1/KEY2/KEY3")
            Button("有声书播放器…") { openAudiobook() }
                .help("打开 .readerbook 播放章节音频，并把当前句同步到设备听书页")
        }
    }

    /* ---- 持久化 / Persistence ---- */

    private var persistToggle: some View {
        HStack(spacing: 12) {
            Toggle("重启后仍显示", isOn: $model.persist)
                .toggleStyle(.checkbox)
                .font(.caption)
                .disabled(model.isBusy)
                .help("每次发送都会写入设备闪存；只在你希望重启后保留画面时打开。")
            Toggle("极速黑白 (1bpp)", isOn: $model.fastMono)
                .toggleStyle(.checkbox)
                .font(.caption)
                .disabled(model.isBusy)
                .help("纯黑白点阵传输更快；照片和灰阶图建议关闭以保留 16 级灰阶清晰度。")
        }
    }

    /* ---- 拖拽区 / Drop area ---- */

    private var dropZone: some View {
        RoundedRectangle(cornerRadius: 8)
            .strokeBorder(
                isDropTargeted ? Color.accentColor : Color.secondary.opacity(0.45),
                style: StrokeStyle(lineWidth: 1, dash: [4, 3])
            )
            .frame(height: 62)
            .overlay(
                Text(isDropTargeted ? "松手即可发送" : "把图片拖到这里")
                    .font(.callout)
                    .foregroundStyle(isDropTargeted ? Color.accentColor : Color.secondary)
            )
            .contentShape(Rectangle())
            .onDrop(
                of: [UTType.fileURL.identifier, UTType.image.identifier],
                isTargeted: $isDropTargeted
            ) { providers in
                acceptDrop(providers)
            }
    }

    /* ---- 状态 / Status ---- */

    @ViewBuilder
    private var status: some View {
        Group {
            switch model.phase {
            case .idle:
                if let state = model.deviceState, state.isHotspot {
                    Text("设备在热点模式。让这台 Mac 连接「\(state.ssid)」，再发送即可。")
                        .foregroundStyle(.secondary)
                } else {
                    Text("先在设备菜单打开「画布」，选择发现的设备或填入屏幕上的 IP。")
                        .foregroundStyle(.secondary)
                }
            case .busy(let text):
                HStack(spacing: 6) {
                    ProgressView()
                        .controlSize(.small)
                    Text(text)
                }
            case .sent(let summary):
                VStack(alignment: .leading, spacing: 2) {
                    Label("设备已接收", systemImage: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                    Text("\(summary.source)\(summary.pages > 1 ? " · \(summary.pages) 页" : "") · \(summary.body) · 上传 \(summary.milliseconds) ms · \(CanvasUploadModel.sizeText(byteCount: summary.bytes))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
            case .failed(let message):
                VStack(alignment: .leading, spacing: 2) {
                    Label("发送失败", systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(message)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
            }
        }
        .font(.callout)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
    }

    /* ---- 底栏 / Footer ---- */

    private var footer: some View {
        HStack {
            Text("协议 v\(CanvasProtocol.version) · \(CanvasProtocol.width)×\(CanvasProtocol.height) · 上限 \(CanvasProtocol.maxBytes / (1024 * 1024)) MB")
                .font(.caption2)
                .foregroundStyle(.secondary)
            Spacer()
            Button("退出") { NSApp.terminate(nil) }
                .font(.caption)
        }
    }

    /* ---- 选图与拖拽 / Picking and dropping ---- */

    private func chooseImage() {
        // 无 Dock 图标时必须先激活，否则对话框会落在别的 App 后面。
        // Without a Dock icon the app must activate first or the dialog opens behind other apps.
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.message = "选择要发到设备的图片"
        panel.prompt = "发送"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        model.sendFile(at: url)
    }

    private func chooseDashboard() {
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.message = "选择看板 JSON 描述"
        panel.prompt = "发送看板"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        model.sendDashboard(at: url)
    }

    private func openEditor() {
        openWindow(id: "dashboard-editor")
        NSApp.activate(ignoringOtherApps: true)
    }

    private func openVirtualScreen() {
        openWindow(id: "virtual-screen")
        NSApp.activate(ignoringOtherApps: true)
    }

    private func openAudiobook() {
        openWindow(id: "audiobook-player")
        NSApp.activate(ignoringOtherApps: true)
    }

    private func acceptDrop(_ providers: [NSItemProvider]) -> Bool {
        guard let provider = providers.first else { return false }

        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            _ = provider.loadObject(ofClass: URL.self) { url, _ in
                guard let url else { return }
                Task { @MainActor in model.sendFile(at: url) }
            }
            return true
        }

        // 网页或预览拖来的位图：找第一个图片类型再取数据。
        // Bitmaps dragged from a browser or Preview: pick the first image type and load it.
        if let identifier = provider.registeredTypeIdentifiers.first(where: {
            UTType($0)?.conforms(to: .image) == true
        }) {
            provider.loadDataRepresentation(forTypeIdentifier: identifier) { data, _ in
                guard let data else { return }
                Task { @MainActor in model.send(data: data, source: "拖入的图片") }
            }
            return true
        }
        return false
    }
}
