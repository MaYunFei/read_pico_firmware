/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：有声书播放器窗口。章节列表、封面、句预览、进度条、播放控制与设备同步
 * 状态都在这一层；网络、音频与配对逻辑在 AudiobookPlayerModel 与 ReadPicoKit。
 *
 * English: Audiobook player window. Chapter list, cover, sentence preview, progress,
 * transport and device status live here; networking, audio and pairing belong to
 * AudiobookPlayerModel and ReadPicoKit.
 *
 * 冻结：视图不自己发请求、不自己算句子；只呈现模型状态并转发用户动作。
 * Frozen: The view sends no requests and computes no sentences; it renders model state and forwards actions.
 */

import AppKit
import ReadPicoKit
import SwiftUI
import UniformTypeIdentifiers

struct AudiobookPlayerView: View {
    @ObservedObject var model: AudiobookPlayerModel
    @State private var isDropTargeted = false

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            HStack(spacing: 0) {
                chapterList
                    .frame(width: 260)
                Divider()
                playerPane
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            Divider()
            deviceBar
        }
        .frame(minWidth: 880, minHeight: 560)
        .overlay(dropOverlay)
        .onDrop(of: [UTType.fileURL.identifier], isTargeted: $isDropTargeted) { providers in
            acceptDrop(providers)
        }
        // 播放器归 App 所有，关掉这个辅助窗口不打断主阅读器里的播放。
        // The player belongs to the app; closing this secondary window must not stop the main reader.
    }

    /* ---- 顶部 / Header ---- */

    private var header: some View {
        HStack(alignment: .center, spacing: 14) {
            cover
            VStack(alignment: .leading, spacing: 3) {
                Text(model.bookTitle.isEmpty ? "未打开书籍" : model.bookTitle)
                    .font(.title2.weight(.semibold))
                    .lineLimit(1)
                if !model.author.isEmpty {
                    Text(model.author)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                if !model.currentChapterTitle.isEmpty {
                    Text(model.currentChapterTitle)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 6) {
                HStack(spacing: 8) {
                    Button("打开 .readerbook…") { chooseBook() }
                    if model.recentBookURL != nil {
                        Button("继续上次") { model.openRecent() }
                            .help("打开最近一次播放的 .readerbook")
                    }
                }
                if let message = model.lastError {
                    Text(message)
                        .font(.caption)
                        .foregroundStyle(.orange)
                        .lineLimit(2)
                        .frame(maxWidth: 360, alignment: .trailing)
                }
            }
        }
        .padding(14)
    }

    @ViewBuilder
    private var cover: some View {
        if let image = model.coverImage {
            Image(nsImage: image)
                .resizable()
                .interpolation(.high)
                .aspectRatio(contentMode: .fill)
                .frame(width: 72, height: 96)
                .clipShape(RoundedRectangle(cornerRadius: 6))
                .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.secondary.opacity(0.25)))
        } else {
            RoundedRectangle(cornerRadius: 6)
                .fill(Color.secondary.opacity(0.12))
                .frame(width: 72, height: 96)
                .overlay(
                    Image(systemName: "headphones")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                )
        }
    }

    /* ---- 章节列表 / Chapter list ---- */

    private var chapterList: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("章节")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 12)
                .padding(.top, 10)
            if model.chapters.isEmpty {
                Text("打开 .readerbook 后\n在这里选择章节")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 12)
                    .padding(.top, 6)
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(model.chapters.enumerated()), id: \.element.id) { index, row in
                            chapterRow(index: index, row: row)
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.bottom, 8)
                }
            }
        }
        .background(Color(nsColor: .controlBackgroundColor))
    }

    private func chapterRow(index: Int, row: AudiobookPlayerModel.ChapterRow) -> some View {
        Button {
            model.selectChapter(index: index)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("\(row.index)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .frame(width: 28, alignment: .trailing)
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.title.isEmpty ? row.id : row.title)
                        .font(.callout)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Text(row.durationText)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                if index == model.currentChapterIndex {
                    Image(systemName: "speaker.wave.2.fill")
                        .font(.caption)
                        .foregroundStyle(.tint)
                }
            }
            .padding(.vertical, 6)
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(index == model.currentChapterIndex
                          ? Color.accentColor.opacity(0.14) : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /* ---- 播放区 / Player pane ---- */

    private var playerPane: some View {
        VStack(alignment: .leading, spacing: 14) {
            sentenceCard
            progressBar
            transport
            Spacer(minLength: 0)
            if !model.isConnected {
                Text("提示：先在「虚拟小纸屏」或真机打开听书页，再连接；设备不在听书页时章节上传会失败并自动重试。")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(18)
    }

    private var sentenceCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(model.sentenceCount > 0
                     ? "第 \(model.currentSentence + 1) / \(model.sentenceCount) 句"
                     : "当前句")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                if model.isPlaying {
                    Label("播放中", systemImage: "waveform")
                        .font(.caption2)
                        .foregroundStyle(.tint)
                }
            }
            ScrollView {
                Text(model.currentSentenceText.isEmpty
                     ? (model.loadState == .ready ? "（这一句没有文字）" : "打开一本有声书开始播放")
                     : model.currentSentenceText)
                    .font(.title3)
                    .lineSpacing(5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .frame(minHeight: 96, maxHeight: 190)
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(Color(nsColor: .textBackgroundColor))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.secondary.opacity(0.2))
        )
    }

    private var progressBar: some View {
        AudiobookProgressBar(progress: model.progress, model: model)
    }

    private var transport: some View {
        HStack(spacing: 12) {
            Button { model.previousChapter() } label: {
                Image(systemName: "backward.end.fill")
            }
            .help("上一章")
            Button { model.previousSentence() } label: {
                Image(systemName: "backward.frame.fill")
            }
            .help("上一句")
            Button { model.togglePlay() } label: {
                Image(systemName: model.isPlaying ? "pause.circle.fill" : "play.circle.fill")
                    .font(.system(size: 38))
            }
            .buttonStyle(.plain)
            .help(model.isPlaying ? "暂停" : "播放")
            .disabled(model.loadState != .ready)
            Button { model.nextSentence() } label: {
                Image(systemName: "forward.frame.fill")
            }
            .help("下一句")
            Button { model.nextChapter() } label: {
                Image(systemName: "forward.end.fill")
            }
            .help("下一章")

            Spacer()

            Toggle("自动连播", isOn: $model.autoAdvance)
                .toggleStyle(.checkbox)
                .font(.caption)

            Menu {
                ForEach(AudiobookPlayerModel.rates, id: \.self) { value in
                    Button(Self.rateText(value)) { model.setRate(value) }
                }
            } label: {
                Text(Self.rateText(model.rate))
                    .font(.callout.monospacedDigit())
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .help("播放倍速")
        }
    }

    /* ---- 设备栏 / Device bar ---- */

    private var deviceBar: some View {
        VStack(spacing: 6) {
            HStack(spacing: 8) {
                Circle()
                    .fill(connectionColor)
                    .frame(width: 8, height: 8)
                Text(deviceLabel)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer()
                TextField("readpico.local 或 127.0.0.1:8080", text: $model.host)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 240)
                Button("主面板地址") { model.useMainPanelHost() }
                    .font(.caption)
                    .help("复制画布面板里当前选择的设备地址")
                Button("虚拟屏") {
                    model.useVirtualScreenHost()
                    model.connectDevice()
                }
                .font(.caption)
                .help("连接本机 127.0.0.1:8080 的虚拟小纸屏")
                Button(model.isConnected ? "重连" : "连接") {
                    if model.isConnected {
                        model.reconnectDevice()
                    } else {
                        model.connectDevice()
                    }
                }
                .font(.caption)
            }
            HStack {
                Text(model.connectionText)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                Spacer()
                Button("停止并断开") { model.shutdown() }
                    .font(.caption2)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private var connectionColor: Color {
        switch model.connection {
        case .connected: return .green
        case .connecting, .reconnecting: return .orange
        case .idle, .disconnected: return .gray
        }
    }

    private var deviceLabel: String {
        if model.host.contains("127.0.0.1") || model.host.contains("localhost") {
            return "本地虚拟小纸屏"
        }
        return model.isConnected ? "设备已连接" : "设备"
    }

    /* ---- 拖拽 / Drop ---- */

    @ViewBuilder
    private var dropOverlay: some View {
        if isDropTargeted {
            RoundedRectangle(cornerRadius: 8)
                .strokeBorder(Color.accentColor, style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
                .padding(6)
                .allowsHitTesting(false)
                .overlay(
                    Text("松手打开 .readerbook")
                        .font(.callout)
                        .foregroundStyle(Color.accentColor)
                        .allowsHitTesting(false)
                )
        }
    }

    private func acceptDrop(_ providers: [NSItemProvider]) -> Bool {
        guard let provider = providers.first else { return false }
        _ = provider.loadObject(ofClass: URL.self) { url, _ in
            guard let url, url.pathExtension.lowercased() == "readerbook" else { return }
            Task { @MainActor in model.open(url: url) }
        }
        return true
    }

    /* ---- 文件选择 / Picking ---- */

    private func chooseBook() {
        // 无 Dock 图标时必须先激活，否则对话框会落在别的 App 后面。
        // Without a Dock icon the app must activate first or the dialog opens behind other apps.
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [UTType(filenameExtension: "readerbook") ?? .data]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.message = "选择 .readerbook 有声书"
        panel.prompt = "打开"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        model.open(url: url)
    }

    /* ---- 文本 / Text ---- */

    private static func rateText(_ value: Double) -> String {
        if abs(value.rounded() - value) < 0.001 {
            return String(format: "%.0f×", value)
        }
        return String(format: "%.2f×", value)
    }
}

/* ---- 进度条 / Progress bar ---- */

/// 只订阅高频播放进度的进度条；时间刷新不会让播放器窗口其余部分重绘。
/// A progress bar that observes only high-frequency playback progress, so a tick never redraws the rest of the player window.
private struct AudiobookProgressBar: View {
    @ObservedObject var progress: AudiobookPlaybackProgress
    let model: AudiobookPlayerModel

    @State private var scrubSeconds: Double?

    var body: some View {
        VStack(spacing: 4) {
            Slider(
                value: Binding(
                    get: { scrubSeconds ?? Double(progress.currentTimeMs) / 1000 },
                    set: { scrubSeconds = $0 }
                ),
                in: 0...max(1, Double(progress.durationMs) / 1000),
                onEditingChanged: { editing in
                    if !editing, let value = scrubSeconds {
                        model.seek(toMs: Int((value * 1000).rounded()))
                        scrubSeconds = nil
                    }
                }
            )
            .disabled(progress.durationMs <= 0)
            HStack {
                Text(Self.timeText(elapsedMs))
                Spacer()
                Text(Self.timeText(progress.durationMs))
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
        }
    }

    private var elapsedMs: Int {
        Int(((scrubSeconds ?? Double(progress.currentTimeMs) / 1000) * 1000).rounded())
    }

    private static func timeText(_ milliseconds: Int) -> String {
        let total = max(0, milliseconds) / 1000
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let seconds = total % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, seconds)
        }
        return String(format: "%d:%02d", minutes, seconds)
    }
}
