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
        // 最小宽度取两栏之和（390 + 360 + 分隔）留一点余量；主窗口默认 1180 减去侧边栏后仍够放。
        // The minimum is the two panes (390 + 360 + divider) plus a little slack, so the default 1180 main window still fits it beside the sidebar.
        .frame(minWidth: 760, minHeight: 560)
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
            // 只换预览与发送的画布宽高，分页仍由 DashboardRenderer 决定。
            // Only the canvas size changes; pagination still belongs to DashboardRenderer.
            Picker("", selection: $editor.orientation) {
                Text("竖版").tag(CanvasOrientation.portrait)
                Text("横版").tag(CanvasOrientation.landscape)
            }
            .pickerStyle(.segmented)
            .frame(width: 116)
            .disabled(upload.isBusy)
            .help("预览与发送的版面朝向；设备当前朝向优先于这里的设置。")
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
                Divider()
                autoPushSettings
            }
            .textFieldStyle(.roundedBorder)
            .padding(.top, 8)
        } label: {
            Label("看板设置", systemImage: "slider.horizontal.3")
                .font(.subheadline.weight(.semibold))
        }
        .padding(12)
    }

    /// 定时推送：开关与间隔；Timer 只在 App 进程里，退出即停，不写 LaunchAgent。
    /// Auto-push: switch and interval. The timer lives only in the app process, so quitting
    /// stops it and no LaunchAgent is ever written.
    private var autoPushSettings: some View {
        VStack(alignment: .leading, spacing: 6) {
            Toggle("看板定时推送", isOn: $editor.autoPushEnabled)
                .toggleStyle(.switch)
            HStack(spacing: 8) {
                Text("间隔")
                Picker("间隔", selection: $editor.autoPushMinutes) {
                    ForEach(DashboardEditorModel.autoPushIntervals, id: \.self) { minutes in
                        Text("\(minutes) 分钟").tag(minutes)
                    }
                }
                .labelsHidden()
                .pickerStyle(.menu)
                .disabled(!editor.autoPushEnabled)
            }
            Text("App 运行期间按间隔推送，退出即停；不写 LaunchAgent。")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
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
                Text("\(editor.orientation.width) × \(editor.orientation.height)")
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
        // 画布宽高随朝向变，缩放也跟随，否则横版会被拉成竖版比例。
        // The canvas size follows the orientation, so the scaling must too, or landscape would stretch to the portrait aspect.
        let width = CGFloat(editor.orientation.width)
        let height = CGFloat(editor.orientation.height)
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
        // 面板物理毫米尺寸是竖版定的，横版把长边横过来。
        // The panel's millimetres are defined portrait; landscape lays the long edge sideways.
        let portrait = PhysicalScreen.deviceCanvasSize()
        let landscape = editor.orientation == .landscape
        let size = landscape
            ? CGSize(width: portrait.height, height: portrait.width)
            : portrait
        let millimetres = landscape
            ? CGSize(width: CanvasProtocol.physicalHeightMillimeters,
                     height: CanvasProtocol.physicalWidthMillimeters)
            : CGSize(width: CanvasProtocol.physicalWidthMillimeters,
                     height: CanvasProtocol.physicalHeightMillimeters)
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
                    millimetres.width,
                    millimetres.height,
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
            if let warning = upload.clockFontWarning {
                // 设备端时钟字体缺失：红字提示，避免两侧字形悄悄不一致。
                // The device clock font is missing: red text, so the two sides cannot drift silently.
                Text(warning)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .lineLimit(2)
            } else if let notice = editor.notice {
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
            orientation: editor.orientation,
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
                Divider()
                Button("时钟") { editor.addBlock(.clock) }
                Button("月历") { editor.addBlock(.calendar) }
                Button("名言") { editor.addBlock(.quote) }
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
            case .clock:
                note("按发送时刻显示 HH:MM 与日期行，无需填写。")
            case .calendar:
                note("自动排当月日历，今日反白方框。")
            case .quote:
                quoteEditor
            case .weather:
                weatherEditor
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
        case .clock: return "时钟"
        case .calendar: return "月历"
        case .quote: return "名言"
        case .weather: return "天气"
        }
    }

    /// 不必填写的卡片只给一句说明 / a card with nothing to fill in gets one line of explanation.
    private func note(_ text: String) -> some View {
        Text(text)
            .font(.caption)
            .foregroundStyle(.secondary)
    }

    /// 名言卡：引文留空则按日期从内置库挑，当天不变。
    /// Quote card: an empty line lets the built-in library pick by date, stable within the day.
    private var quoteEditor: some View {
        VStack(alignment: .leading, spacing: 6) {
            TextField("作者（留空跟随内置库）", text: optionalString($block.author))
                .textFieldStyle(.roundedBorder)
            TextEditor(text: optionalString($block.body))
                .font(.body)
                .frame(minHeight: 64)
                .padding(6)
                .background(
                    RoundedRectangle(cornerRadius: 6)
                        .fill(Color(nsColor: .textBackgroundColor))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .stroke(Color.secondary.opacity(0.3))
                )
            note("引文留空时按日期从内置名言库挑一条，同一天不变，跨天换条。")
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

    /// 天气卡：地名给取数用，其余数值由取数写回或手填。
    /// Weather card: the place drives the fetch; the numbers come from a fetch or are typed by hand.
    private var weatherEditor: some View {
        VStack(alignment: .leading, spacing: 6) {
            TextField("地名（取数城市，留空用保定·徐水）", text: optionalString($block.place))
                .textFieldStyle(.roundedBorder)
            HStack(spacing: 8) {
                numberField("温度", text: optionalNumber($block.temperature))
                numberField("最高", text: optionalNumber($block.high))
                numberField("最低", text: optionalNumber($block.low))
                numberField("天气码", text: optionalNumber($block.code))
            }
            note("取数失败时用这里存的上一次值；天气码按 WMO 表映射成中文与图标。")
        }
    }

    private func numberField(_ title: String, text: Binding<String>) -> some View {
        TextField(title, text: text)
            .textFieldStyle(.roundedBorder)
            .frame(width: 84)
    }

    /// Int? 与文本互转；空串写回 nil。/ Bridge Int? and text; an empty field writes nil.
    private func optionalNumber(_ binding: Binding<Int?>) -> Binding<String> {
        Binding(
            get: { binding.wrappedValue.map(String.init) ?? "" },
            set: { binding.wrappedValue = Int($0.trimmingCharacters(in: .whitespaces)) }
        )
    }
}

/* ---- 物理尺寸 / Physical size ---- */
