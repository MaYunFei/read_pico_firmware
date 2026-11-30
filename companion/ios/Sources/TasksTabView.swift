/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：iOS 任务页。直接编辑共享 DashboardEditorModel 里的任务清单：回车添加、
 * 点击勾选/取消、左滑删除与置顶、点开编辑文字与备注；读写同步目录里的
 * Dashboard/dashboard.json，与 Mac 看板双向合并，并可一键发送到小纸 Pico。
 *
 * English: The iOS tasks tab. It edits the task list in the shared
 * DashboardEditorModel directly: press Return to add, tap to check or uncheck,
 * swipe to delete or pin, open a row to edit its text and note. It reads and writes
 * Dashboard/dashboard.json in the sync folder, merges both ways with the Mac board,
 * and can send the board to the device in one tap.
 *
 * 冻结：任务模型只在 DashboardEditorModel；这里不另存一份任务状态，也不拼网络请求。
 * Frozen: Task state lives only in DashboardEditorModel; this view keeps no second copy and builds no requests.
 */

import ReadPicoKit
import SwiftUI

struct TasksTabView: View {
    @ObservedObject var editor: DashboardEditorModel
    @ObservedObject var canvas: CanvasUploadModel
    @ObservedObject var library: LibraryModel
    @ObservedObject var player: AudiobookPlayerModel

    @State private var newTask = ""
    @State private var showCompleted = false
    @State private var editingTask: DashboardDocument.Item?
    @State private var showsDeviceSheet = false
    @FocusState private var newTaskFocused: Bool

    var body: some View {
        NavigationStack {
            List {
                addSection
                activeSection
                completedSection
                syncSection
                sendSection
            }
            .listStyle(.insetGrouped)
            .navigationTitle("任务")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    HStack(spacing: 12) {
                        DeviceConnectButton(canvas: canvas, isPresented: $showsDeviceSheet)
                        Button(action: syncNow) {
                            Label("刷新同步", systemImage: "arrow.triangle.2.circlepath")
                        }
                    }
                }
            }
            .sheet(item: $editingTask) { item in
                TaskEditSheet(item: item, editor: editor)
            }
            .sheet(isPresented: $showsDeviceSheet) {
                DeviceConnectSheet(canvas: canvas, player: player)
            }
        }
    }

    /* ---- 新增 / Add ---- */

    private var addSection: some View {
        Section {
            HStack(spacing: 10) {
                TextField("添加任务，回车保存", text: $newTask)
                    .focused($newTaskFocused)
                    .submitLabel(.done)
                    .onSubmit(addTask)
                Button(action: addTask) {
                    Image(systemName: "plus.circle.fill")
                        .font(.title2)
                }
                .buttonStyle(.plain)
                .disabled(trimmedNewTask.isEmpty)
            }
        }
    }

    private var trimmedNewTask: String {
        newTask.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func addTask() {
        guard editor.addTask(newTask) else { return }
        newTask = ""
        newTaskFocused = true
    }

    /* ---- 待办与已完成 / Active and finished ---- */

    private var activeSection: some View {
        Section {
            if editor.activeTasks.isEmpty {
                Text("没有待办，上面输入一条。")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(editor.activeTasks) { item in
                    row(item)
                }
            }
        } header: {
            Text("待办 \(editor.activeTasks.count)")
        }
    }

    @ViewBuilder
    private var completedSection: some View {
        if !editor.completedTasks.isEmpty {
            Section {
                DisclosureGroup(
                    "已完成 \(editor.completedTasks.count)",
                    isExpanded: $showCompleted
                ) {
                    ForEach(editor.completedTasks) { item in
                        row(item)
                    }
                }
            }
        }
    }

    private func row(_ item: DashboardDocument.Item) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Button {
                editor.setTaskDone(id: item.id, !item.done)
            } label: {
                Image(systemName: item.done ? "checkmark.circle.fill" : "circle")
                    .font(.title3)
                    .foregroundStyle(item.done ? Color.accentColor : Color.secondary)
            }
            .buttonStyle(.plain)

            VStack(alignment: .leading, spacing: 3) {
                Text(item.text)
                    .strikethrough(item.done)
                    .foregroundStyle(item.done ? Color.secondary : Color.primary)
                if let detail = item.detail, !detail.isEmpty {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right")
                .font(.caption)
                .foregroundStyle(.tertiary)
        }
        .contentShape(Rectangle())
        .onTapGesture { editingTask = item }
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            Button(role: .destructive) {
                editor.deleteTask(id: item.id)
            } label: {
                Label("删除", systemImage: "trash")
            }
        }
        .swipeActions(edge: .leading) {
            Button {
                editor.pinTask(id: item.id)
            } label: {
                Label("置顶", systemImage: "arrow.up.to.line")
            }
            .tint(.orange)
            if !item.done {
                Button {
                    editor.setTaskDone(id: item.id, true)
                } label: {
                    Label("完成", systemImage: "checkmark")
                }
                .tint(.green)
            }
        }
    }

    /* ---- 同步 / Sync ---- */

    private var syncSection: some View {
        Section("同步文件夹") {
            HStack(spacing: 10) {
                Image(systemName: library.isUsingICloudDrive ? "icloud.fill" : "iphone")
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(library.isUsingICloudDrive ? "iCloud 同步中" : "本机文件夹")
                        .font(.callout)
                    Text(library.syncDirectory.lastPathComponent)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("刷新", action: syncNow)
                    .font(.caption)
            }
            if let notice = editor.notice {
                Text(notice)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func syncNow() {
        library.refresh()
        editor.refreshFromSync()
    }

    /* ---- 发送 / Send ---- */

    private var sendSection: some View {
        Section("发送到小纸 Pico") {
            // 设备地址统一在右上角连接入口管理，这里只保留发送相关开关。
            // The address lives in the top-right connection entry; this section keeps only send options.
            if canvas.host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button {
                    showsDeviceSheet = true
                } label: {
                    Label("请先点击右上角连接设备", systemImage: "antenna.radiowaves.left.and.right")
                }
                .font(.callout)
            }
            Toggle("极速黑白 (1bpp)", isOn: $editor.useMono1bpp)
            Toggle("重启后仍显示", isOn: $canvas.persist)
            Button(action: send) {
                Label(canvas.isBusy ? "正在发送…" : "发送到小纸 Pico",
                      systemImage: "paperplane")
            }
            .disabled(canvas.isBusy || editor.taskItems.isEmpty)
            statusView
        }
    }

    @ViewBuilder
    private var statusView: some View {
        switch canvas.phase {
        case .idle:
            if let state = canvas.deviceState {
                Text(state.ready ? "设备已连接：\(state.ssid)" : "设备在线，画布未就绪")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        case .busy(let text):
            HStack(spacing: 6) {
                ProgressView().controlSize(.small)
                Text(text).font(.caption).foregroundStyle(.secondary)
            }
        case .sent(let summary):
            Label("已发送 · \(summary.body)", systemImage: "checkmark.circle.fill")
                .font(.caption)
                .foregroundStyle(.green)
        case .failed(let message):
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(.orange)
        }
    }

    private func send() {
        guard !canvas.host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            // 还没选设备时，发送按钮直接打开统一连接弹窗。
            // With no device yet, the send button opens the shared connect sheet instead.
            showsDeviceSheet = true
            return
        }
        canvas.sendDashboardDocument(
            editor.outputDocument(),
            bitmap: editor.useMono1bpp,
            source: "任务看板"
        )
    }
}

/* ---- 任务编辑 / Task editing ---- */

private struct TaskEditSheet: View {
    let item: DashboardDocument.Item
    @ObservedObject var editor: DashboardEditorModel
    @Environment(\.dismiss) private var dismiss

    @State private var title: String
    @State private var note: String

    init(item: DashboardDocument.Item, editor: DashboardEditorModel) {
        self.item = item
        self.editor = editor
        _title = State(initialValue: item.text)
        _note = State(initialValue: item.detail ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("任务") {
                    TextField("任务内容", text: $title, axis: .vertical)
                }
                Section("备注") {
                    TextField("添加备注", text: $note, axis: .vertical)
                        .lineLimit(2...6)
                }
                Section {
                    Toggle("已完成", isOn: Binding(
                        get: { editor.task(id: item.id)?.done ?? item.done },
                        set: { editor.setTaskDone(id: item.id, $0) }
                    ))
                }
            }
            .navigationTitle("编辑任务")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存", action: save)
                }
            }
        }
    }

    private func save() {
        editor.setTaskText(id: item.id, title)
        editor.setTaskNote(id: item.id, note)
        dismiss()
    }
}
