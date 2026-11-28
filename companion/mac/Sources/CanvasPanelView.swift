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
            actions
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
            TextField("192.168.1.50", text: $model.host)
                .textFieldStyle(.roundedBorder)
                .disabled(model.isBusy)
        }
    }

    /* ---- 操作 / Actions ---- */

    private var actions: some View {
        HStack(spacing: 8) {
            Button("选择图片…") { chooseImage() }
                .disabled(model.isBusy)
            Button("发送剪贴板") { model.sendClipboard() }
                .disabled(model.isBusy)
            if model.isBusy {
                Button("取消") { model.cancel() }
            }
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
                Text("先在设备菜单打开「画布」，把屏幕上的 IP 填到上面。")
                    .foregroundStyle(.secondary)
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
                    Text("\(summary.source) · \(summary.body) · 上传 \(summary.milliseconds) ms · \(CanvasUploadModel.sizeText(byteCount: summary.bytes))")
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
