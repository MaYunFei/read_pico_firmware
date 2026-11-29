/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：可视化看板编辑器窗口。左侧是待办任务管理器：回车新建、点击勾选、拖拽或
 * 置顶排序、行内备注，已完成自动沉底并可折叠；标题、页脚等低频字段收进折叠区。
 * 右侧实时显示一页 684×1216 画布，可在「适应窗口」和按显示器毫米尺寸换算的
 * 「物理 1:1」之间切换；内容超出一页时可切换预览页并整组发送。
 *
 * English: The visual dashboard editor window. The left side is a todo manager:
 * press Return to add, click to check off, drag or pin to reorder, edit an inline
 * note, and finished tasks sink into a collapsible group. Low-frequency fields
 * such as the title and footer live under a disclosure. The right side shows one
 * live 684x1216 page and switches between fit-to-window and a physical 1:1 size
 * derived from the display's millimetre dimensions; overflowing content can page
 * through the preview and is sent as one set.
 *
 * 冻结：界面只呈现 DashboardEditorModel 与 CanvasUploadModel 的状态，
 * 不自己渲染看板，也不拼网络请求。
 * Frozen: The UI only renders DashboardEditorModel and CanvasUploadModel state;
 * it never paints the board itself or builds network requests.
 */

import AppKit
import CoreGraphics
import ReadPicoKit
import SwiftUI
import UniformTypeIdentifiers

struct DashboardEditorView: View {
    @ObservedObject var editor: DashboardEditorModel
    @ObservedObject var upload: CanvasUploadModel

    @State private var newTask = ""
    @State private var showSettings = false
    @State private var showCompleted = false
    @State private var showOtherBlocks = false
    @FocusState private var newTaskFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            topBar
            Divider()
            HSplitView {
                editorPane
                    .frame(minWidth: 390, idealWidth: 460)
                previewPane
                    .frame(minWidth: 360)
            }
            Divider()
            bottomBar
        }
        .frame(minWidth: 980, minHeight: 640)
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
            Button(sendTitle) { send() }
                .keyboardShortcut(.return, modifiers: [.command])
                .disabled(upload.isBusy)
                .help(editor.pageCount > 1
                      ? "看板共 \(editor.pageCount) 页，发送时会按顺序整组推送"
                      : "发送到设备")
        }
        .padding(12)
    }

    private var sendTitle: String {
        editor.pageCount > 1 ? "发送 \(editor.pageCount) 页" : "发送到设备"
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
        VStack(spacing: 0) {
            settingsSection
            Divider()
            taskList
        }
        .background(Color(nsColor: .windowBackgroundColor))
    }

    private var settingsSection: some View {
        DisclosureGroup(isExpanded: $showSettings) {
            VStack(alignment: .leading, spacing: 8) {
                TextField("标题", text: $editor.document.title)
                    .font(.title3)
                TextField("副标题（可选）", text: optionalString($editor.document.subtitle))
                HStack(spacing: 8) {
                    TextField("页脚（可选）", text: optionalString($editor.document.footer))
                    TextField("更新时间（留空自动填）", text: optionalString($editor.document.updated))
                }
            }
            .textFieldStyle(.roundedBorder)
            .padding(.top, 8)
        } label: {
            Label("看板设置", systemImage: "slider.horizontal.3")
                .font(.subheadline.weight(.semibold))
        }
        .padding(12)
    }

    private var taskList: some View {
        List {
            Section {
                addTaskRow
                ForEach(editor.activeTasks) { item in
                    taskRow(item)
                }
                .onMove { source, destination in
                    editor.moveActiveTasks(fromOffsets: source, toOffset: destination)
                }
            } header: {
                HStack {
                    Text("待办")
                    Spacer()
                    Text("\(editor.activeTasks.count)")
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
            }

            if !editor.completedTasks.isEmpty {
                Section {
                    if showCompleted {
                        ForEach(editor.completedTasks) { item in
                            taskRow(item)
                        }
                        .onMove { source, destination in
                            editor.moveCompletedTasks(fromOffsets: source, toOffset: destination)
                        }
                    }
                } header: {
                    Button {
                        withAnimation(.easeInOut(duration: 0.15)) { showCompleted.toggle() }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: showCompleted ? "chevron.down" : "chevron.right")
                                .font(.caption2)
                            Text("已完成 \(editor.completedTasks.count)")
                            Spacer()
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }

            Section {
                DisclosureGroup(isExpanded: $showOtherBlocks) {
                    OtherBlocksEditor(editor: editor, primaryID: editor.taskBlockID)
                        .padding(.vertical, 6)
                } label: {
                    Label("其他区块", systemImage: "square.stack.3d.up")
                        .font(.subheadline)
                }
            }
        }
        .listStyle(.inset)
    }

    private var addTaskRow: some View {
        HStack(spacing: 8) {
            Image(systemName: "plus.circle")
                .foregroundStyle(.secondary)
            TextField("新建任务，回车添加", text: $newTask)
                .textFieldStyle(.plain)
                .focused($newTaskFocused)
                .onSubmit(commitNewTask)
            if !newTask.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button("添加", action: commitNewTask)
                    .font(.caption)
            }
        }
        .padding(.vertical, 4)
    }

    private func commitNewTask() {
        guard editor.addTask(newTask) else { return }
        newTask = ""
        newTaskFocused = true
    }

    private func taskRow(_ item: DashboardDocument.Item) -> some View {
        TaskRow(
            item: item,
            text: Binding(
                get: { editor.task(id: item.id)?.text ?? item.text },
                set: { editor.setTaskText(id: item.id, $0) }
            ),
            note: Binding(
                get: { editor.task(id: item.id)?.detail ?? "" },
                set: { editor.setTaskNote(id: item.id, $0) }
            ),
            onToggle: { editor.setTaskDone(id: item.id, !item.done) },
            onPin: { editor.pinTask(id: item.id) },
            onDelete: { editor.deleteTask(id: item.id) }
        )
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
                .frame(width: 190)
            }
            .padding(10)

            HStack(spacing: 8) {
                pageNavigation
                Spacer(minLength: 8)
                Picker("字号", selection: $editor.document.fontSize) {
                    Text("小").tag(DashboardFontSize.small)
                    Text("标准").tag(DashboardFontSize.standard)
                    Text("大").tag(DashboardFontSize.large)
                    Text("特大").tag(DashboardFontSize.xlarge)
                }
                .pickerStyle(.segmented)
                .frame(width: 220)
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 10)

            Divider()
            previewBody
        }
        .background(Color(nsColor: .underPageBackgroundColor))
    }

    @ViewBuilder
    private var pageNavigation: some View {
        if editor.pageCount > 1 {
            HStack(spacing: 6) {
                Button {
                    editor.selectPreviewPage(editor.previewPage - 1)
                } label: {
                    Image(systemName: "chevron.left")
                }
                .buttonStyle(.borderless)
                .disabled(editor.previewPage <= 0)

                Text("\(editor.previewPage + 1) / \(editor.pageCount)")
                    .font(.caption)
                    .monospacedDigit()

                Button {
                    editor.selectPreviewPage(editor.previewPage + 1)
                } label: {
                    Image(systemName: "chevron.right")
                }
                .buttonStyle(.borderless)
                .disabled(editor.previewPage >= editor.pageCount - 1)

                Text("设备上可左右滑动翻页")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        } else {
            Text("单页")
                .font(.caption2)
                .foregroundStyle(.tertiary)
        }
    }

    @ViewBuilder
    private var previewBody: some View {
        if let image = editor.previewImage {
            GeometryReader { geometry in
                switch editor.previewScale {
                case .fit:
                    fitPreview(image, in: geometry.size)
                case .physical:
                    physicalPreview(image)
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

    /// 按当前显示器的物理毫米尺寸把设备画布画成真实大小。
    /// Draw the device canvas at its real size using the display's physical millimetres.
    private func physicalPreview(_ image: NSImage) -> some View {
        let size = PhysicalScreen.deviceCanvasSize()
        return ScrollView([.horizontal, .vertical]) {
            VStack(spacing: 6) {
                Image(nsImage: image)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: size.width, height: size.height)
                    .background(Color.white)
                    .overlay(Rectangle().stroke(Color.secondary.opacity(0.35)))
                Text(String(
                    format: "%.0f × %.0f mm · %.0f × %.0f pt",
                    CanvasProtocol.physicalWidthMillimeters,
                    CanvasProtocol.physicalHeightMillimeters,
                    size.width,
                    size.height
                ))
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .center)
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
                Text("自动保存在 \(editor.storePath) · \(editor.pageCount) 页")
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
            Label(
                summary.pages > 1
                    ? "已发送 \(summary.pages) 页 · \(summary.body)"
                    : "已发送 · \(summary.body)",
                systemImage: "checkmark.circle.fill"
            )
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

    private func optionalString(_ binding: Binding<String?>) -> Binding<String> {
        Binding(
            get: { binding.wrappedValue ?? "" },
            set: { binding.wrappedValue = $0.isEmpty ? nil : $0 }
        )
    }
}

/* ---- 任务行 / Task row ---- */

private struct TaskRow: View {
    let item: DashboardDocument.Item
    @Binding var text: String
    @Binding var note: String
    let onToggle: () -> Void
    let onPin: () -> Void
    let onDelete: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Button(action: onToggle) {
                Image(systemName: item.done ? "checkmark.square.fill" : "square")
                    .font(.system(size: 17))
                    .foregroundStyle(item.done ? Color.secondary : Color.primary)
            }
            .buttonStyle(.plain)
            .help(item.done ? "标记为未完成" : "勾选完成")

            VStack(alignment: .leading, spacing: 3) {
                TextField("任务", text: $text)
                    .textFieldStyle(.plain)
                    .font(.body)
                    .strikethrough(item.done, color: .secondary)
                    .foregroundStyle(item.done ? Color.secondary : Color.primary)
                TextField("添加备注…", text: $note)
                    .textFieldStyle(.plain)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Spacer(minLength: 4)

            Button(action: onPin) {
                Image(systemName: "arrow.up.to.line")
                    .font(.caption)
            }
            .buttonStyle(.borderless)
            .help("置顶")
            .disabled(item.done)

            Button(role: .destructive, action: onDelete) {
                Image(systemName: "trash")
                    .font(.caption)
            }
            .buttonStyle(.borderless)
            .help("删除任务")
        }
        .padding(.vertical, 3)
        .contextMenu {
            Button("置顶", action: onPin)
                .disabled(item.done)
            Button("删除", role: .destructive, action: onDelete)
        }
    }
}

/* ---- 其他区块 / Other blocks ---- */

private struct OtherBlocksEditor: View {
    @ObservedObject var editor: DashboardEditorModel
    let primaryID: UUID?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach($editor.document.blocks) { $block in
                if block.id != primaryID {
                    BlockEditorCard(
                        block: $block,
                        onDelete: { editor.deleteBlock(id: block.id) },
                        onMoveUp: moveAction(block.id, -1),
                        onMoveDown: moveAction(block.id, 1),
                        onAddItem: { editor.addItem(to: block.id) },
                        onDeleteItem: { editor.deleteItem(blockID: block.id, itemID: $0) }
                    )
                }
            }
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
    }

    private func moveAction(_ id: UUID, _ offset: Int) -> (() -> Void)? {
        guard let index = editor.document.blocks.firstIndex(where: { $0.id == id }),
              editor.document.blocks.indices.contains(index + offset) else {
            return nil
        }
        return { editor.moveBlock(id: id, by: offset) }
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
                        TextField("备注（可选，显示在右侧）", text: optionalString($item.detail))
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

/* ---- 物理尺寸 / Physical size ---- */

/// 按当前显示器 EDID 的毫米尺寸换算设备画布在屏幕上的真实大小。
/// Convert the device canvas into its real on-screen size using the display's EDID millimetres.
private enum PhysicalScreen {
    /// 设备画布应有的点尺寸 / the canvas size in screen points.
    static func deviceCanvasSize() -> CGSize {
        guard let screen = NSScreen.main else {
            return fallbackPoints()
        }
        let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
        let displayID = number?.uint32Value ?? CGMainDisplayID()
        let millimetres = CGDisplayScreenSize(displayID)
        let frame = screen.frame.size
        guard millimetres.width > 0, millimetres.height > 0 else {
            return fallbackPoints()
        }
        let pointsPerMillimetreX = frame.width / millimetres.width
        let pointsPerMillimetreY = frame.height / millimetres.height
        return CGSize(
            width: CanvasProtocol.physicalWidthMillimeters * pointsPerMillimetreX,
            height: CanvasProtocol.physicalHeightMillimeters * pointsPerMillimetreY
        )
    }

    /// 拿不到 EDID 时按 72 dpi 的点尺寸估算 / estimate at 72 dpi when the EDID size is unavailable.
    private static func fallbackPoints() -> CGSize {
        let pointsPerMillimetre = 72.0 / 25.4
        return CGSize(
            width: CanvasProtocol.physicalWidthMillimeters * pointsPerMillimetre,
            height: CanvasProtocol.physicalHeightMillimeters * pointsPerMillimetre
        )
    }
}
