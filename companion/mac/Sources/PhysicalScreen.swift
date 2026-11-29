/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：按当前显示器 EDID 的毫米尺寸换算设备画布在屏幕上的真实大小，
 * 看板编辑器与虚拟小纸屏共用。
 *
 * English: Convert the device canvas into its real on-screen size using the
 * display's EDID millimetres; shared by the dashboard editor and the virtual screen.
 *
 * 冻结：只做尺寸换算，不读设备、不发网络请求。
 * Frozen: Size math only; it reads no device and sends no network request.
 */

import AppKit
import ReadPicoKit

enum PhysicalScreen {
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
