/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：可视化看板编辑器窗口。左侧编辑标题、正文、清单与卡片，右侧实时显示
 * 684×1216 画布，可在「适应窗口」和「1:1」之间切换；顶部负责设备地址与发送。
 *
 * English: The visual dashboard editor window. The left side edits the title,
 * body, checklist and cards; the right side shows a live 684x1216 canvas that can
 * fit the window or render at 1:1. The top bar owns the device address and send.
 *
 * 冻结：界面只呈现 DashboardEditorModel 与 CanvasUploadModel 的状态，
 * 不自己渲染看板，也不拼网络请求。
 * Frozen: The UI only renders DashboardEditorModel and CanvasUploadModel state;
 * it never paints the board itself or builds network requests.
 */

import AppKit
import ReadPicoKit
import SwiftUI
import UniformTypeIdentifiers

struct DashboardEditorView: View {
    @ObservedObject var editor: DashboardEditorModel
    @ObservedObject var upload: CanvasUploadModel

    var body: some View {
        VStack(spacing: 0) {
            topBar
            Divider()
            HSplitView {
                editorPane
                    .frame(minWidth: 390, idealWidth: 450)
                previewPane
                    .frame(minWidth: 360)
            }
            Divider()
            bottomBar
        }
        .frame(minWidth: 940, minHeight: 620)
        .onDisappear { editor.saveNow() }
        .onReceive(NotificationCenter.default.publisher(
            for: NSApplication.willTerminateNotification
        )) { _ in
            editor.saveNow()
        }
    }

    /* ---- 顶栏 / Top bar ---- */

    private var topBar: some View {
        HStack(spacing: 10) {
            Text("设备")
                .font(.caption)
                .foregroundStyle(.secondary)
            TextField("readpico.local 或 192.168.1.50", text: $upload.host)
                .textFieldStyle(.roundedBorder)
                .frame(width: 220)
                .disabled(upload.isBusy)
            Circle()
                .fill(linkColor)
                .frame(width: 8, height: 8)
            Text(linkText)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 8)
            Toggle("极速黑白 (1bpp)", isOn: $editor.useMono1bpp)
                .toggleStyle(.checkbox)
                .font(.caption)
                .disabled(upload.isBusy)
                .help("勾选后发送 1bpp 直传，预览同步变成黑白；看板文字建议保持灰阶。")
            Button("导入 JSON…") { importJSON() }
            Button("导出 JSON…") { exportJSON() }
                .help("导出后可给 readpico-canvas schedule 使用")
            Button("发送到设备") { send() }
                .keyboardShortcut(.return, modifiers: [.command])
                .disabled(upload.isBusy)
        }
        .padding(12)
    }

    private var linkColor: Color {
        if upload.host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .gray }
        if let state = upload.deviceState { return state.ready ? .green : .orange }
        if upload.stateError != nil { return .orange }
        return upload.isProbing ? .orange : .gray
    }

    private var linkText: String {
        if upload.host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "未选择设备"
        }
        if let state = upload.deviceState {
            let mode = state.isHotspot ? "热点" : "局域网"
            return state.ready
                ? "已连接 · \(mode) · \(state.ssid.isEmpty ? state.ip : state.ssid)"
                : "设备在线但画布未就绪"
        }
        if let error = upload.stateError { return "未连接：\(error)" }
        return upload.isProbing ? "正在连接…" : "等待设备响应"
    }

    /* ---- 编辑区 / Editor pane ---- */

    private var editorPane: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                pageFields
                ForEach($editor.document.blocks) { $block in
                    BlockEditorCard(
                        block: $block,
                        onDelete: { editor.deleteBlock(id: block.id) },
                        onMoveUp: moveAction(block.id, -1),
                        onMoveDown: moveAction(block.id, 1),
                        onAddItem: { editor.addItem(to: block.id) },
                        onDeleteItem: { editor.deleteItem(blockID: block.id, itemID: $0) }
                    )
                }
                addBlockMenu
            }
            .padding(16)
        }
        .background(Color(nsColor: .windowBackgroundColor))
    }

    private var pageFields: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionTitle("页首")
            TextField("标题", text: $editor.document.title)
                .font(.title3)
            TextField("副标题（可选）", text: optionalString($editor.document.subtitle))
            HStack(spacing: 8) {
                TextField("页脚（可选）", text: optionalString($editor.document.footer))
                TextField("更新时间（留空自动填）", text: optionalString($editor.document.updated))
            }
        }
        .textFieldStyle(.roundedBorder)
    }

    private var addBlockMenu: some View {
        Menu {
            Button("正文") { editor.addBlock(.text) }
            Button("清单") { editor.addBlock(.list) }
            Button("卡片") { editor.addBlock(.cards) }
        } label: {
            Label("添加区块", systemImage: "plus")
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
    }

    private func moveAction(_ id: UUID, _ offset: Int) -> (() -> Void)? {
        guard let index = editor.document.blocks.firstIndex(where: { $0.id == id }),
              editor.document.blocks.indices.contains(index + offset) else {
            return nil
        }
        return { editor.moveBlock(id: id, by: offset) }
    }

    /* ---- 预览 / Preview ---- */

    private var previewPane: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text("实时预览")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text("\(CanvasProtocol.width) × \(CanvasProtocol.height)")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
                if editor.isRenderingPreview {
                    ProgressView()
                        .controlSize(.mini)
                }
                Spacer()
                Picker("", selection: $editor.previewScale) {
                    ForEach(DashboardPreviewScale.allCases) { scale in
                        Text(scale.label).tag(scale)
                    }
                }
                .pickerStyle(.segmented)
                .frame(width: 170)
            }
            .padding(10)
            Divider()
            previewBody
        }
        .background(Color(nsColor: .underPageBackgroundColor))
    }

    @ViewBuilder
    private var previewBody: some View {
        if let image = editor.previewImage {
            GeometryReader { geometry in
                switch editor.previewScale {
                case .fit:
                    fitPreview(image, in: geometry.size)
                case .actual:
                    actualPreview(image)
                }
            }
        } else if let error = editor.previewError {
            VStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.title2)
                Text(error)
                    .font(.caption)
                    .multilineTextAlignment(.center)
                    .textSelection(.enabled)
            }
            .padding()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ProgressView("正在渲染…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func fitPreview(_ image: NSImage, in size: CGSize) -> some View {
        let width = CGFloat(CanvasProtocol.width)
        let height = CGFloat(CanvasProtocol.height)
        let scale = max(0, min((size.width - 24) / width, (size.height - 24) / height))
        return Image(nsImage: image)
            .resizable()
            .interpolation(.high)
            .frame(width: width * scale, height: height * scale)
            .background(Color.white)
            .overlay(Rectangle().stroke(Color.secondary.opacity(0.35)))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func actualPreview(_ image: NSImage) -> some View {
        ScrollView([.horizontal, .vertical]) {
            Image(nsImage: image)
                .interpolation(.none)
                .background(Color.white)
                .overlay(Rectangle().stroke(Color.secondary.opacity(0.35)))
                .padding(12)
        }
    }

    /* ---- 底栏 / Bottom bar ---- */

    private var bottomBar: some View {
        HStack(spacing: 10) {
            if let notice = editor.notice {
                Text(notice)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            } else {
                Text("自动保存在 \(editor.storePath)")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer(minLength: 8)
            uploadStatus
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    @ViewBuilder
    private var uploadStatus: some View {
        switch upload.phase {
        case .idle:
            EmptyView()
        case .busy(let text):
            HStack(spacing: 6) {
                ProgressView()
                    .controlSize(.mini)
                Text(text)
                    .font(.caption)
            }
        case .sent(let summary):
            Label("已发送 · \(summary.body)", systemImage: "checkmark.circle.fill")
                .font(.caption)
                .foregroundStyle(.green)
                .lineLimit(1)
        case .failed(let message):
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(.orange)
                .lineLimit(2)
        }
    }

    /* ---- 动作 / Actions ---- */

    private func send() {
        upload.sendDashboardDocument(
            editor.outputDocument(),
            bitmap: editor.useMono1bpp,
            source: "看板"
        )
    }

    private func importJSON() {
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.message = "选择要导入的看板 JSON"
        panel.prompt = "导入"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        editor.importDocument(from: url)
    }

    private func exportJSON() {
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.json]
        panel.nameFieldStringValue = "dashboard.json"
        panel.message = "导出后可给 readpico-canvas schedule 使用"
        panel.prompt = "导出"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        editor.exportDocument(to: url)
    }

    /* ---- 小工具 / Helpers ---- */

    private func sectionTitle(_ text: String) -> some View {
        Text(text)
            .font(.headline)
    }

    private func optionalString(_ binding: Binding<String?>) -> Binding<String> {
        Binding(
            get: { binding.wrappedValue ?? "" },
            set: { binding.wrappedValue = $0.isEmpty ? nil : $0 }
        )
    }
}

/* ---- 区块卡片 / Block card ---- */

private struct BlockEditorCard: View {
    @Binding var block: DashboardDocument.Block
    let onDelete: () -> Void
    let onMoveUp: (() -> Void)?
    let onMoveDown: (() -> Void)?
    let onAddItem: () -> Void
    let onDeleteItem: (UUID) -> Void

    private var kind: DashboardDocument.Kind {
        DashboardDocument.Kind(rawValue: block.type.lowercased()) ?? .text
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            switch kind {
            case .text:
                TextEditor(text: optionalString($block.body))
                    .font(.body)
                    .frame(minHeight: 86)
                    .padding(6)
                    .background(
                        RoundedRectangle(cornerRadius: 6)
                            .fill(Color(nsColor: .textBackgroundColor))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 6)
                            .stroke(Color.secondary.opacity(0.3))
                    )
            case .list:
                listEditor
            case .cards:
                cardsEditor
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(Color(nsColor: .controlBackgroundColor))
        )
    }

    private var header: some View {
        HStack(spacing: 8) {
            Text(title)
                .font(.subheadline.weight(.semibold))
                .frame(minWidth: 34, alignment: .leading)
            TextField("小标题", text: optionalString($block.heading))
                .textFieldStyle(.roundedBorder)
            Spacer(minLength: 4)
            Button { onMoveUp?() } label: {
                Image(systemName: "chevron.up")
            }
            .buttonStyle(.borderless)
            .disabled(onMoveUp == nil)
            .help("上移区块")
            Button { onMoveDown?() } label: {
                Image(systemName: "chevron.down")
            }
            .buttonStyle(.borderless)
            .disabled(onMoveDown == nil)
            .help("下移区块")
            Button(role: .destructive, action: onDelete) {
                Image(systemName: "trash")
            }
            .buttonStyle(.borderless)
            .help("删除区块")
        }
    }

    private var title: String {
        switch kind {
        case .text: return "正文"
        case .list: return "清单"
        case .cards: return "卡片"
        }
    }

    private var listEditor: some View {
        VStack(spacing: 6) {
            ForEach($block.items) { $item in
                HStack(alignment: .top, spacing: 8) {
                    Toggle("", isOn: $item.done)
                        .labelsHidden()
                        .toggleStyle(.checkbox)
                        .padding(.top, 5)
                    VStack(spacing: 4) {
                        TextField("任务", text: $item.text)
                            .textFieldStyle(.roundedBorder)
                        TextField("说明（可选，显示在右侧）", text: optionalString($item.detail))
                            .textFieldStyle(.roundedBorder)
                            .font(.caption)
                    }
                    Button { onDeleteItem(item.id) } label: {
                        Image(systemName: "minus.circle")
                    }
                    .buttonStyle(.borderless)
                    .padding(.top, 4)
                    .help("删除这一项")
                }
            }
            Button("添加任务") { onAddItem() }
                .font(.caption)
        }
    }

    private var cardsEditor: some View {
        VStack(spacing: 6) {
            ForEach($block.items) { $item in
                VStack(spacing: 4) {
                    HStack(spacing: 8) {
                        TextField("卡片标题", text: $item.text)
                            .textFieldStyle(.roundedBorder)
                        TextField("状态（可选）", text: optionalString($item.status))
                            .textFieldStyle(.roundedBorder)
                            .frame(width: 130)
                        Button { onDeleteItem(item.id) } label: {
                            Image(systemName: "minus.circle")
                        }
                        .buttonStyle(.borderless)
                        .help("删除这张卡片")
                    }
                    TextField("说明（可选）", text: optionalString($item.detail))
                        .textFieldStyle(.roundedBorder)
                        .font(.caption)
                }
            }
            Button("添加卡片") { onAddItem() }
                .font(.caption)
        }
    }

    private func optionalString(_ binding: Binding<String?>) -> Binding<String> {
        Binding(
            get: { binding.wrappedValue ?? "" },
            set: { binding.wrappedValue = $0.isEmpty ? nil : $0 }
        )
    }
}
