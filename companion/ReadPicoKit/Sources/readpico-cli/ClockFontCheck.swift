/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：发送后核对设备端时钟实际用的字体。设备端把真实字体名与是否命中写在
 * `GET /state` 的 `clock_font` / `clock_font_ok` 里；不一致说明卡上没有那份 TTF，
 * 时间会与看板其余部分字形不同。只在不一致时失败退出，读不到状态或旧固件不回字段
 * （无法判断）只提示、不拦。
 *
 * English: After sending, verify the font the device clock actually uses. The device reports
 * the real name and whether the request was met in `GET /state`'s `clock_font` /
 * `clock_font_ok`; a mismatch means the TTF is not on the card, so the time would not match the
 * rest of the board. It fails only on a real mismatch: an unreadable state or older firmware
 * that reports neither field (nothing to compare) only prints a note.
 *
 * 冻结：只读状态；不替用户改文档里的字体名。
 * Frozen: Read-only status; it never rewrites the document's font name.
 */

import Foundation
import ReadPicoKit

enum ClockFontCheck {
    /// 帧到达后设备还要等到下一轮 tick 才解析字体，所以允许重试几次。
    /// The device resolves the font on its next tick after the frame lands, hence the retries.
    private static let attempts = 5
    private static let interval: UInt64 = 250_000_000

    /// 核对一次；确认不一致时打印原因并 `exit(1)`，其余情况只打印状态。
    /// 核对一次；确认不一致时打印原因并 `exit(1)`，其余情况只打印。
    /// 一致立刻算数；不一致要等重试耗尽才算——帧刚落地的第一轮轮询里，设备还在报上一帧的字体名，
    /// 空串也是同一个窗口里的未知。
    /// Verify once; a confirmed mismatch prints the reason and exits 1, everything else just prints.
    /// A match counts at once; a mismatch counts only after the retries, because the first poll right
    /// after a frame lands still sees the previous frame's font name (and an empty name) before the
    /// device resolves the new one on its next tick.
    static func verify(host: String, requested: String?) async {
        guard let requested, !requested.isEmpty else { return }
        var mismatch: CanvasState?
        var lastError: Error?
        for attempt in 0..<attempts {
            if attempt > 0 { try? await Task.sleep(nanoseconds: interval) }
            do {
                let state = try await StateClient().fetch(from: host)
                lastError = nil
                guard let matched = state.clockFontMatches(requested: requested) else { continue }
                if matched {
                    print("设备时钟字体 / clock font: \(requested)")
                    return
                }
                mismatch = state
            } catch {
                lastError = error
            }
        }
        if let mismatch {
            let actual = mismatch.clockFont ?? ""
            FileHandle.standardError.write(Data(
                """
                失败 / failed: 设备上没有时钟字体 \(requested)（现在用的是 “\(actual)”）。
                The device has no clock font \(requested) (it is using “\(actual)”).
                把 \(requested).ttf 放到设备 TF 卡的 fonts/ 目录后重发，或去掉 --font 改用当前阅读字体。
                Put \(requested).ttf under the card's fonts/ folder and send again, or drop --font and use the reading font.

                """.utf8
            ))
            exit(1)
        }
        if let lastError {
            FileHandle.standardError.write(Data(
                "提示 / note: 读不到设备状态，跳过时钟字体核对 / cannot read device state, skipping the clock font check: \(lastError)\n".utf8
            ))
            return
        }
        FileHandle.standardError.write(Data(
            "提示 / note: 设备没有报告时钟字体（此刻没在走时钟或旧固件），跳过核对 / the device reports no clock font (no clock running right now, or older firmware), skipping the check\n".utf8
        ))
    }
}
