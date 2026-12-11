/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：Mac 与 iOS 共享视图的最小平台适配：统一图片类型、平台配色与只在
 * macOS 存在的修饰符。共享视图只通过这里触碰平台差异，不直接 import AppKit/UIKit。
 *
 * English: The smallest platform seam shared by the Mac and iOS views: one image
 * type, platform colours and modifiers that only exist on macOS. Shared views
 * touch platform differences here instead of importing AppKit/UIKit directly.
 *
 * 冻结：不把 AppKit/UIKit 类型泄漏到共享模型以外的文件；这里只做类型桥接。
 * Frozen: No AppKit/UIKit types beyond this file; bridging only.
 */

import CoreGraphics
import SwiftUI

#if canImport(AppKit)
import AppKit
/// 共享视图使用的图片类型；Mac 上是 NSImage。/ the image type shared views use; NSImage on Mac.
typealias PlatformImage = NSImage
#elseif canImport(UIKit)
import UIKit
/// 共享视图使用的图片类型；iOS 上是 UIImage。/ the image type shared views use; UIImage on iOS.
typealias PlatformImage = UIImage
#endif

extension PlatformImage {
    /// 从 CGImage 建图，Mac 需要显式尺寸。/ Build from a CGImage; the Mac side needs an explicit size.
    static func platformImage(cgImage: CGImage) -> PlatformImage {
        #if canImport(AppKit)
        return NSImage(
            cgImage: cgImage,
            size: NSSize(width: cgImage.width, height: cgImage.height)
        )
        #else
        return UIImage(cgImage: cgImage)
        #endif
    }

    /// 转成 PNG 数据，供上传与分享使用。/ PNG data for upload and sharing.
    var platformPNGData: Data? {
        #if canImport(AppKit)
        guard let tiff = tiffRepresentation,
              let bitmap = NSBitmapImageRep(data: tiff) else { return nil }
        return bitmap.representation(using: .png, properties: [:])
        #else
        return pngData()
        #endif
    }
}

extension Image {
    /// 用平台图片初始化 SwiftUI Image。/ Build a SwiftUI Image from a platform image.
    init(platformImage: PlatformImage) {
        #if canImport(AppKit)
        self.init(nsImage: platformImage)
        #else
        self.init(uiImage: platformImage)
        #endif
    }
}

extension Color {
    /// 窗口底色 / window background.
    static var platformWindowBackground: Color {
        #if canImport(AppKit)
        Color(nsColor: .windowBackgroundColor)
        #else
        Color(uiColor: .systemBackground)
        #endif
    }

    /// 控件底色 / control background.
    static var platformControlBackground: Color {
        #if canImport(AppKit)
        Color(nsColor: .controlBackgroundColor)
        #else
        Color(uiColor: .secondarySystemBackground)
        #endif
    }

    /// 输入与正文底色 / text and input background.
    static var platformTextBackground: Color {
        #if canImport(AppKit)
        Color(nsColor: .textBackgroundColor)
        #else
        Color(uiColor: .systemBackground)
        #endif
    }

    /// 侧栏/底栏底色 / sidebar or bar background.
    static var platformBarBackground: Color {
        #if canImport(AppKit)
        Color(nsColor: .windowBackgroundColor)
        #else
        Color(uiColor: .secondarySystemBackground)
        #endif
    }
}

extension View {
    /// `.help` 只在 macOS 有；iOS 变成无障碍提示。
    /// `.help` exists only on macOS; on iOS it becomes an accessibility hint.
    @ViewBuilder
    func platformHelp(_ text: String) -> some View {
        #if os(macOS)
        self.help(text)
        #else
        self.accessibilityHint(Text(text))
        #endif
    }

    /// macOS 的 `menuStyle(.borderlessButton)`；iOS 保持默认菜单样式。
    /// macOS's `menuStyle(.borderlessButton)`; iOS keeps the default menu style.
    @ViewBuilder
    func platformBorderlessMenu() -> some View {
        #if os(macOS)
        self.menuStyle(.borderlessButton).fixedSize()
        #else
        self
        #endif
    }

    /// 指针悬停只在有鼠标的设备上有意义。/ Pointer hover only matters where there is a mouse.
    @ViewBuilder
    func platformHover(_ action: @escaping (Bool) -> Void) -> some View {
        #if os(macOS)
        self.onHover(perform: action)
        #else
        self
        #endif
    }
}

/// 打进 App 的板载 TTF：设备与配套端用同一份文件，时钟字形才一致。
/// The on-board TTF bundled into the app: the device and the companion share one file, which is
/// what makes the clock glyphs match.
enum DashboardClockResources {
    /// App 包里的字体文件名（不含扩展名）/ the bundled font's file name without its extension.
    static let fontName = "ChillDuanSansVF"

    /// App 包里的 TTF 路径；没打进包时返回 nil，渲染回落到系统字体。
    /// The bundled TTF path; nil when the app has no copy, in which case rendering falls back to
    /// the system font.
    static var bundledFontURL: URL? {
        Bundle.main.url(forResource: fontName, withExtension: "ttf")
    }
}
