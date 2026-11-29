/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：把 .readerbook 里的章节音频按需解到临时目录，供 AVPlayer 直接按文件播放。
 * 缓存按 bookID/chapterID 分目录，重复打开不重复解压；提供按书与全量清理。
 *
 * English: Extracts a chapter's audio from a .readerbook into a temporary directory
 * so AVPlayer can play it as a file. The cache is keyed by bookID/chapterID, so
 * reopening does not inflate twice, and offers per-book and full cleanup.
 *
 * 冻结：只写临时目录；不修改包、不转码、不改音频字节。
 * Frozen: Writes to the temporary directory only; never edits the package, transcodes or alters audio bytes.
 */

import Foundation

/// 章节音频的临时文件缓存 / temporary-file cache for chapter audio.
public final class ReaderbookAudioCache {
    /// 缓存子目录名 / cache subdirectory name.
    public static let directoryName = "readpico-audio"

    /// 缓存根目录 / cache root directory.
    public let root: URL

    /// 默认根目录：系统临时目录下的 readpico-audio。/ Default root: readpico-audio inside the temporary directory.
    public static var defaultRoot: URL {
        URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
            .appendingPathComponent(directoryName, isDirectory: true)
    }

    public init(root: URL = ReaderbookAudioCache.defaultRoot) {
        self.root = root
    }

    /// 某章音频在缓存里的目标路径（不保证存在）。/ Destination path for a chapter (not necessarily present).
    public func cachedURL(bookID: String, chapter: ReaderbookMetaChapter) -> URL {
        let extensionName = Self.audioExtension(chapter.audioFile)
        return root
            .appendingPathComponent(Self.safeComponent(bookID), isDirectory: true)
            .appendingPathComponent("\(Self.safeComponent(chapter.id)).\(extensionName)")
    }

    /// 解出一章音频；已有同大小文件时直接复用。/ Extract one chapter, reusing a same-size cached file.
    @discardableResult
    public func extract(bookID: String, chapter: ReaderbookMetaChapter,
                        from package: ReaderbookPackage) throws -> URL {
        let destination = cachedURL(bookID: bookID, chapter: chapter)
        let expected = package.entries[chapter.audioFile]?.uncompressedSize

        if let expected, expected > 0,
           let attributes = try? FileManager.default.attributesOfItem(atPath: destination.path),
           let size = attributes[.size] as? NSNumber,
           size.intValue == expected {
            return destination
        }

        let data = try package.data(for: chapter.audioFile)
        try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
        try data.write(to: destination, options: .atomic)
        return destination
    }

    /// 删除一本书的缓存。/ Remove one book's cache.
    public func remove(bookID: String) {
        let directory = root.appendingPathComponent(Self.safeComponent(bookID), isDirectory: true)
        try? FileManager.default.removeItem(at: directory)
    }

    /// 删除全部缓存。/ Remove the whole cache.
    public func removeAll() {
        try? FileManager.default.removeItem(at: root)
    }

    /* ---- 路径安全 / Path safety ---- */

    /// 只保留文件名安全字符；做过替换时附加稳定散列，避免不同 id 撞进同一路径。
    /// Keep filename-safe characters; when something was replaced, append a stable
    /// hash so distinct ids never collapse into one path.
    static func safeComponent(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "unknown" }
        var changed = false
        var scalars: [Unicode.Scalar] = []
        for scalar in trimmed.unicodeScalars {
            let allowed = scalar.isASCII &&
                (CharacterSet.alphanumerics.contains(scalar) || scalar == "-" || scalar == "_")
            if allowed {
                scalars.append(scalar)
            } else {
                changed = true
                scalars.append("_")
            }
        }
        var result = String(String.UnicodeScalarView(scalars))
        result = String(result.prefix(64))
        if result.isEmpty || result == "." || result == ".." {
            result = "unknown"
            changed = true
        }
        if changed {
            result += "-" + String(fnv1a(trimmed), radix: 16)
        }
        return result
    }

    /// 文件名扩展名；没有可用扩展名时用 m4a。/ File extension, falling back to m4a.
    static func audioExtension(_ path: String) -> String {
        let raw = (path as NSString).pathExtension.lowercased()
        let allowed = raw.unicodeScalars.allSatisfy {
            $0.isASCII && ($0.properties.isAlphabetic || $0.properties.numericType != nil)
        }
        return allowed && !raw.isEmpty ? raw : "m4a"
    }

    /// FNV-1a 32 位散列，够短且跨进程稳定。/ 32-bit FNV-1a: short and stable across processes.
    private static func fnv1a(_ text: String) -> UInt32 {
        var hash: UInt32 = 2_166_136_261
        for byte in text.utf8 {
            hash ^= UInt32(byte)
            hash = hash &* 16_777_619
        }
        return hash
    }
}
