/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：命令行共用的 `--landscape` 开关与发送前的朝向核对。核对只读一次
 * GET /state：设备朝向与本次要发的帧不一致就直接报错，避免白跑一整组传输；
 * 读不到状态（设备离线、不在无线屏幕页）只提示，不拦发送。
 *
 * English: The CLI's shared `--landscape` flag and the pre-send orientation check.
 * The check reads GET /state once: a device orientation that disagrees with the
 * frames about to be sent fails fast instead of wasting a whole page set; an
 * unreadable state (device offline, not on the wireless screen page) only warns.
 *
 * 冻结：只读状态，不改设备设置；不在读不到状态时替用户改写朝向选择。
 * Frozen: Read-only status; it never changes device settings and never rewrites
 * the user's orientation choice when the state cannot be read.
 */

import Foundation
import ReadPicoKit

enum CanvasOrientationOption {
    /// 解析 `--landscape` 开关；缺省竖版。/ Parse the `--landscape` flag; portrait when absent.
    static func orientation(landscape: Bool) -> CanvasOrientation {
        landscape ? .landscape : .portrait
    }

    /// 发送前比对一次设备朝向；不一致就报错退出。/ Compare with the device orientation once before sending; a mismatch fails fast.
    static func check(host: String, orientation: CanvasOrientation) async {
        let state: CanvasState
        do {
            state = try await StateClient().fetch(from: host)
        } catch {
            FileHandle.standardError.write(Data(
                "提示 / note: 读不到设备状态，跳过朝向核对 / cannot read device state, skipping the orientation check: \(error)\n".utf8
            ))
            return
        }
        let device = state.canvasOrientation
        guard device != orientation else { return }
        FileHandle.standardError.write(Data(
            """
            失败 / failed: 设备当前 \(device.rawValue)，本次要发 \(orientation.rawValue)。
            device is \(device.rawValue) but this send is \(orientation.rawValue).
            在设备「无线屏幕」页切到对应朝向，或\(orientation == .portrait ? "加" : "去掉") --landscape 后重试。
            Switch the device gear on the wireless screen page, or \(orientation == .portrait ? "add" : "drop") --landscape and retry.

            """.utf8
        ))
        exit(1)
    }
}
