/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板编辑器状态。持有可编辑的 DashboardDocument，自动保存到
 * ~/Library/Application Support/ReadPico/dashboard-editor.json，并双写同步目录的
 * Dashboard/dashboard.json；同时生成竖版 684×1216 或横版 1216×684 实时预览。
 * 预览在后台渲染，连续输入只渲染最后一次。Mac 编辑器与 iOS 任务页共用。
 *
 * English: Dashboard editor state. It owns the editable DashboardDocument, autosaves
 * it under Application Support, mirrors it into the sync folder's
 * Dashboard/dashboard.json, and renders a live portrait 684x1216 or landscape
 * 1216x684 preview. Rendering happens off the main thread and coalesces bursts of
 * typing. Shared by the Mac editor and the iOS tasks tab.
 *
 * 冻结：不碰网络，发送交给 CanvasUploadModel；预览与发送共用 DashboardRenderer，
 * 1bpp 预览直接展开直传帧，保证和屏幕一致。
 * Frozen: No networking here; sending goes through CanvasUploadModel. Preview and
 * send share DashboardRenderer, and the 1bpp preview unpacks the direct frame so
 * it matches the panel.
 */

import Combine
import Foundation
import ReadPicoKit

#if canImport(AppKit)
import AppKit
#elseif canImport(UIKit)
import UIKit
#endif

/// 预览缩放方式 / how the canvas is scaled in the pane.
enum DashboardPreviewScale: String, CaseIterable, Identifiable {
    case fit
    case physical

    var id: String { rawValue }

    var label: String {
        switch self {
        case .fit: return "适应窗口"
        case .physical: return "物理 1:1"
        }
    }
}

@MainActor
final class DashboardEditorModel: ObservableObject {
    private static let monoKey = "dashboard.editor.mono1bpp"
    private static let scaleKey = "dashboard.editor.previewScale"
    private static let orientationKey = "dashboard.editor.orientation"
    private static let autoPushKey = "dashboard.editor.autoPush"
    private static let autoPushMinutesKey = "dashboard.editor.autoPushMinutes"

    /// 定时推送的可选间隔（分钟）/ selectable auto-push intervals in minutes.
    static let autoPushIntervals = [5, 15, 30, 60]

    /// 当前编辑内容 / the document being edited.
    @Published var document: DashboardDocument {
        didSet {
            hasStoredDocument = true
            scheduleSave()
            schedulePreview()
            scheduleEditPush()
        }
    }

    /// 发送时是否改用 1bpp 直传；预览随之变成黑白。/ whether sends use the 1bpp frame; the preview follows.
    @Published var useMono1bpp: Bool {
        didSet {
            UserDefaults.standard.set(useMono1bpp, forKey: Self.monoKey)
            schedulePreview()
        }
    }

    /// 预览缩放方式 / preview zoom mode.
    @Published var previewScale: DashboardPreviewScale {
        didSet { UserDefaults.standard.set(previewScale.rawValue, forKey: Self.scaleKey) }
    }
    /// 预览画布朝向；只影响宽高，分页仍由 DashboardRenderer 决定。
    /// Preview canvas orientation; it only changes the canvas size, pagination still belongs to DashboardRenderer.
    @Published var orientation: CanvasOrientation {
        didSet {
            UserDefaults.standard.set(orientation.rawValue, forKey: Self.orientationKey)
            previewPage = 0
            schedulePreview()
        }
    }
    /// 当前预览页（0 基）/ page shown in the preview (zero-based).
    @Published private(set) var previewPage = 0
    /// 当前排版的总页数 / total pages at the current type scale.
    @Published private(set) var pageCount = 1
    /// 最新预览图 / latest preview image.
    @Published private(set) var previewImage: PlatformImage?
    /// 预览失败原因 / why the preview failed.
    @Published private(set) var previewError: String?
    /// 后台是否正在渲染预览 / whether a preview render is in flight.
    @Published private(set) var isRenderingPreview = false
    /// 导入、导出或保存的提示 / import, export or save notice.
    @Published var notice: String?

    /// 定时推送开关；间隔在 App 进程里，退出即停，不写 LaunchAgent。
    /// Auto-push switch. The interval lives in the app process: quitting stops it and no
    /// LaunchAgent is ever written.
    @Published var autoPushEnabled: Bool {
        didSet {
            UserDefaults.standard.set(autoPushEnabled, forKey: Self.autoPushKey)
            lastAutoPush = Date()
        }
    }
    /// 定时推送间隔（分钟）/ auto-push interval in minutes.
    @Published var autoPushMinutes: Int {
        didSet {
            UserDefaults.standard.set(autoPushMinutes, forKey: Self.autoPushMinutesKey)
            lastAutoPush = Date()
        }
    }
    #if os(macOS)
    /// 推送出口由 Mac 界面接到 CanvasUploadModel；为空时只计时不发送。
    /// The Mac UI wires the send outlet to CanvasUploadModel; with none the timer only ticks.
    var autoPushSink: (@MainActor (DashboardDocument) -> Void)?
    #endif

    private var saveTask: Task<Void, Never>?
    private var previewTask: Task<Void, Never>?
    /// 编辑后的推送防抖任务 / debounced push after an edit.
    private var pushTask: Task<Void, Never>?
    /// 上次推送时刻；iOS 不跑定时器，但开关变化要重置它。
    /// Last push instant; iOS runs no timer, but a switch change must still reset it.
    private var lastAutoPush = Date()
    #if os(macOS)
    private var autoPushTimer: Timer?
    #endif
    private let storeURL: URL
    /// 本地 + 同步目录双写；看板任务的跨设备通道。/ local + shared double-write; the cross-device channel.
    private let syncStore: DashboardSyncStore
    private var syncObserver: NSObjectProtocol?
    /// 是否已有真实存档；只有示例文档时不往新目录写示例。
    /// Whether a real archive exists; a sample-only board is not written to a newly linked folder.
    private var hasStoredDocument = false

    /// `syncDirectory` 通常是 ReaderbookLibraryStore 的同步根目录；为空时只写本地。
    /// `syncDirectory` is normally the ReaderbookLibraryStore sync root; nil keeps only the local file.
    init(storeURL: URL? = nil, syncDirectory: URL? = nil) {
        let syncStore = DashboardSyncStore(
            localURL: storeURL ?? DashboardSyncStore.defaultLocalURL,
            syncDirectory: syncDirectory
        )
        self.syncStore = syncStore
        self.storeURL = syncStore.localURL
        useMono1bpp = UserDefaults.standard.bool(forKey: Self.monoKey)
        previewScale = UserDefaults.standard.string(forKey: Self.scaleKey)
            .flatMap(DashboardPreviewScale.init(rawValue:)) ?? .fit
        orientation = UserDefaults.standard.string(forKey: Self.orientationKey)
            .flatMap(CanvasOrientation.init(rawValue:)) ?? .portrait
        autoPushEnabled = UserDefaults.standard.bool(forKey: Self.autoPushKey)
        let storedMinutes = UserDefaults.standard.integer(forKey: Self.autoPushMinutesKey)
        autoPushMinutes = Self.autoPushIntervals.contains(storedMinutes) ? storedMinutes : 15
        // 先读合并结果：云端更新时直接采用，避免启动后用旧本地覆盖对端任务。
        // Load the merged result first, so a newer shared board is adopted instead of overwritten.
        if var loaded = syncStore.loadSnapshot()?.document {
            Self.normalize(&loaded)
            document = loaded
        } else {
            document = Self.sampleDocument()
        }
        syncObserver = NotificationCenter.default.addObserver(
            forName: .readPicoSyncDirectoryChanged,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let url = note.object as? URL else { return }
            Task { @MainActor [weak self] in self?.syncDirectoryDidChange(url) }
        }
        schedulePreview()
        #if os(macOS)
        startAutoPushTimer()
        #endif
    }

    deinit {
        saveTask?.cancel()
        previewTask?.cancel()
        pushTask?.cancel()
        #if os(macOS)
        autoPushTimer?.invalidate()
        #endif
        if let syncObserver {
            NotificationCenter.default.removeObserver(syncObserver)
        }
    }

    #if os(macOS)
    /// 进程内的定时推送：每 5 秒看一次是否到点，间隔变化无需重建 Timer。
    /// Auto-push inside the app process: it checks every five seconds whether the interval
    /// elapsed, so changing the interval needs no timer rebuild.
    private func startAutoPushTimer() {
        autoPushTimer?.invalidate()
        let timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.autoPushTick() }
        }
        timer.tolerance = 1
        autoPushTimer = timer
    }

    /// 到点就发一次当前文档；开关关着或还没接出口时只推后计时。
    /// Send the current document once the interval elapsed; a closed switch or a missing
    /// outlet just pushes the clock forward.
    private func autoPushTick() {        guard autoPushEnabled, let sink = autoPushSink else {
            lastAutoPush = Date()
            return
        }
        let interval = TimeInterval(max(autoPushMinutes, 1) * 60)
        guard Date().timeIntervalSince(lastAutoPush) >= interval else { return }
        lastAutoPush = Date()
        sink(outputDocument())
    }
    #endif

    /// 编辑后防抖推送：连续输入只推最后一次，任务改动就算一次「文档变化」。
    /// 天气取数仍由发送侧按小时缓存，所以这个入口不会把请求频率顶上去。
    /// Debounced push after an edit: a burst of typing pushes only the last state, and a task
    /// edit counts as a document change. Weather stays on the send side's hourly cache, so this
    /// entry never raises the request rate.
    private func scheduleEditPush() {
        #if os(macOS)
        guard autoPushEnabled, autoPushSink != nil else { return }
        pushTask?.cancel()
        pushTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled else { return }
            guard let self, let sink = self.autoPushSink else { return }
            self.lastAutoPush = Date()
            sink(self.outputDocument())
        }
        #endif
    }

    /// 本地存档路径，显示在编辑器底栏 / local archive path shown in the editor footer.
    var storePath: String { storeURL.path }

    /// 立即写盘；窗口关闭或退出时调用，避免丢掉防抖窗口里的最后几个按键。
    /// 同时写同步目录，另一台设备下次读取即可看到。
    /// Write immediately; called on window close or quit so the debounce window cannot lose the last keys.
    /// The shared copy is written too, so the other device sees it on its next read.
    func saveNow() {
        saveTask?.cancel()
        syncStore.save(document)
    }

    /// 切换同步目录；iOS 关联文件夹或 Mac 换目录时调用。
    /// 采纳新目录里较新的一份后立刻回写，保证本地较新时也会落到新目录。
    /// Switch the sync folder when iOS links one or the Mac changes it.
    /// Adopt the newer side, then write back so a newer local board also lands in the new folder.
    func setSyncDirectory(_ url: URL?) {
        let changed = syncStore.syncDirectory != url?.standardizedFileURL
        syncStore.setSyncDirectory(url)
        refreshFromSync()
        if changed, hasStoredDocument { syncStore.save(document) }
    }

    /// 采纳同步目录里较新的看板；任务页「刷新同步」与回到前台时调用。
    /// Adopt a newer board from the sync folder; used by the tasks tab's refresh and on return to foreground.
    @discardableResult
    func refreshFromSync() -> Bool {
        guard let snapshot = syncStore.loadSnapshot(),
              snapshot.source == .shared else {
            return false
        }
        var loaded = snapshot.document
        Self.normalize(&loaded)
        guard loaded != document else { return false }
        document = loaded
        notice = "已从同步文件夹更新 / synced from the shared folder"
        return true
    }

    /// 目录变化通知落在主线程后统一处理。/ handle the folder-change notice on the main thread.
    private func syncDirectoryDidChange(_ url: URL) {
        let changed = syncStore.syncDirectory != url.standardizedFileURL
        syncStore.setSyncDirectory(url)
        refreshFromSync()
        if changed, hasStoredDocument { syncStore.save(document) }
    }

    /* ---- 预览 / Preview ---- */

    /// 安排一次预览；快速连续编辑会取消前一次。排版与渲染共用发送路径。
    /// Schedule a preview; rapid edits cancel the previous one. Layout and rendering share the send path.
    func schedulePreview() {
        previewTask?.cancel()
        isRenderingPreview = true
        let output = outputDocument()
        let monochrome = useMono1bpp
        let orientation = self.orientation
        let requestedPage = previewPage
        previewTask = Task { [weak self] in
            // 60 ms 防抖，打字时只在停顿时真正渲染。
            // 60 ms debounce so typing renders once it pauses.
            try? await Task.sleep(nanoseconds: 60_000_000)
            guard !Task.isCancelled else { return }
            let result = await Task.detached(priority: .userInitiated) {
                Result {
                    let renderer = DashboardRenderer(
                        orientation: orientation,
                        clockFontURL: DashboardClockResources.bundledFontURL
                    )
                    let count = renderer.pageCount(output)
                    let page = min(max(requestedPage, 0), max(count - 1, 0))
                    let image = try renderer.renderImage(output, page: page, monochrome: monochrome)
                    return (count: count, page: page, image: image)
                }
            }.value
            guard !Task.isCancelled else { return }
            switch result {
            case .success(let rendered):
                self?.pageCount = rendered.count
                self?.previewPage = rendered.page
                self?.previewImage = PlatformImage.platformImage(cgImage: rendered.image)
                self?.previewError = nil
            case .failure(let error):
                self?.previewImage = nil
                self?.previewError = Self.describe(error)
            }
            self?.isRenderingPreview = false
        }
    }

    /// 翻到某一页预览；越界时夹到首末页，只有实际变化才重绘。
    /// Show a page in the preview; out-of-range values clamp, and only a real change re-renders.
    func selectPreviewPage(_ page: Int) {
        let clamped = min(max(page, 0), max(pageCount - 1, 0))
        guard clamped != previewPage else { return }
        previewPage = clamped
        schedulePreview()
    }

    /// 预览和发送共用的文档；`updated` 为空时补当前时间。
    /// Document shared by preview and send; an empty `updated` gets the current time.
    func outputDocument() -> DashboardDocument {
        var output = document
        if output.updated?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true {
            output.updated = DashboardDocument.timestamp()
        }
        return output
    }

    /* ---- 待办 / Tasks ---- */

    /// 任务列表就是第一个清单区块；没有时在新建第一条任务时插入。
    /// The task list is the first checklist block; one is inserted with the first task when absent.
    private var taskBlockIndex: Int? {
        document.blocks.firstIndex { $0.type.lowercased() == DashboardDocument.Kind.list.rawValue }
    }

    /// 任务区块的身份，供视图过滤「其他区块」/ identity of the task block so the view can filter other blocks.
    var taskBlockID: UUID? {
        taskBlockIndex.map { document.blocks[$0].id }
    }

    /// 任务顺序里的全部条目 / every entry in the task list.
    var taskItems: [DashboardDocument.Item] {
        taskBlockIndex.map { document.blocks[$0].items } ?? []
    }

    /// 未完成与已完成分组，顺序与文档一致 / unfinished and finished groups, in document order.
    var activeTasks: [DashboardDocument.Item] { taskItems.filter { !$0.done } }
    var completedTasks: [DashboardDocument.Item] { taskItems.filter { $0.done } }

    /// 按身份取当前任务 / look a task up by identity.
    func task(id: UUID) -> DashboardDocument.Item? {
        taskItems.first { $0.id == id }
    }

    /// 新建一条任务；空白文字忽略，列表不存在时插在最前面。
    /// Add a task; blank text is ignored and a missing list is inserted first.
    @discardableResult
    func addTask(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let item = DashboardDocument.Item(text: trimmed)
        if let index = taskBlockIndex {
            document.blocks[index].items.append(item)
        } else {
            var block = DashboardDocument.Block(type: DashboardDocument.Kind.list.rawValue)
            block.items = [item]
            document.blocks.insert(block, at: 0)
        }
        return true
    }

    /// 改任务文字 / update a task's title.
    func setTaskText(id: UUID, _ text: String) {
        updateTask(id: id) { $0.text = text }
    }

    /// 改行内备注；空白备注写回 `nil` / update the inline note; blank clears it to nil.
    func setTaskNote(id: UUID, _ note: String) {
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        updateTask(id: id) { $0.detail = trimmed.isEmpty ? nil : note }
    }

    /// 勾选或取消；已完成自动沉到列表末尾，取消后回到未完成段末尾。
    /// Check or uncheck; finished tasks sink to the end, and unchecked ones return to the end of the active part.
    func setTaskDone(id: UUID, _ done: Bool) {
        guard let block = taskBlockIndex,
              let index = document.blocks[block].items.firstIndex(where: { $0.id == id }) else {
            return
        }
        var item = document.blocks[block].items.remove(at: index)
        item.done = done
        if done {
            document.blocks[block].items.append(item)
        } else {
            let insertAt = document.blocks[block].items.firstIndex { $0.done }
                ?? document.blocks[block].items.endIndex
            document.blocks[block].items.insert(item, at: insertAt)
        }
    }

    /// 置顶：移到未完成段的最前面 / pin a task to the top of the active list.
    func pinTask(id: UUID) {
        guard let block = taskBlockIndex,
              let index = document.blocks[block].items.firstIndex(where: { $0.id == id }),
              index != 0 else {
            return
        }
        let item = document.blocks[block].items.remove(at: index)
        document.blocks[block].items.insert(item, at: 0)
    }

    /// 删除一条任务 / remove a task.
    func deleteTask(id: UUID) {
        guard let block = taskBlockIndex else { return }
        document.blocks[block].items.removeAll { $0.id == id }
    }

    /// 拖拽排序未完成项，保持已完成项在末尾。
    /// Reorder active tasks by drag while finished ones stay at the end.
    func moveActiveTasks(fromOffsets source: IndexSet, toOffset destination: Int) {
        guard let block = taskBlockIndex else { return }
        var active = document.blocks[block].items.filter { !$0.done }
        let moving = source.sorted().compactMap { active.indices.contains($0) ? active[$0] : nil }
        for index in source.sorted(by: >) where active.indices.contains(index) {
            active.remove(at: index)
        }
        let removedBefore = source.filter { $0 < destination }.count
        let insertAt = min(max(destination - removedBefore, 0), active.count)
        active.insert(contentsOf: moving, at: insertAt)
        document.blocks[block].items = active + document.blocks[block].items.filter { $0.done }
    }

    /// 拖拽排序已完成项 / reorder finished tasks by drag.
    func moveCompletedTasks(fromOffsets source: IndexSet, toOffset destination: Int) {
        guard let block = taskBlockIndex else { return }
        var done = document.blocks[block].items.filter { $0.done }
        let moving = source.sorted().compactMap { done.indices.contains($0) ? done[$0] : nil }
        for index in source.sorted(by: >) where done.indices.contains(index) {
            done.remove(at: index)
        }
        let removedBefore = source.filter { $0 < destination }.count
        let insertAt = min(max(destination - removedBefore, 0), done.count)
        done.insert(contentsOf: moving, at: insertAt)
        document.blocks[block].items = document.blocks[block].items.filter { !$0.done } + done
    }

    private func updateTask(id: UUID, _ modify: (inout DashboardDocument.Item) -> Void) {
        guard let block = taskBlockIndex,
              let index = document.blocks[block].items.firstIndex(where: { $0.id == id }) else {
            return
        }
        modify(&document.blocks[block].items[index])
    }

    /* ---- 编辑操作 / Editing ---- */

    /// 添加一个空区块 / append an empty block.
    func addBlock(_ kind: DashboardDocument.Kind) {
        var block = DashboardDocument.Block(type: kind.rawValue)
        switch kind {
        case .list:
            block.items = [DashboardDocument.Item(text: "新任务")]
        case .cards:
            block.items = [DashboardDocument.Item(text: "新卡片")]
        case .text, .clock, .calendar, .quote, .weather:
            break
        }
        document.blocks.append(block)
    }

    /// 按身份删除区块 / remove a block by identity.
    func deleteBlock(id: UUID) {
        document.blocks.removeAll { $0.id == id }
    }

    /// 上下移动区块 / move a block up or down.
    func moveBlock(id: UUID, by offset: Int) {
        guard let index = document.blocks.firstIndex(where: { $0.id == id }) else { return }
        let target = index + offset
        guard document.blocks.indices.contains(target) else { return }
        document.blocks.swapAt(index, target)
    }

    /// 给清单或卡片加一条 / append an entry to a list or cards block.
    func addItem(to blockID: UUID) {
        guard let index = document.blocks.firstIndex(where: { $0.id == blockID }) else { return }
        let text = document.blocks[index].type == DashboardDocument.Kind.cards.rawValue
            ? "新卡片"
            : "新任务"
        document.blocks[index].items.append(DashboardDocument.Item(text: text))
    }

    /// 按身份删除一条 / remove an entry by identity.
    func deleteItem(blockID: UUID, itemID: UUID) {
        guard let index = document.blocks.firstIndex(where: { $0.id == blockID }) else { return }
        document.blocks[index].items.removeAll { $0.id == itemID }
    }

    /* ---- 导入与导出 / Import and export ---- */

    /// 读取 JSON 覆盖当前内容；错误留在 `notice`。
    /// Load a JSON document over the current one; errors stay in `notice`.
    @discardableResult
    func importDocument(from url: URL) -> Bool {
        do {
            var loaded = try DashboardDocument.decode(Data(contentsOf: url))
            Self.normalize(&loaded)
            document = loaded
            notice = "已导入 / imported: \(url.lastPathComponent)"
            return true
        } catch {
            notice = Self.describe(error)
            return false
        }
    }

    /// 把当前内容写成 JSON；保留空 `updated`，让定时任务每次填新时间。
    /// Write the current content as JSON; an empty `updated` stays empty so scheduled runs stamp fresh times.
    @discardableResult
    func exportDocument(to url: URL) -> Bool {
        do {
            try Self.write(document, to: url)
            notice = "已导出 / exported: \(url.lastPathComponent)"
            return true
        } catch {
            notice = "导出失败 / export failed: \(error.localizedDescription)"
            return false
        }
    }

    /* ---- 存档 / Archive ---- */

    /// 300 ms 防抖保存，避免每个按键都写盘；本地与同步目录一起写。
    /// Debounce saves by 300 ms so typing does not hit the disk on every key; local and shared are both written.
    private func scheduleSave() {
        saveTask?.cancel()
        let snapshot = document
        let store = syncStore
        saveTask = Task {
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard !Task.isCancelled else { return }
            store.save(snapshot)
        }
    }

    private static func write(_ document: DashboardDocument, to url: URL) throws {
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(document)
        try data.write(to: url, options: .atomic)
    }

    /// 把未知或单数类型统一成编辑器能显示的三类，并让已完成项沉底。
    /// Coerce unknown or singular block types into the kinds the editor offers, and sink finished tasks.
    private static func normalize(_ document: inout DashboardDocument) {
        for index in document.blocks.indices {
            switch document.blocks[index].type.lowercased() {
            case "text", "list",
                 "clock", "calendar", "quote", "weather":
                document.blocks[index].type = document.blocks[index].type.lowercased()
            case "cards", "card":
                document.blocks[index].type = DashboardDocument.Kind.cards.rawValue
            default:
                document.blocks[index].type = DashboardDocument.Kind.text.rawValue
            }
            if document.blocks[index].type == DashboardDocument.Kind.list.rawValue {
                let items = document.blocks[index].items
                document.blocks[index].items = items.filter { !$0.done } + items.filter { $0.done }
            }
        }
    }

    /// 第一次打开时的示例，直接可编辑 / the first-run sample, ready to edit.
    static func sampleDocument() -> DashboardDocument {
        DashboardDocument(
            title: "今日安排",
            subtitle: "回车新建任务，右侧实时预览",
            footer: "任务看板",
            fontSize: .standard,
            blocks: [
                DashboardDocument.Block(
                    type: DashboardDocument.Kind.list.rawValue,
                    heading: "今天",
                    items: [
                        DashboardDocument.Item(text: "勾选完成的任务"),
                        DashboardDocument.Item(text: "添加自己的任务", detail: "点这一行写备注"),
                        DashboardDocument.Item(text: "已完成的示例", done: true),
                    ]
                ),
                DashboardDocument.Block(
                    type: DashboardDocument.Kind.cards.rawValue,
                    heading: "项目",
                    items: [
                        DashboardDocument.Item(
                            text: "看板编辑器",
                            detail: "编辑后点发送，设备立即更新",
                            status: "进行中"
                        )
                    ]
                ),
            ]
        )
    }

    private static func describe(_ error: Error) -> String {
        if let dashboard = error as? DashboardError {
            return dashboard.description
        }
        return error.localizedDescription
    }
}
