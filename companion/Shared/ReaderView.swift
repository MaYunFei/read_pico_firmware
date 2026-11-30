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

    private var theme: ReaderTheme { ReaderTheme(rawValue: themeRaw) ?? .paper }

    var body: some View {
        VStack(spacing: 0) {
            topBar
            Divider().overlay(theme.divider)
            HStack(spacing: 0) {
                #if os(macOS)
                if tocExpanded, player.chapterViewModel != nil {
                    ReaderTableOfContents(player: player, theme: theme) { index in
                        followEnabled = true
                        player.selectChapter(index: index, autoplay: player.isPlaying)
                    }
                    .frame(width: 250)
                    Divider().overlay(theme.divider)
                }
                #endif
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

    /* ---- 顶栏 / Top bar ---- */

    private var topBar: some View {
        Group {
            #if os(macOS)
            HStack(spacing: 14) {
                tocButton
                titleBlock
                Spacer(minLength: 12)
                themePicker
                    .frame(width: 190)
                fontControls
                lineSpacingMenu
            }
            #else
            VStack(spacing: 8) {
                HStack(spacing: 12) {
                    tocButton
                    titleBlock
                    Spacer(minLength: 0)
                }
                HStack(spacing: 12) {
                    themePicker
                    Spacer(minLength: 0)
                    fontControls
                    lineSpacingMenu
                }
            }
            #endif
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .background(theme.card)
    }

    private var tocButton: some View {
        Button {
            #if os(macOS)
            tocExpanded.toggle()
            #else
            showsTableOfContents = true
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
        guard force || followEnabled,
              let model = player.chapterViewModel,
              let sentence = model.sentences.first(where: {
                  $0.deviceIndex == player.currentSentence
              }) else { return }
        let action = { proxy.scrollTo(sentence.id, anchor: .center) }
        if animated {
            withAnimation(.easeInOut(duration: 0.35), action)
        } else {
            action()
        }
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

    private static func needsSpace(_ previous: String?, _ next: String) -> Bool {
        guard let last = previous?.last, let first = next.first else { return false }
        guard !last.isWhitespace, !first.isWhitespace else { return false }
        return asciiAlphanumeric(last) && asciiAlphanumeric(first)
    }

    private static func asciiAlphanumeric(_ character: Character) -> Bool {
        character.isASCII && (character.isLetter || character.isNumber)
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

    @State private var scrubSeconds: Double?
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

            HStack(spacing: 8) {
                Text(Self.timeText(elapsedMs))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(theme.secondary)
                    .frame(width: 52, alignment: .trailing)
                Slider(
                    value: Binding(
                        get: { scrubSeconds ?? Double(player.currentTimeMs) / 1000 },
                        set: { scrubSeconds = $0 }
                    ),
                    in: 0...max(1, Double(player.durationMs) / 1000),
                    onEditingChanged: { editing in
                        if !editing, let value = scrubSeconds {
                            player.seek(toMs: Int((value * 1000).rounded()))
                            scrubSeconds = nil
                        }
                    }
                )
                .disabled(player.durationMs <= 0)
                Text(Self.timeText(player.durationMs))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(theme.secondary)
                    .frame(width: 52, alignment: .leading)
            }
        }
    }

    private var rateMenu: some View {
        Menu {
            ForEach(AudiobookPlayerModel.rates, id: \.self) { value in
                Button(Self.rateText(value)) { player.setRate(value) }
            }
        } label: {
            Text(Self.rateText(player.rate))
                .font(.callout.monospacedDigit())
                .foregroundStyle(theme.foreground)
        }
        .platformBorderlessMenu()
        .platformHelp("播放倍速")
        .disabled(player.loadState != .ready)
    }

    private var castButton: some View {
        Button {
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

    private var elapsedMs: Int {
        Int(((scrubSeconds ?? Double(player.currentTimeMs) / 1000) * 1000).rounded())
    }

    private static func timeText(_ milliseconds: Int) -> String {
        ReaderView.durationText(milliseconds)
    }

    private static func rateText(_ value: Double) -> String {
        if abs(value.rounded() - value) < 0.001 {
            return String(format: "%.0f×", value)
        }
        return String(format: "%.2f×", value)
    }
}

/* ---- 投屏面板 / Cast panel ---- */

/// Mac 用 popover，iOS 用带 detent 的 sheet 承载同一个投屏面板。
/// Mac shows a popover; iOS shows the same cast panel in a sheet with detents.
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
