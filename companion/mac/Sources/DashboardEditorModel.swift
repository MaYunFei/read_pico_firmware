/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板编辑器状态。持有可编辑的 DashboardDocument，自动保存到
 * ~/Library/Application Support/ReadPico/dashboard-editor.json，并生成
 * 684×1216 实时预览。预览在后台渲染，连续输入只渲染最后一次。
 *
 * English: Dashboard editor state. It owns the editable DashboardDocument,
 * autosaves it under Application Support, and renders a live 684x1216 preview.
 * Rendering happens off the main thread and coalesces bursts of typing.
 *
 * 冻结：不碰网络，发送交给 CanvasUploadModel；预览与发送共用 DashboardRenderer，
 * 1bpp 预览直接展开直传帧，保证和屏幕一致。
 * Frozen: No networking here; sending goes through CanvasUploadModel. Preview and
 * send share DashboardRenderer, and the 1bpp preview unpacks the direct frame so
 * it matches the panel.
 */

import AppKit
import Foundation
import ReadPicoKit

/// 预览缩放方式 / how the canvas is scaled in the pane.
enum DashboardPreviewScale: String, CaseIterable, Identifiable {
    case fit
    case actual

    var id: String { rawValue }

    var label: String {
        switch self {
        case .fit: return "适应窗口"
        case .actual: return "1:1"
        }
    }
}

@MainActor
final class DashboardEditorModel: ObservableObject {
    private static let monoKey = "dashboard.editor.mono1bpp"
    private static let storeName = "dashboard-editor.json"

    /// 当前编辑内容 / the document being edited.
    @Published var document: DashboardDocument {
        didSet {
            scheduleSave()
            schedulePreview()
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
    @Published var previewScale: DashboardPreviewScale = .fit
    /// 最新预览图 / latest preview image.
    @Published private(set) var previewImage: NSImage?
    /// 预览失败原因 / why the preview failed.
    @Published private(set) var previewError: String?
    /// 后台是否正在渲染预览 / whether a preview render is in flight.
    @Published private(set) var isRenderingPreview = false
    /// 导入、导出或保存的提示 / import, export or save notice.
    @Published var notice: String?

    private var saveTask: Task<Void, Never>?
    private var previewTask: Task<Void, Never>?
    private let storeURL: URL

    init(storeURL: URL? = nil) {
        self.storeURL = storeURL ?? Self.defaultStoreURL()
        useMono1bpp = UserDefaults.standard.bool(forKey: Self.monoKey)
        document = Self.load(from: self.storeURL) ?? Self.sampleDocument()
        schedulePreview()
    }

    deinit {
        saveTask?.cancel()
        previewTask?.cancel()
    }

    /// 本地存档路径，显示在编辑器底栏 / local archive path shown in the editor footer.
    var storePath: String { storeURL.path }

    /// 立即写盘；窗口关闭或退出时调用，避免丢掉防抖窗口里的最后几个按键。
    /// Write immediately; called on window close or quit so the debounce window cannot lose the last keys.
    func saveNow() {
        saveTask?.cancel()
        try? Self.write(document, to: storeURL)
    }

    /* ---- 预览 / Preview ---- */

    /// 安排一次预览；快速连续编辑会取消前一次。
    /// Schedule a preview; rapid edits cancel the previous one.
    func schedulePreview() {
        previewTask?.cancel()
        isRenderingPreview = true
        let output = outputDocument()
        let monochrome = useMono1bpp
        previewTask = Task { [weak self] in
            // 60 ms 防抖，打字时只在停顿时真正渲染。
            // 60 ms debounce so typing renders once it pauses.
            try? await Task.sleep(nanoseconds: 60_000_000)
            guard !Task.isCancelled else { return }
            let result = await Task.detached(priority: .userInitiated) {
                Result { try DashboardRenderer().renderImage(output, monochrome: monochrome) }
            }.value
            guard !Task.isCancelled else { return }
            switch result {
            case .success(let image):
                self?.previewImage = NSImage(
                    cgImage: image,
                    size: NSSize(width: image.width, height: image.height)
                )
                self?.previewError = nil
            case .failure(let error):
                self?.previewImage = nil
                self?.previewError = Self.describe(error)
            }
            self?.isRenderingPreview = false
        }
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

    /* ---- 编辑操作 / Editing ---- */

    /// 添加一个空区块 / append an empty block.
    func addBlock(_ kind: DashboardDocument.Kind) {
        var block = DashboardDocument.Block(type: kind.rawValue)
        switch kind {
        case .list:
            block.items = [DashboardDocument.Item(text: "新任务")]
        case .cards:
            block.items = [DashboardDocument.Item(text: "新卡片")]
        case .text:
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

    /// 300 ms 防抖保存，避免每个按键都写盘。
    /// Debounce saves by 300 ms so typing does not hit the disk on every key.
    private func scheduleSave() {
        saveTask?.cancel()
        let snapshot = document
        let url = storeURL
        saveTask = Task {
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard !Task.isCancelled else { return }
            try? Self.write(snapshot, to: url)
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

    private static func load(from url: URL) -> DashboardDocument? {
        guard let data = try? Data(contentsOf: url),
              var document = try? DashboardDocument.decode(data) else {
            return nil
        }
        normalize(&document)
        return document
    }

    /// 把未知或单数类型统一成编辑器能显示的三类。
    /// Coerce unknown or singular block types into the three the editor offers.
    private static func normalize(_ document: inout DashboardDocument) {
        for index in document.blocks.indices {
            switch document.blocks[index].type.lowercased() {
            case "text", "list":
                document.blocks[index].type = document.blocks[index].type.lowercased()
            case "cards", "card":
                document.blocks[index].type = DashboardDocument.Kind.cards.rawValue
            default:
                document.blocks[index].type = DashboardDocument.Kind.text.rawValue
            }
        }
    }

    private static func defaultStoreURL() -> URL {
        let base = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first ?? FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support")
        return base.appendingPathComponent("ReadPico/\(storeName)")
    }

    /// 第一次打开时的示例，直接可编辑 / the first-run sample, ready to edit.
    static func sampleDocument() -> DashboardDocument {
        DashboardDocument(
            title: "今日安排",
            subtitle: "在左侧编辑，右侧实时预览",
            footer: "任务看板",
            blocks: [
                DashboardDocument.Block(
                    type: DashboardDocument.Kind.text.rawValue,
                    heading: "提醒",
                    body: "勾选任务、添加卡片，右侧会按设备尺寸实时更新。点「1:1」查看原始像素。"
                ),
                DashboardDocument.Block(
                    type: DashboardDocument.Kind.list.rawValue,
                    heading: "今天",
                    items: [
                        DashboardDocument.Item(text: "勾选完成的任务"),
                        DashboardDocument.Item(text: "添加自己的任务", detail: "右侧说明"),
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
