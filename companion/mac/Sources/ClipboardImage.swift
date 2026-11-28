/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：从剪贴板取图片。只做取数，转换和上传交给 ReadPicoKit。
 *
 * English: Read an image off the clipboard. It only fetches data; conversion and
 * upload stay in ReadPicoKit.
 *
 * 冻结：不写剪贴板，不改用户内容。
 * Frozen: It never writes to the clipboard or edits the user's content.
 */

import AppKit
import UniformTypeIdentifiers

enum ClipboardImage {
    /// 剪贴板中的位图，统一成 PNG 数据。/ Bitmap on the clipboard, as PNG data.
    static func pngData() -> Data? {
        let pasteboard = NSPasteboard.general
        if let png = pasteboard.data(forType: .png) {
            return png
        }
        if let tiff = pasteboard.data(forType: .tiff),
           let bitmap = NSBitmapImageRep(data: tiff) {
            return bitmap.representation(using: .png, properties: [:])
        }
        return nil
    }

    /// 在 Finder 里复制的图片文件。/ An image file copied in Finder.
    static func fileURL() -> URL? {
        let options: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
        let urls = NSPasteboard.general.readObjects(forClasses: [NSURL.self], options: options) as? [URL]
        return urls?.first { UTType(filenameExtension: $0.pathExtension)?.conforms(to: .image) == true }
    }
}
