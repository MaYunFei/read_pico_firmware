/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：沉浸式阅读器。Mac 左侧可折叠目录，iOS 用目录 sheet；中间按主题排版整章
 * 正文（段落内逐句点击、当前朗读句整句高亮、自动跟随滚动），底部迷你播放条带倍速、
 * 进度与「投屏到小纸 Pico」设备面板。主题、字号、行距与目录状态都持久化。
 *
 * English: The immersive reader: a collapsible table of contents on the Mac and a
 * TOC sheet on iOS; the whole chapter typeset by theme in the middle (per-sentence
 * tap, the spoken sentence highlighted, auto-follow scrolling), and a mini player
 * bar with rate, progress and a cast panel for the device. Theme, size, line
 * spacing and the TOC state persist.
 *
 * 冻结：视图不解析 .readerbook、不算句号；排版与朗读位置只读模型。
 * Frozen: The view neither parses packages nor computes sentence indices; layout and playback position read model state only.
 */

import ReadPicoKit
import SwiftUI

#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

/* ---- 主题 / Themes ---- */

enum ReaderTheme: String, CaseIterable, Identifiable {
    case white
    case paper
    case night

    var id: String { rawValue }

    var title: String {
        switch self {
        case .white: return "纯白"
        case .paper: return "暖纸"
        case .night: return "夜间"
        }
    }

    var background: Color {
        switch self {
        case .white: return Color(red: 1.0, green: 1.0, blue: 1.0)
        case .paper: return Color(red: 0.961, green: 0.929, blue: 0.851)
        case .night: return Color(red: 0.086, green: 0.094, blue: 0.110)
        }
    }

    var card: Color {
        switch self {
        case .white: return Color(red: 0.973, green: 0.973, blue: 0.976)
        case .paper: return Color(red: 0.988, green: 0.973, blue: 0.929)
        case .night: return Color(red: 0.118, green: 0.129, blue: 0.149)
        }
    }

    var foreground: Color {
        switch self {
        case .white: return Color(red: 0.118, green: 0.118, blue: 0.129)
        case .paper: return Color(red: 0.227, green: 0.192, blue: 0.149)
        case .night: return Color(red: 0.847, green: 0.863, blue: 0.890)
        }
    }

    var secondary: Color {
        switch self {
        case .white: return Color(red: 0.420, green: 0.435, blue: 0.447)
        case .paper: return Color(red: 0.451, green: 0.400, blue: 0.325)
        case .night: return Color(red: 0.541, green: 0.565, blue: 0.600)
        }
    }

    var highlight: Color {
        switch self {
        case .white: return Color(red: 0.839, green: 0.902, blue: 1.0)
        case .paper: return Color(red: 0.949, green: 0.851, blue: 0.659)
        case .night: return Color(red: 0.200, green: 0.255, blue: 0.361)
        }
    }

    var divider: Color {
        switch self {
        case .white, .paper: return Color.black.opacity(0.10)
        case .night: return Color.white.opacity(0.10)
        }
    }

    var colorScheme: ColorScheme { self == .night ? .dark : .light }
}

/* ---- 阅读器 / Reader ---- */

struct ReaderView: View {
    @ObservedObject var player: AudiobookPlayerModel
    @ObservedObject var library: LibraryModel
    @ObservedObject var canvas: CanvasUploadModel
    #if os(macOS)
    @Environment(\.openWindow) private var openWindow
    #endif

    @AppStorage("reader.theme") private var themeRaw = ReaderTheme.paper.rawValue
    @AppStorage("reader.fontSize") private var fontSize = 19.0
    @AppStorage("reader.lineSpacing") private var lineSpacing = 7.0
    @AppStorage("reader.tocExpanded") private var tocExpanded = true

    @State private var followEnabled = true
    /// iOS 的目录 sheet；Mac 用左侧栏。/ the iOS TOC sheet; the Mac uses the left column.
    @State private var showsTableOfContents = false
    @StateObject private var wheel = ReaderScrollWheelMonitor()

    #if os(iOS)
    /// iOS 沉浸态：正文常驻，工具栏按需呼出。
    /// iOS immersive state: the body stays visible and the toolbar appears on demand.
    @State private var showsToolbar = false
    @State private var activeSheet: ReaderIOSSheet?
    #endif

    @Environment(\.dismiss) private var dismiss

    private var theme: ReaderTheme { ReaderTheme(rawValue: themeRaw) ?? .paper }

    var body: some View {
        #if os(macOS)
        macBody
        #else
        iOSBody
        #endif
    }

    /* ---- Mac 布局 / Mac layout ---- */

    #if os(macOS)
    private var macBody: some View {
        VStack(spacing: 0) {
            topBar
            Divider().overlay(theme.divider)
            HStack(spacing: 0) {
                if tocExpanded, player.chapterViewModel != nil {
                    ReaderTableOfContents(player: player, theme: theme) { index in
                        followEnabled = true
                        player.selectChapter(index: index, autoplay: player.isPlaying)
                    }
                    .frame(width: 250)
                    Divider().overlay(theme.divider)
                }
                readerBody
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            Divider().overlay(theme.divider)
            ReaderMiniPlayerBar(
                player: player,
                canvas: canvas,
                theme: theme,
                openVirtualScreen: openVirtualScreenAction
            )
        }
        .background(theme.background)
        .environment(\.colorScheme, theme.colorScheme)
        .sheet(isPresented: $showsTableOfContents) {
            ReaderTableOfContents(player: player, theme: theme) { index in
                followEnabled = true
                player.selectChapter(index: index, autoplay: player.isPlaying)
                showsTableOfContents = false
            }
            .frame(minWidth: 260, minHeight: 420)
        }
        .onAppear { wheel.start() }
        .onDisappear { wheel.stop() }
        .onChange(of: wheel.userScrolled) { _ in
            // 用户自己滚屏时先别抢回来；点句、切章或点提示再恢复。
            // Pause auto-follow after a user scroll; tapping a sentence, changing chapter or the pill resumes it.
            if player.isPlaying { followEnabled = false }
        }
        .onChange(of: player.bookURL) { _ in followEnabled = true }
    }
    #endif

    /* ---- iOS 布局 / iOS layout ---- */

    #if os(iOS)
    /// 沉浸阅读：顶部一行眉题 + 连续正文 + 悬浮迷你胶囊；轻点空白呼出工具栏。
    /// Immersive reading: a one-line eyebrow, continuous body and a floating mini capsule; tapping blank space opens the toolbar.
    private var iOSBody: some View {
        VStack(spacing: 0) {
            if showsToolbar {
                iOSTopBar
                Divider().overlay(theme.divider)
            } else {
                iOSEyebrow
            }
            iOSReader
            if showsToolbar {
                iOSToolbar
            }
        }
        .background(theme.background)
        .environment(\.colorScheme, theme.colorScheme)
        .overlay(alignment: .bottom) {
            if !showsToolbar, player.chapterViewModel != nil {
                miniCapsule
                    .padding(.bottom, 14)
                    .transition(.opacity)
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .navigationBarBackButtonHidden(true)
        .sheet(item: $activeSheet) { sheet in
            iosSheetContent(sheet)
        }
        .onChange(of: player.bookURL) { _ in followEnabled = true }
    }

    @ViewBuilder
    private func iosSheetContent(_ sheet: ReaderIOSSheet) -> some View {
        switch sheet {
        case .toc:
            ReaderTableOfContents(player: player, theme: theme) { index in
                followEnabled = true
                player.selectChapter(index: index, autoplay: player.isPlaying)
                activeSheet = nil
            }
            .frame(minWidth: 260, minHeight: 420)
            .presentationDetents([.medium, .large])
        case .typeSettings:
            ReaderTypeSettingsPanel(
                player: player,
                themeRaw: $themeRaw,
                fontSize: $fontSize,
                lineSpacing: $lineSpacing
            )
            .presentationDetents([.height(480)])
            .presentationDragIndicator(.visible)
        case .cast:
            ReaderCastPanel(
                player: player,
                canvas: canvas,
                openVirtualScreen: openVirtualScreenAction
            )
            .presentationDetents([.medium, .large])
        }
    }

    /// 极轻的眉题：左章名，右本章进度；整行轻点也能呼出工具栏。
    /// The light eyebrow: chapter on the left, chapter progress on the right; tapping the line opens the toolbar too.
    private var iOSEyebrow: some View {
        HStack(spacing: 10) {
            Text(iOSEyebrowTitle)
                .font(.caption2)
                .foregroundStyle(theme.secondary)
                .lineLimit(1)
            Spacer(minLength: 8)
            ReaderProgressPercentLabel(progress: player.progress, theme: theme)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 7)
        .background(theme.background)
        .contentShape(Rectangle())
        .onTapGesture { toggleToolbar() }
    }

    private var iOSEyebrowTitle: String {
        if !player.currentChapterTitle.isEmpty { return player.currentChapterTitle }
        return player.bookTitle.isEmpty ? "未打开书籍" : player.bookTitle
    }

    /// 工具栏顶栏：返回书架、书名与投屏状态。
    /// Toolbar top bar: back to the shelf, the book title and the cast state.
    private var iOSTopBar: some View {
        ZStack {
            Text(player.bookTitle.isEmpty ? "未打开书籍" : player.bookTitle)
                .font(.callout.weight(.semibold))
                .foregroundStyle(theme.foreground)
                .lineLimit(1)
                .padding(.horizontal, 96)
            HStack(spacing: 12) {
                Button {
                    dismiss()
                } label: {
                    Label("书架", systemImage: "chevron.left")
                        .font(.callout)
                }
                .buttonStyle(.plain)
                .foregroundStyle(theme.foreground)
                Spacer(minLength: 0)
                Button {
                    activeSheet = .cast
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: player.isConnected
                              ? "airplayaudio.circle.fill" : "airplayaudio")
                        Text(player.isConnected ? "已投屏" : "投屏")
                    }
                    .font(.caption)
                    .foregroundStyle(theme.foreground)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        Capsule().fill(player.isConnected
                                       ? Color.accentColor.opacity(0.16)
                                       : Color.primary.opacity(0.06))
                    )
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(theme.card)
    }

    /// 工具栏底栏：传输控制、进度条与五个快捷入口。
    /// Toolbar bottom bar: transport, progress and five shortcuts.
    private var iOSToolbar: some View {
        VStack(spacing: 10) {
            HStack(spacing: 26) {
                Button { player.previousSentence() } label: {
                    Image(systemName: "backward.end.fill")
                        .font(.system(size: 20))
                }
                Button { player.togglePlay() } label: {
                    Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                        .font(.system(size: 22, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 58, height: 58)
                        .background(Circle().fill(Color.accentColor))
                }
                Button { player.nextSentence() } label: {
                    Image(systemName: "forward.end.fill")
                        .font(.system(size: 20))
                }
                Spacer(minLength: 8)
                rateCapsule
            }
            .buttonStyle(.plain)
            .foregroundStyle(theme.foreground)
            .disabled(player.loadState != .ready)

            ReaderProgressSlider(progress: player.progress, player: player, theme: theme)

            HStack(spacing: 6) {
                quickButton("目录", systemImage: "list.bullet") {
                    activeSheet = .toc
                }
                quickButton("Aa 排版", systemImage: "textformat.size") {
                    activeSheet = .typeSettings
                }
                quickRateMenu
                quickButton("投屏", systemImage: "airplayaudio") {
                    activeSheet = .cast
                }
                quickButton("收起", systemImage: "chevron.down") {
                    withAnimation(.easeInOut(duration: 0.2)) { showsToolbar = false }
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 12)
        .padding(.bottom, 10)
        .background(theme.card)
        .overlay(alignment: .top) { Divider().overlay(theme.divider) }
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }

    /// 显眼的倍速胶囊；播放中随时可调。
    /// A prominent rate capsule; adjustable while playing.
    private var rateCapsule: some View {
        Menu {
            ForEach(AudiobookPlayerModel.rates, id: \.self) { value in
                Button(ReaderView.rateText(value)) { player.setRate(value) }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "speedometer")
                    .font(.caption2)
                Text("\(ReaderView.rateText(player.rate)) 倍速")
                    .font(.footnote.weight(.semibold))
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Capsule().fill(Color.accentColor))
        }
        .platformHelp("播放倍速")
        .disabled(player.loadState != .ready)
    }

    private func quickButton(_ title: String, systemImage: String,
                             action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 4) {
                Image(systemName: systemImage)
                    .font(.system(size: 17))
                Text(title)
                    .font(.caption2)
            }
            .foregroundStyle(theme.foreground)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var quickRateMenu: some View {
        Menu {
            ForEach(AudiobookPlayerModel.rates, id: \.self) { value in
                Button(ReaderView.rateText(value)) { player.setRate(value) }
            }
        } label: {
            VStack(spacing: 4) {
                Image(systemName: "speedometer")
                    .font(.system(size: 17))
                Text("倍速 \(ReaderView.rateText(player.rate))")
                    .font(.caption2)
            }
            .foregroundStyle(theme.foreground)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .disabled(player.loadState != .ready)
    }

    /// 沉浸态的迷你胶囊：显示播放状态与倍速，轻点呼出工具栏。
    /// The immersive mini capsule: play state and rate; tapping it opens the toolbar.
    private var miniCapsule: some View {
        Button { toggleToolbar() } label: {
            HStack(spacing: 6) {
                Image(systemName: player.isPlaying ? "waveform" : "pause.fill")
                    .font(.caption2)
                Text(player.isPlaying ? "朗读中" : "已暂停")
                Text("· \(ReaderView.rateText(player.rate))")
                    .monospacedDigit()
            }
            .font(.caption.weight(.medium))
            .foregroundStyle(theme.foreground)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(.ultraThinMaterial, in: Capsule())
            .overlay(Capsule().stroke(theme.divider))
        }
        .buttonStyle(.plain)
        .platformHelp("呼出阅读工具栏")
    }

    private func toggleToolbar() {
        withAnimation(.easeInOut(duration: 0.2)) { showsToolbar.toggle() }
    }

    /// 连续正文：段落为子视图，自动跟随按段落定位。
    /// Continuous body: paragraphs are the subviews, and auto-follow targets paragraphs.
    @ViewBuilder
    private var iOSReader: some View {
        if let model = player.chapterViewModel {
            ScrollViewReader { proxy in
                ZStack(alignment: .bottomTrailing) {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 16) {
                            chapterHeader(model)
                                .id("chapter-top")
                            ForEach(model.blocks) { block in
                                iOSBlockView(block, model: model)
                                    .id(block.id)
                            }
                            Text("本章完")
                                .font(.caption)
                                .foregroundStyle(theme.secondary)
                                .frame(maxWidth: .infinity)
                                .padding(.top, 24)
                                .padding(.bottom, 12)
                        }
                        .frame(maxWidth: 680, alignment: .leading)
                        .padding(.horizontal, 22)
                        .padding(.top, 10)
                        .padding(.bottom, 96)
                        .frame(maxWidth: .infinity)
                        .background(blankTapLayer)
                    }
                    .simultaneousGesture(
                        // 手指一滚就暂停自动跟随；点句、切章或点提示再恢复。
                        // A drag pauses auto-follow; tapping a sentence, changing chapter or the hint resumes it.
                        DragGesture(minimumDistance: 12).onChanged { _ in
                            // 只在确实要暂停跟随时写一次，避免拖动全程反复触发状态刷新。
                            // Write only when following actually needs pausing, so the whole drag does not keep invalidating state.
                            if followEnabled, player.isPlaying { followEnabled = false }
                        }
                    )
                    .onChange(of: player.currentSentence) { _ in
                        scrollToParagraph(proxy, animated: true)
                    }
                    .onChange(of: player.currentChapterIndex) { _ in
                        followEnabled = true
                        withAnimation(.easeInOut(duration: 0.25)) {
                            proxy.scrollTo("chapter-top", anchor: .top)
                        }
                    }
                    .onAppear { scrollToParagraph(proxy, animated: false) }

                    if !followEnabled, player.isPlaying {
                        followPill(proxy)
                            .padding(.trailing, 20)
                            .padding(.bottom, 76)
                            .transition(.opacity)
                    }
                }
            }
            .background(theme.background)
        } else {
            emptyState
        }
    }

    /// 轻点正文空白处切换「沉浸态 / 工具栏态」；正文文字自己消费点句手势。
    /// Tapping blank body space toggles immersive/toolbar; sentence text consumes its own tap.
    private var blankTapLayer: some View {
        Color.clear
            .contentShape(Rectangle())
            .onTapGesture { toggleToolbar() }
    }

    @ViewBuilder
    private func iOSBlockView(_ block: ReaderbookChapterBlock,
                              model: ReaderbookChapterViewModel) -> some View {
        switch block {
        case .paragraph(let paragraph):
            if paragraph.isHeading {
                Text(paragraph.sentences.map(\.text).joined())
                    .font(.system(size: fontSize + 3, weight: .semibold))
                    .foregroundStyle(theme.foreground)
                    .padding(.top, 4)
                    .onTapGesture { toggleToolbar() }
            } else {
                ReaderParagraphTextView(
                    chapterID: model.chapterID,
                    paragraph: paragraph,
                    fontSize: CGFloat(fontSize),
                    lineSpacing: CGFloat(lineSpacing),
                    foreground: theme.foreground,
                    highlight: theme.highlight,
                    currentSentenceID: highlightedSentenceID(in: paragraph, model: model),
                    tapSentence: { seek(to: $0) },
                    tapBlank: { toggleToolbar() }
                )
            }
        case .image(let image):
            if let data = image.data, let picture = PlatformImage(data: data) {
                Image(platformImage: picture)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFit()
                    .frame(maxWidth: .infinity)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8)
                            .stroke(theme.divider)
                    )
                    .padding(.vertical, 6)
                    .onTapGesture { toggleToolbar() }
            }
        }
    }

    private func highlightedSentenceID(in paragraph: ReaderbookParagraphView,
                                       model: ReaderbookChapterViewModel) -> String? {
        guard model.chapterID == player.chapterViewModel?.chapterID else { return nil }
        return paragraph.sentences.first { $0.deviceIndex == player.currentSentence }?.id
    }

    private func scrollToParagraph(_ proxy: ScrollViewProxy, animated: Bool,
                                   force: Bool = false) {
        guard force || followEnabled,
              let model = player.chapterViewModel,
              let id = currentParagraphID(model) else { return }
        let action = { proxy.scrollTo(id, anchor: .center) }
        if animated {
            withAnimation(.easeInOut(duration: 0.35), action)
        } else {
            action()
        }
    }

    private func currentParagraphID(_ model: ReaderbookChapterViewModel) -> String? {
        for block in model.blocks {
            if case .paragraph(let paragraph) = block,
               paragraph.sentences.contains(where: { $0.deviceIndex == player.currentSentence }) {
                return block.id
            }
        }
        return nil
    }
    #endif

    /* ---- Mac 顶栏 / Mac top bar ---- */

    #if os(macOS)
    private var topBar: some View {
        HStack(spacing: 14) {
            tocButton
            titleBlock
            Spacer(minLength: 12)
            themePicker
                .frame(width: 190)
            fontControls
            lineSpacingMenu
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .background(theme.card)
    }
    #endif

    private var tocButton: some View {
        Button {
            #if os(macOS)
            tocExpanded.toggle()
            #else
            activeSheet = .toc
            #endif
        } label: {
            Image(systemName: "sidebar.left")
        }
        .buttonStyle(.borderless)
        .platformHelp(tocExpanded ? "收起目录" : "展开目录")
        .disabled(player.chapterViewModel == nil)
    }

    private var titleBlock: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(player.bookTitle.isEmpty ? "未打开书籍" : player.bookTitle)
                .font(.headline)
                .foregroundStyle(theme.foreground)
                .lineLimit(1)
            if !player.currentChapterTitle.isEmpty {
                Text(player.currentChapterTitle)
                    .font(.caption)
                    .foregroundStyle(theme.secondary)
                    .lineLimit(1)
            }
        }
    }

    private var themePicker: some View {
        Picker("主题", selection: $themeRaw) {
            ForEach(ReaderTheme.allCases) { theme in
                Text(theme.title).tag(theme.rawValue)
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .platformHelp("阅读主题")
    }

    private var fontControls: some View {
        HStack(spacing: 4) {
            Button {
                fontSize = max(14, fontSize - 1)
            } label: {
                Image(systemName: "textformat.size.smaller")
            }
            .buttonStyle(.borderless)
            .platformHelp("缩小字号")
            Text("\(Int(fontSize))")
                .font(.caption.monospacedDigit())
                .foregroundStyle(theme.secondary)
                .frame(width: 22)
            Button {
                fontSize = min(32, fontSize + 1)
            } label: {
                Image(systemName: "textformat.size.larger")
            }
            .buttonStyle(.borderless)
            .platformHelp("放大字号")
        }
        .disabled(player.chapterViewModel == nil)
    }

    private var lineSpacingMenu: some View {
        Menu {
            Button("紧凑") { lineSpacing = 2 }
            Button("标准") { lineSpacing = 7 }
            Button("宽松") { lineSpacing = 13 }
        } label: {
            Label("行距", systemImage: "text.alignleft")
        }
        .platformBorderlessMenu()
        .platformHelp("行距")
        .disabled(player.chapterViewModel == nil)
    }

    /* ---- 正文 / Body ---- */

    @ViewBuilder
    private var readerBody: some View {
        if let model = player.chapterViewModel {
            ScrollViewReader { proxy in
                ZStack(alignment: .bottomTrailing) {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 18) {
                            chapterHeader(model)
                                .id("chapter-top")
                            ForEach(model.blocks) { block in
                                blockView(block, model: model)
                            }
                            Text("本章完")
                                .font(.caption)
                                .foregroundStyle(theme.secondary)
                                .frame(maxWidth: .infinity)
                                .padding(.top, 28)
                                .padding(.bottom, 12)
                        }
                        .frame(maxWidth: 680, alignment: .leading)
                        .padding(.horizontal, 44)
                        .padding(.vertical, 34)
                        .frame(maxWidth: .infinity)
                    }
                    .onChange(of: player.currentSentence) { _ in
                        scrollToCurrent(proxy, animated: true)
                    }
                    .onChange(of: player.currentChapterIndex) { _ in
                        followEnabled = true
                        withAnimation(.easeInOut(duration: 0.25)) {
                            proxy.scrollTo("chapter-top", anchor: .top)
                        }
                    }
                    .onAppear { scrollToCurrent(proxy, animated: false) }

                    if !followEnabled, player.isPlaying {
                        followPill(proxy)
                            .padding(.trailing, 26)
                            .padding(.bottom, 18)
                            .transition(.opacity)
                    }
                }
            }
            .background(theme.background)
        } else {
            emptyState
        }
    }

    private func chapterHeader(_ model: ReaderbookChapterViewModel) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(model.title.isEmpty ? player.currentChapterTitle : model.title)
                .font(.system(size: fontSize + 8, weight: .bold))
                .foregroundStyle(theme.foreground)
                .textSelection(.enabled)
            Text("第 \(model.chapterIndex) / \(model.chapterTotal) 章 · \(Self.durationText(model.durationMs))")
                .font(.caption)
                .foregroundStyle(theme.secondary)
        }
        .padding(.bottom, 6)
    }

    @ViewBuilder
    private func blockView(_ block: ReaderbookChapterBlock,
                           model: ReaderbookChapterViewModel) -> some View {
        switch block {
        case .paragraph(let paragraph):
            if paragraph.isHeading {
                Text(paragraph.sentences.map(\.text).joined())
                    .font(.system(size: fontSize + 4, weight: .semibold))
                    .foregroundStyle(theme.foreground)
                    .textSelection(.enabled)
                    .padding(.top, 6)
            } else {
                ReaderSentenceFlowLayout(lineSpacing: lineSpacing) {
                    ForEach(decorated(paragraph.sentences)) { item in
                        sentenceView(item, model: model)
                    }
                }
            }
        case .image(let image):
            if let data = image.data, let picture = PlatformImage(data: data) {
                Image(platformImage: picture)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFit()
                    .frame(maxWidth: .infinity)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8)
                            .stroke(theme.divider)
                    )
                    .padding(.vertical, 6)
            }
        }
    }

    private func sentenceView(_ item: DecoratedSentence,
                              model: ReaderbookChapterViewModel) -> some View {
        let sentence = item.sentence
        let isCurrent = sentence.deviceIndex != nil
            && sentence.deviceIndex == player.currentSentence
            && model.chapterID == player.chapterViewModel?.chapterID
        let text = item.leadingSpace ? Text(" ") + styledText(sentence) : styledText(sentence)
        return text
            .font(.system(size: fontSize))
            .foregroundStyle(theme.foreground)
            .lineSpacing(lineSpacing)
            .padding(.horizontal, 2)
            .padding(.vertical, 1)
            .background(
                RoundedRectangle(cornerRadius: 4)
                    .fill(isCurrent ? theme.highlight : Color.clear)
            )
            .contentShape(Rectangle())
            .textSelection(.enabled)
            // 选择文本会吞掉普通点击，用同时手势保住「点句跳转」。
            // Text selection swallows a plain click; a simultaneous gesture keeps tap-to-seek working.
            .simultaneousGesture(TapGesture().onEnded { seek(to: sentence) })
            .id(sentence.id)
    }

    private func followPill(_ proxy: ScrollViewProxy) -> some View {
        Button {
            followEnabled = true
            scrollToCurrent(proxy, animated: true, force: true)
        } label: {
            Label("回到当前朗读位置", systemImage: "scope")
                .font(.callout.weight(.medium))
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(.regularMaterial, in: Capsule())
                .overlay(Capsule().stroke(theme.divider))
        }
        .buttonStyle(.plain)
        .platformHelp("继续跟随朗读自动滚动")
    }

    private var emptyState: some View {
        VStack(spacing: 14) {
            Image(systemName: "book.closed")
                .font(.system(size: 54, weight: .light))
                .foregroundStyle(theme.secondary)
            Text("还没有打开书")
                .font(.title3.weight(.medium))
                .foregroundStyle(theme.foreground)
            Text("在左侧「书架」选一本书，或把 .readerbook 拖进书架。")
                .font(.callout)
                .foregroundStyle(theme.secondary)
            if let error = player.lastError {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.orange)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 420)
            }
            Button("刷新书架") { library.refresh() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.background)
    }

    /* ---- 动作 / Actions ---- */

    private func seek(to sentence: ReaderbookSentenceView) {
        guard let index = sentence.deviceIndex else { return }
        followEnabled = true
        player.seek(toSentenceIndex: index, autoplay: true)
    }

    private func scrollToCurrent(_ proxy: ScrollViewProxy, animated: Bool,
                                 force: Bool = false) {
        guard force || followEnabled else { return }
        #if os(iOS)
        // iOS 的 LazyVStack 只给段落设 id，句子 id 不能作滚动目标；滚到当前句所在段落。
        // The iOS LazyVStack ids paragraphs only, so a sentence id is not a scroll target; scroll to its paragraph.
        scrollToParagraph(proxy, animated: animated, force: force)
        #else
        guard let model = player.chapterViewModel,
              let sentence = model.sentences.first(where: {
                  $0.deviceIndex == player.currentSentence
              }) else { return }
        let action = { proxy.scrollTo(sentence.id, anchor: .center) }
        if animated {
            withAnimation(.easeInOut(duration: 0.35), action)
        } else {
            action()
        }
        #endif
    }

    /// 虚拟小纸屏只在 Mac 上存在；iOS 返回空动作。
    /// The virtual screen only exists on the Mac; iOS gets an empty action.
    private var openVirtualScreenAction: () -> Void {
        #if os(macOS)
        return {
            openWindow(id: "virtual-screen")
            NSApp.activate(ignoringOtherApps: true)
        }
        #else
        return {}
        #endif
    }

    /* ---- 文本 / Text ---- */

    /// 句子按 codepoint 偏移切段，粗体/斜体拼回一个 Text。/ Split by code-point offsets and rebuild one Text.
    private func styledText(_ sentence: ReaderbookSentenceView) -> Text {
        guard !sentence.spans.isEmpty else { return Text(sentence.text) }
        let scalars = sentence.text.unicodeScalars
        let total = scalars.count
        func index(_ offset: Int) -> String.UnicodeScalarView.Index {
            scalars.index(scalars.startIndex, offsetBy: min(max(offset, 0), total))
        }
        var result = Text("")
        var cursor = 0
        for span in sentence.spans.sorted(by: { $0.start < $1.start }) {
            let start = min(max(span.start, 0), total)
            let end = min(max(span.end, start), total)
            if start > cursor {
                result = result + Text(String(scalars[index(cursor)..<index(start)]))
            }
            var segment = Text(String(scalars[index(start)..<index(end)]))
            if span.bold == true { segment = segment.bold() }
            if span.italic == true { segment = segment.italic() }
            result = result + segment
            cursor = max(cursor, end)
        }
        if cursor < total {
            result = result + Text(String(scalars[index(cursor)...]))
        }
        return result
    }

    /// 英文相邻句补一个空格，和 ListenChapterBuilder 的拼接规则一致。
    /// Add a space between adjacent English sentences, matching ListenChapterBuilder.
    private func decorated(_ sentences: [ReaderbookSentenceView]) -> [DecoratedSentence] {
        var result: [DecoratedSentence] = []
        result.reserveCapacity(sentences.count)
        var previous: ReaderbookSentenceView?
        for sentence in sentences {
            let space = Self.needsSpace(previous?.text, sentence.text)
            result.append(DecoratedSentence(sentence: sentence, leadingSpace: space))
            previous = sentence
        }
        return result
    }

    /// iOS 连续段落共用同一套拼接规则。/ The iOS continuous paragraph shares this joining rule.
    static func needsSpace(_ previous: String?, _ next: String) -> Bool {
        guard let last = previous?.last, let first = next.first else { return false }
        guard !last.isWhitespace, !first.isWhitespace else { return false }
        return asciiAlphanumeric(last) && asciiAlphanumeric(first)
    }

    private static func asciiAlphanumeric(_ character: Character) -> Bool {
        character.isASCII && (character.isLetter || character.isNumber)
    }

    static func rateText(_ value: Double) -> String {
        if abs(value.rounded() - value) < 0.001 {
            return String(format: "%.0f×", value)
        }
        return String(format: "%.2f×", value)
    }

    static func durationText(_ milliseconds: Int) -> String {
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

/* ---- 播放进度视图 / Playback progress views ---- */

/// 本章播放百分比；只订阅 `progress`，时间刷新不牵动阅读器根视图。
/// Chapter progress percent; it observes only `progress`, so ticks never touch the reader root.
private struct ReaderProgressPercentLabel: View {
    @ObservedObject var progress: AudiobookPlaybackProgress
    let theme: ReaderTheme

    var body: some View {
        Text(text)
            .font(.caption2.monospacedDigit())
            .foregroundStyle(theme.secondary)
    }

    private var text: String {
        guard progress.durationMs > 0 else { return "0%" }
        let fraction = min(max(Double(progress.currentTimeMs) / Double(progress.durationMs), 0), 1)
        return "\(Int((fraction * 100).rounded()))%"
    }
}

/// 进度条与两端时间；拖动中的临时值留在本视图，播放刷新只重绘这一小块。
/// The slider and its two time labels; the in-flight scrub value stays here, so ticks redraw only this block.
private struct ReaderProgressSlider: View {
    @ObservedObject var progress: AudiobookPlaybackProgress
    let player: AudiobookPlayerModel
    let theme: ReaderTheme
    var timeWidth: CGFloat = 44

    @State private var scrubSeconds: Double?

    var body: some View {
        HStack(spacing: 8) {
            Text(ReaderView.durationText(elapsedMs))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(theme.secondary)
                .frame(width: timeWidth, alignment: .trailing)
            Slider(
                value: Binding(
                    get: { scrubSeconds ?? Double(progress.currentTimeMs) / 1000 },
                    set: { scrubSeconds = $0 }
                ),
                in: 0...max(1, Double(progress.durationMs) / 1000),
                onEditingChanged: { editing in
                    if !editing, let value = scrubSeconds {
                        player.seek(toMs: Int((value * 1000).rounded()))
                        scrubSeconds = nil
                    }
                }
            )
            .tint(Color.accentColor)
            .disabled(progress.durationMs <= 0)
            Text(ReaderView.durationText(progress.durationMs))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(theme.secondary)
                .frame(width: timeWidth, alignment: .leading)
        }
    }

    private var elapsedMs: Int {
        Int(((scrubSeconds ?? Double(progress.currentTimeMs) / 1000) * 1000).rounded())
    }
}

/* ---- 句子流式排版 / Sentence flow layout ---- */

/// 逐句排版的子视图：偏移原句 id，带英文句间空格标记。
struct DecoratedSentence: Identifiable {
    let sentence: ReaderbookSentenceView
    let leadingSpace: Bool
    var id: String { sentence.id }
}

/// 把每个句子的 Text 排成整段，行内换行；行距可调。
/// Flow sentence Text views into a paragraph, wrapping by line with adjustable spacing.
struct ReaderSentenceFlowLayout: Layout {
    var lineSpacing: CGFloat = 7

    func sizeThatFits(proposal: ProposedViewSize,
                      subviews: Subviews,
                      cache: inout ()) -> CGSize {
        let width = max(proposal.width ?? 0, 1)
        var x: CGFloat = 0
        var y: CGFloat = 0
        var lineHeight: CGFloat = 0
        var widest: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: width, height: nil))
            if x > 0, x + size.width > width {
                widest = max(widest, x)
                x = 0
                y += lineHeight + lineSpacing
                lineHeight = 0
            }
            x += size.width
            lineHeight = max(lineHeight, size.height)
        }
        widest = max(widest, x)
        return CGSize(width: proposal.width ?? widest, height: y + lineHeight)
    }

    func placeSubviews(in bounds: CGRect,
                       proposal: ProposedViewSize,
                       subviews: Subviews,
                       cache: inout ()) {
        let width = max(bounds.width, 1)
        var x = bounds.minX
        var y = bounds.minY
        var lineHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: width, height: nil))
            if x > bounds.minX, x + size.width > bounds.maxX {
                x = bounds.minX
                y += lineHeight + lineSpacing
                lineHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y),
                          anchor: .topLeading,
                          proposal: ProposedViewSize(width: size.width, height: size.height))
            x += size.width
            lineHeight = max(lineHeight, size.height)
        }
    }
}

/* ---- 墨水屏排版 / E-ink layout ---- */

/// 墨水屏行距三档与字号步进；改动经播放器实时下发，未投屏时等连接后自动同步。
/// E-ink three spacing levels and a font step; changes go out live through the player and
/// are pushed automatically after a later connection.
private struct DeviceLayoutControls: View {
    @ObservedObject var player: AudiobookPlayerModel
    var captionColor: Color = .secondary
    var valueColor: Color = .primary

    private var spacingBinding: Binding<Int> {
        Binding(get: { player.deviceLineSpacing },
                set: { player.setDeviceLayout(lineSpacing: $0) })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("墨水屏排版")
                .font(.caption)
                .foregroundStyle(captionColor)
            Picker("墨水屏行距", selection: spacingBinding) {
                Text("紧凑 (1.3×)").tag(ListenProtocol.compactLineSpacing)
                Text("标准 (1.5×)").tag(ListenProtocol.defaultLineSpacing)
                Text("宽松 (1.75×)").tag(ListenProtocol.wideLineSpacing)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            HStack {
                Text("字号")
                    .font(.caption)
                    .foregroundStyle(captionColor)
                Spacer()
                HStack(spacing: 14) {
                    Button {
                        player.setDeviceLayout(fontPx: player.deviceFontPx - ListenProtocol.fontPxStep)
                    } label: {
                        Text("A-").font(.system(size: 15, weight: .semibold))
                    }
                    .disabled(player.deviceFontPx <= ListenProtocol.minFontPx)
                    Text("\(player.deviceFontPx) px")
                        .font(.callout.monospacedDigit())
                        .foregroundStyle(valueColor)
                        .frame(width: 64)
                    Button {
                        player.setDeviceLayout(fontPx: player.deviceFontPx + ListenProtocol.fontPxStep)
                    } label: {
                        Text("A+").font(.system(size: 19, weight: .semibold))
                    }
                    .disabled(player.deviceFontPx >= ListenProtocol.maxFontPx)
                }
                .buttonStyle(.bordered)
            }
            Text(player.isConnected ? "改动会立即同步到设备" : "未投屏，连接后自动生效")
                .font(.caption2)
                .foregroundStyle(captionColor)
        }
    }
}

#if os(iOS)
/* ---- iOS 弹层 / iOS sheets ---- */

/// 阅读器在 iOS 上一次只开一个弹层：目录、排版或投屏。
/// The iOS reader opens one sheet at a time: contents, type settings or casting.
enum ReaderIOSSheet: String, Identifiable {
    case toc
    case typeSettings
    case cast

    var id: String { rawValue }
}

/* ---- iOS 排版面板 / iOS type panel ---- */

/// Aa 排版：主题、字号与行距，改动立即作用到正文。
/// Aa type settings: theme, size and line spacing, applied to the body at once.
private struct ReaderTypeSettingsPanel: View {
    @ObservedObject var player: AudiobookPlayerModel
    @Binding var themeRaw: String
    @Binding var fontSize: Double
    @Binding var lineSpacing: Double

    @Environment(\.dismiss) private var dismiss

    private var theme: ReaderTheme { ReaderTheme(rawValue: themeRaw) ?? .paper }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack {
                Text("排版")
                    .font(.headline)
                    .foregroundStyle(theme.foreground)
                Spacer()
                Button("完成") { dismiss() }
            }

            VStack(alignment: .leading, spacing: 8) {
                Text("主题")
                    .font(.caption)
                    .foregroundStyle(theme.secondary)
                Picker("主题", selection: $themeRaw) {
                    ForEach(ReaderTheme.allCases) { item in
                        Text(item.title).tag(item.rawValue)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }

            HStack {
                Text("字号")
                    .font(.caption)
                    .foregroundStyle(theme.secondary)
                Spacer()
                HStack(spacing: 14) {
                    Button {
                        fontSize = max(14, fontSize - 1)
                    } label: {
                        Text("A-").font(.system(size: 15, weight: .semibold))
                    }
                    Text("\(Int(fontSize))")
                        .font(.callout.monospacedDigit())
                        .foregroundStyle(theme.foreground)
                        .frame(width: 30)
                    Button {
                        fontSize = min(32, fontSize + 1)
                    } label: {
                        Text("A+").font(.system(size: 19, weight: .semibold))
                    }
                }
                .buttonStyle(.bordered)
            }

            VStack(alignment: .leading, spacing: 8) {
                Text("行距")
                    .font(.caption)
                    .foregroundStyle(theme.secondary)
                Picker("行距", selection: $lineSpacing) {
                    Text("紧凑").tag(2.0)
                    Text("适中").tag(7.0)
                    Text("松").tag(13.0)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }

            Divider()

            DeviceLayoutControls(player: player,
                                 captionColor: theme.secondary,
                                 valueColor: theme.foreground)

            Spacer(minLength: 0)
        }
        .padding(20)
        .background(theme.background)
        .environment(\.colorScheme, theme.colorScheme)
    }
}

/* ---- iOS 连续段落 / iOS continuous paragraph ---- */

/// 一个段落连续排版：句间不断开，首行缩进两字，两端对齐，当前句整句高亮，点句跳转。
/// One continuous paragraph: sentences join without breaks, a two-character first-line
/// indent, justified text, the spoken sentence highlighted and tap-to-seek.
private struct ReaderParagraphTextView: UIViewRepresentable {
    /// 章节 id；与段落 id 一起保证换章后同 id 段落也会重建文本。
    /// The chapter id; with the paragraph id it guarantees a same-id paragraph is rebuilt after a chapter change.
    let chapterID: String
    let paragraph: ReaderbookParagraphView
    let fontSize: CGFloat
    let lineSpacing: CGFloat
    let foreground: Color
    let highlight: Color
    let currentSentenceID: String?
    let tapSentence: (ReaderbookSentenceView) -> Void
    let tapBlank: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.backgroundColor = .clear
        view.isScrollEnabled = false
        view.isEditable = false
        view.isSelectable = true
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.adjustsFontForContentSizeCategory = false
        view.dataDetectorTypes = []
        let tap = UITapGestureRecognizer(
            target: context.coordinator,
            action: #selector(Coordinator.handleTap(_:))
        )
        // 选择文本仍可用；点句与滚动手势不互相吞掉。
        // Text selection still works; tap-to-seek and scrolling do not swallow each other.
        tap.cancelsTouchesInView = false
        view.addGestureRecognizer(tap)
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.parent = self
        // 只比较 O(1) 字段：章节与段落 id 已标识内容与样式，滑动时不必重建文本数组。
        // Compare O(1) fields only: the chapter and paragraph ids already identify content and
        // style, so dragging never rebuilds the sentence arrays. Highlight is applied below.
        let config = Coordinator.Config(
            chapterID: chapterID,
            paragraphID: paragraph.id,
            fontSize: fontSize,
            lineSpacing: lineSpacing,
            foreground: UIColor(foreground)
        )
        if context.coordinator.config != config {
            context.coordinator.config = config
            let built = Self.build(paragraph: paragraph,
                                   fontSize: fontSize,
                                   lineSpacing: lineSpacing,
                                   foreground: UIColor(foreground))
            view.attributedText = built.attributed
            view.tintColor = UIColor(foreground)
            context.coordinator.ranges = built.ranges
            context.coordinator.highlighted = nil
        }
        applyHighlight(view, coordinator: context.coordinator)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView,
                      context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0 else { return nil }
        let fitting = uiView.sizeThatFits(
            CGSize(width: width, height: .greatestFiniteMagnitude)
        )
        return CGSize(width: width, height: ceil(fitting.height))
    }

    /// 只改高亮属性，避免整段重建；切句用交叉淡入。
    /// Change only the highlight attribute instead of rebuilding the paragraph; sentence changes cross-fade.
    private func applyHighlight(_ view: UITextView, coordinator: Coordinator) {
        let target = currentSentenceID.flatMap { id in
            coordinator.ranges.first { $0.sentence.id == id }?.range
        }
        guard target != coordinator.highlighted else { return }
        coordinator.highlighted = target
        let storage = view.textStorage
        let full = NSRange(location: 0, length: storage.length)
        UIView.transition(with: view, duration: 0.16,
                          options: [.transitionCrossDissolve, .allowUserInteraction]) {
            storage.beginEditing()
            storage.removeAttribute(.backgroundColor, range: full)
            if let target, target.length > 0 {
                storage.addAttribute(.backgroundColor,
                                     value: UIColor(highlight), range: target)
            }
            storage.endEditing()
        }
    }

    final class Coordinator: NSObject {
        struct Config: Equatable {
            let chapterID: String
            let paragraphID: String
            let fontSize: CGFloat
            let lineSpacing: CGFloat
            let foreground: UIColor
        }

        var parent: ReaderParagraphTextView
        var config: Config?
        var ranges: [(range: NSRange, sentence: ReaderbookSentenceView)] = []
        var highlighted: NSRange?

        init(parent: ReaderParagraphTextView) {
            self.parent = parent
        }

        @objc func handleTap(_ gesture: UITapGestureRecognizer) {
            guard let view = gesture.view as? UITextView else { return }
            let point = gesture.location(in: view)
            // 用 UITextInput 的命中接口，避开已弃用的 TextKit 1 layoutManager。
            // Hit-test through UITextInput so the deprecated TextKit 1 layoutManager is not needed.
            guard let position = view.closestPosition(to: point) else {
                parent.tapBlank()
                return
            }
            let offset = view.offset(from: view.beginningOfDocument, to: position)
            if let hit = ranges.first(where: { NSLocationInRange(offset, $0.range) }) {
                parent.tapSentence(hit.sentence)
            } else {
                parent.tapBlank()
            }
        }
    }
}

private extension ReaderParagraphTextView {
    /// 句子拼成一段；样式区间按码点偏移落到对应的 UTF-16 区间。
    /// Join sentences into one paragraph; span offsets are code points and map to UTF-16 ranges.
    static func build(paragraph: ReaderbookParagraphView,
                      fontSize: CGFloat,
                      lineSpacing: CGFloat,
                      foreground: UIColor) -> (attributed: NSAttributedString,
                                               ranges: [(range: NSRange,
                                                         sentence: ReaderbookSentenceView)]) {
        let style = NSMutableParagraphStyle()
        style.alignment = .justified
        style.lineSpacing = lineSpacing
        style.firstLineHeadIndent = fontSize * 2
        style.headIndent = 0
        style.paragraphSpacing = 0
        let baseFont = UIFont.systemFont(ofSize: fontSize)
        let base: [NSAttributedString.Key: Any] = [
            .font: baseFont,
            .foregroundColor: foreground,
            .paragraphStyle: style
        ]
        let string = NSMutableAttributedString()
        var ranges: [(range: NSRange, sentence: ReaderbookSentenceView)] = []
        var previous: ReaderbookSentenceView?
        for sentence in paragraph.sentences {
            if ReaderView.needsSpace(previous?.text, sentence.text) {
                string.append(NSAttributedString(string: " ", attributes: base))
            }
            let start = string.length
            string.append(NSAttributedString(string: sentence.text, attributes: base))
            apply(spans: sentence.spans, of: sentence.text, at: start,
                  fontSize: fontSize, baseFont: baseFont, to: string)
            ranges.append((NSRange(location: start,
                                   length: (sentence.text as NSString).length),
                           sentence))
            previous = sentence
        }
        return (string, ranges)
    }

    static func apply(spans: [ReaderbookSpan], of text: String, at offset: Int,
                      fontSize: CGFloat, baseFont: UIFont,
                      to string: NSMutableAttributedString) {
        guard !spans.isEmpty else { return }
        let scalars = text.unicodeScalars
        let total = scalars.count
        for span in spans.sorted(by: { $0.start < $1.start }) {
            let start = min(max(span.start, 0), total)
            let end = min(max(span.end, start), total)
            guard end > start else { continue }
            let lower = scalars.index(scalars.startIndex, offsetBy: start)
            let upper = scalars.index(scalars.startIndex, offsetBy: end)
            let local = NSRange(lower..<upper, in: text)
            guard local.length > 0 else { continue }
            let bold = span.bold == true
            let italic = span.italic == true
            var font = baseFont
            if bold || italic {
                var traits: UIFontDescriptor.SymbolicTraits = []
                if bold { traits.insert(.traitBold) }
                if italic { traits.insert(.traitItalic) }
                if let descriptor = baseFont.fontDescriptor.withSymbolicTraits(traits) {
                    font = UIFont(descriptor: descriptor, size: fontSize)
                } else if bold {
                    font = UIFont.boldSystemFont(ofSize: fontSize)
                } else if italic {
                    font = UIFont.italicSystemFont(ofSize: fontSize)
                }
            }
            string.addAttribute(.font, value: font,
                                range: NSRange(location: offset + local.location,
                                               length: local.length))
        }
    }
}
#endif

/* ---- 目录 / Table of contents ---- */

private struct ReaderTableOfContents: View {
    @ObservedObject var player: AudiobookPlayerModel
    let theme: ReaderTheme
    let select: (Int) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("目录")
                .font(.caption.weight(.semibold))
                .foregroundStyle(theme.secondary)
                .padding(.horizontal, 14)
                .padding(.top, 12)
                .padding(.bottom, 6)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(player.chapters.enumerated()), id: \.element.id) { index, row in
                        rowView(index: index, row: row)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 10)
            }
        }
        .background(theme.card)
    }

    private func rowView(index: Int, row: AudiobookPlayerModel.ChapterRow) -> some View {
        let current = index == player.currentChapterIndex
        return Button {
            select(index)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("\(row.index)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(theme.secondary)
                    .frame(width: 24, alignment: .trailing)
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.title.isEmpty ? row.id : row.title)
                        .font(.callout)
                        .foregroundStyle(theme.foreground)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Text(row.durationText)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(theme.secondary)
                }
                Spacer(minLength: 0)
                if current {
                    Image(systemName: "speaker.wave.2.fill")
                        .font(.caption2)
                        .foregroundStyle(Color.accentColor)
                }
            }
            .padding(.vertical, 6)
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(current ? theme.highlight : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/* ---- 迷你播放条 / Mini player bar ---- */

private struct ReaderMiniPlayerBar: View {
    @ObservedObject var player: AudiobookPlayerModel
    @ObservedObject var canvas: CanvasUploadModel
    let theme: ReaderTheme
    let openVirtualScreen: () -> Void

    @State private var showCast = false

    var body: some View {
        Group {
            #if os(macOS)
            HStack(spacing: 18) {
                info
                    .frame(width: 280, alignment: .leading)
                transport
                    .frame(maxWidth: 560)
                Spacer(minLength: 0)
                rateMenu
                castButton
            }
            #else
            VStack(spacing: 6) {
                info
                    .frame(maxWidth: .infinity, alignment: .leading)
                transport
                HStack(spacing: 16) {
                    rateMenu
                    Spacer(minLength: 0)
                    castButton
                }
            }
            #endif
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 10)
        .background(theme.card)
    }

    private var info: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Image(systemName: "waveform")
                    .font(.caption2)
                    .foregroundStyle(player.isPlaying ? Color.accentColor : theme.secondary)
                Text(player.currentChapterTitle.isEmpty ? "未打开书籍" : player.currentChapterTitle)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(theme.foreground)
                    .lineLimit(1)
            }
            Text(player.currentSentenceText.isEmpty
                 ? "点正文任意一句可跳转播放"
                 : player.currentSentenceText)
                .font(.caption2)
                .foregroundStyle(theme.secondary)
                .lineLimit(1)
        }
    }

    private var transport: some View {
        VStack(spacing: 4) {
            HStack(spacing: 22) {
                Button { player.previousSentence() } label: {
                    Image(systemName: "backward.frame.fill")
                }
                .platformHelp("上一句")
                Button { player.togglePlay() } label: {
                    Image(systemName: player.isPlaying ? "pause.circle.fill" : "play.circle.fill")
                        .font(.system(size: 32))
                }
                .buttonStyle(.plain)
                .platformHelp(player.isPlaying ? "暂停" : "播放")
                .disabled(player.loadState != .ready)
                Button { player.nextSentence() } label: {
                    Image(systemName: "forward.frame.fill")
                }
                .platformHelp("下一句")
            }
            .buttonStyle(.borderless)
            .disabled(player.loadState != .ready)

            ReaderProgressSlider(progress: player.progress, player: player,
                                 theme: theme, timeWidth: 52)
        }
    }

    private var rateMenu: some View {
        Menu {
            ForEach(AudiobookPlayerModel.rates, id: \.self) { value in
                Button(ReaderView.rateText(value)) { player.setRate(value) }
            }
        } label: {
            Text(ReaderView.rateText(player.rate))
                .font(.callout.monospacedDigit())
                .foregroundStyle(theme.foreground)
        }
        .platformBorderlessMenu()
        .platformHelp("播放倍速")
        .disabled(player.loadState != .ready)
    }

    private var castButton: some View {
        Button {
            #if os(iOS)
            // iOS 优先复用全局设备地址；未连接时先连上，再展示精简控制条。
            // iOS prefers the global device address: connect first, then show the compact control strip.
            connectToGlobalDeviceIfNeeded()
            #endif
            showCast.toggle()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: player.isConnected
                      ? "airplayaudio.circle.fill" : "airplayaudio")
                    .font(.title3)
                Text(castLabel)
                    .font(.caption)
                    .lineLimit(1)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill(player.isConnected ? Color.accentColor.opacity(0.16)
                                             : Color.primary.opacity(0.06))
            )
        }
        .buttonStyle(.plain)
        .platformHelp("投屏到小纸 Pico")
        .modifier(ReaderCastPresentation(
            isPresented: $showCast,
            player: player,
            canvas: canvas,
            openVirtualScreen: openVirtualScreen
        ))
    }

    private var castLabel: String {
        if !player.host.isEmpty, player.isConnected {
            return player.host.contains("127.0.0.1") || player.host.contains("localhost")
                ? "本地虚拟屏" : "已投屏"
        }
        return "投屏"
    }

    #if os(iOS)
    /// 用全局设备地址开始投屏；已连接或没有地址时不动。
    /// Start casting to the global address; leave an existing connection or an unset address alone.
    private func connectToGlobalDeviceIfNeeded() {
        guard !player.isConnected else { return }
        let target = canvas.host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else { return }
        player.host = target
        player.connectDevice()
    }
    #endif
}

/* ---- 投屏面板 / Cast panel ---- */

/// Mac 用 popover 承载完整投屏面板；iOS 用带 detent 的 sheet 承载精简版。
/// Mac shows the full cast panel in a popover; iOS shows the compact one in a sheet with detents.
private struct ReaderCastPresentation: ViewModifier {
    @Binding var isPresented: Bool
    @ObservedObject var player: AudiobookPlayerModel
    @ObservedObject var canvas: CanvasUploadModel
    let openVirtualScreen: () -> Void

    func body(content: Content) -> some View {
        #if os(macOS)
        content.popover(isPresented: $isPresented, arrowEdge: .bottom) {
            ReaderCastPanel(player: player, canvas: canvas,
                            openVirtualScreen: openVirtualScreen)
        }
        #else
        content.sheet(isPresented: $isPresented) {
            ReaderCastPanel(player: player, canvas: canvas,
                            openVirtualScreen: openVirtualScreen)
                .presentationDetents([.medium, .large])
        }
        #endif
    }
}

#if os(macOS)
private struct ReaderCastPanel: View {
    @ObservedObject var player: AudiobookPlayerModel
    @ObservedObject var canvas: CanvasUploadModel
    let openVirtualScreen: () -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var manualHost = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("投屏到小纸 Pico")
                    .font(.headline)
                Spacer()
                Circle()
                    .fill(player.isConnected ? Color.green : Color.secondary.opacity(0.4))
                    .frame(width: 8, height: 8)
            }
            Text("把当前章和播放进度同步到设备听书页。没连上或中途断线时，Mac 阅读与播放不受影响。")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            if !canvas.devices.isEmpty {
                Text("同一局域网发现")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                ForEach(canvas.devices) { device in
                    Button {
                        connect(to: target(for: device))
                    } label: {
                        HStack {
                            Image(systemName: "display")
                            Text(device.name)
                            Spacer()
                            if player.isConnected, player.host == target(for: device) {
                                Image(systemName: "checkmark")
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }

            Divider()

            HStack(spacing: 8) {
                TextField(hostPlaceholder, text: $manualHost)
                    .textFieldStyle(.roundedBorder)
                    .onAppear { manualHost = player.host }
                Button("连接") { connect(to: manualHost) }
                    .disabled(manualHost.trimmingCharacters(in: .whitespaces).isEmpty)
            }

            HStack(spacing: 8) {
                #if os(macOS)
                Button("本地虚拟屏") {
                    player.useVirtualScreenHost()
                    player.connectDevice()
                }
                Button("打开虚拟屏窗口") {
                    openVirtualScreen()
                    dismiss()
                }
                #endif
                Spacer()
                if player.isConnected {
                    Button("断开") { player.disconnectDevice() }
                }
            }

            Divider()

            DeviceLayoutControls(player: player)

            Text(player.connectionText)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            if let error = player.lastError {
                Text(error)
                    .font(.caption2)
                    .foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(16)
        .modifier(ReaderCastWidth())
    }

    /// Mac popover 用固定宽度；iOS sheet 跟随屏宽。/ fixed width in the Mac popover; full width in the iOS sheet.
    private var hostPlaceholder: String {
        #if os(macOS)
        return "设备 IP 或 127.0.0.1:8080"
        #else
        return "设备 IP，如 192.168.1.50"
        #endif
    }

    private func connect(to host: String) {
        let trimmed = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        player.host = trimmed
        player.connectDevice()
    }

    private func target(for device: DiscoveredDevice) -> String {
        device.port == CanvasProtocol.port ? device.host : "\(device.host):\(device.port)"
    }
}
#else
/// iOS 精简投屏面板：复用全局设备地址，切换设备交给统一连接弹窗。
/// The compact iOS cast panel: it reuses the global device address and leaves switching to the shared connect sheet.
private struct ReaderCastPanel: View {
    @ObservedObject var player: AudiobookPlayerModel
    @ObservedObject var canvas: CanvasUploadModel
    let openVirtualScreen: () -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var showsDeviceSheet = false

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("投屏到小纸 Pico")
                        .font(.headline)
                    Spacer()
                    Circle()
                        .fill(player.isConnected ? Color.green : Color.secondary.opacity(0.4))
                        .frame(width: 8, height: 8)
                }
                Text("把当前章和播放进度同步到设备听书页；设备地址与「传图」「任务」共用。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                targetRow

                if player.isConnected, player.host != globalHost, !globalHost.isEmpty {
                    Text("当前投屏到 \(player.host)，与全局设备不一致。")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                        .fixedSize(horizontal: false, vertical: true)
                    Button("改用全局设备") { connectToGlobalDevice() }
                        .font(.caption)
                }

                HStack(spacing: 8) {
                    Button(player.isConnected ? "断开投屏" : "开始投屏") {
                        if player.isConnected {
                            player.disconnectDevice()
                        } else {
                            connectToGlobalDevice()
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!player.isConnected && globalHost.isEmpty)
                    Button("切换设备…") { showsDeviceSheet = true }
                        .buttonStyle(.bordered)
                }

                Text(player.connectionText)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                if let error = player.lastError {
                    Text(error)
                        .font(.caption2)
                        .foregroundStyle(.orange)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            .frame(maxWidth: .infinity)
            .navigationTitle("听书投屏")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .sheet(isPresented: $showsDeviceSheet) {
                DeviceConnectSheet(canvas: canvas, player: player)
            }
        }
    }

    /// 全局设备地址与就绪状态；没有地址时提示去连接。
    /// The global device address and readiness; an unset address points to the connect sheet.
    private var targetRow: some View {
        HStack(spacing: 10) {
            Image(systemName: "display")
                .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(globalHost.isEmpty ? "未选择设备" : globalHost)
                    .font(.callout)
                if let state = canvas.deviceState {
                    Text(state.ready
                         ? "\(state.isHotspot ? "热点" : "局域网") · \(state.ssid)"
                         : "设备在线 · 画布未就绪")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }

    private var globalHost: String {
        canvas.host.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// 把听书投屏指向全局设备地址。/ Point listen casting at the global address.
    private func connectToGlobalDevice() {
        guard !globalHost.isEmpty else {
            showsDeviceSheet = true
            return
        }
        player.host = globalHost
        player.connectDevice()
    }
}
#endif

/// Mac popover 固定宽度；iOS sheet 跟随屏宽。/ fixed width in the Mac popover; full width in the iOS sheet.
private struct ReaderCastWidth: ViewModifier {
    func body(content: Content) -> some View {
        #if os(macOS)
        content.frame(width: 380)
        #else
        content.frame(maxWidth: .infinity)
        #endif
    }
}

/* ---- 滚轮监测 / Scroll-wheel monitor ---- */

/// 本窗口内用户一滚动就记一次时间，用来暂停自动跟随；iOS 没有滚轮，保持空实现。
/// Stamp every user scroll so auto-follow can pause; iOS has no wheel, so it stays idle.
@MainActor
final class ReaderScrollWheelMonitor: ObservableObject {
    @Published private(set) var userScrolled = Date.distantPast

    #if os(macOS)
    private var monitor: Any?
    private var lastStamp = Date.distantPast
    #endif

    func start() {
        #if os(macOS)
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.scrollWheel]) { [weak self] event in
            self?.stamp()
            return event
        }
        #endif
    }

    func stop() {
        #if os(macOS)
        if let monitor {
            NSEvent.removeMonitor(monitor)
        }
        monitor = nil
        #endif
    }

    deinit {
        #if os(macOS)
        if let monitor {
            NSEvent.removeMonitor(monitor)
        }
        #endif
    }

    #if os(macOS)
    private func stamp() {
        let now = Date()
        guard now.timeIntervalSince(lastStamp) > 0.12 else { return }
        lastStamp = now
        userScrolled = now
    }
    #endif
}
