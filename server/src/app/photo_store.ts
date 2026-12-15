/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：照片库的磁盘与图片文件管理：按内容嗅探存图、列全部、读原图、删图、按最长边生成并按需缓存
 * 缩略图/大图 JPEG。只管文件与格式规则，不碰 HTTP、不碰调度器。
 *
 * English: The photo library's disk and image-file management: sniff and store uploads, list all
 * photos, read originals, delete a photo and build or cache JPEG thumb/view previews by longest
 * edge. It owns files and format rules only, never HTTP and never the scheduler.
 *
 * 冻结：不改图片内容与 id 规则（内容 sha1 前 12 位 + 嗅探扩展名）；不自动清理用户文件；解码失败
 * 一个字节都不写盘。
 * Frozen: The image bytes and the id rule (12 hex of the content sha1 plus the sniffed extension)
 * are not changed; user files are never auto-cleaned; bytes no decoder accepts are never written.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { PhotoError, imageToJpegPreview, photoToFrame, sniffImageFormat } from "../render/photo.js";
import type { ImageFormat, PhotoFit } from "../render/photo.js";

/// 单张照片上限 50 MiB。/ The per-photo limit of 50 MiB.
export const PHOTO_MAX_BYTES = 50 * 1024 * 1024;

/// 存下的照片名：sha1 前 12 位 + 嗅探出的扩展名。/ A stored photo name: 12 hex of sha1 plus the sniffed extension.
export const PHOTO_NAME = /^[0-9a-f]{12}\.(png|jpg|webp|gif|bmp|heic)$/;

/// 嗅探格式 → 存盘扩展名。/ Sniffed format to the stored extension.
const FORMAT_EXTENSION: Record<Exclude<ImageFormat, "unknown">, string> = {
  png: "png",
  jpeg: "jpg",
  webp: "webp",
  gif: "gif",
  bmp: "bmp",
  heic: "heic",
};

/// 存盘扩展名 → MIME 类型。/ Stored extension to MIME type.
export const PHOTO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  heic: "image/heic",
};

/// 清单最多回 1000 条。/ The listing answers at most 1000 rows.
const PHOTO_LIST_LIMIT = 1000;

/// 照片库的错误码。/ The photo store error codes.
export type PhotoStoreErrorCode = "type" | "not_found" | "id" | "decode" | "too_large" | "empty" | "io";

// 每种错误码对应的 HTTP 状态，路由按它回状态码。
// The HTTP status each error code maps to; routes answer with it.
const STATUS_BY_CODE: Record<PhotoStoreErrorCode, number> = {
  type: 415,
  not_found: 404,
  id: 400,
  decode: 422,
  too_large: 413,
  empty: 422,
  io: 500,
};

/// 照片库操作失败：带机器可读的 code 与对应的 status。
/// A photo store failure carrying a machine-readable code and its status.
export class PhotoStoreError extends Error {
  /// 对应的 HTTP 状态。/ The HTTP status to answer with.
  readonly status: number;

  constructor(
    /// 机器可读的错误码。/ The machine-readable error code.
    public readonly code: PhotoStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PhotoStoreError";
    this.status = STATUS_BY_CODE[code];
  }
}

/// 照片目录跟着配置文件走：`data/config.json` 的照片在 `data/images/`。
/// The photo directory follows the config file: `data/config.json` keeps its photos in `data/images/`.
export function imagesDir(configPath: string): string {
  return join(dirname(configPath), "images");
}

/// 缩略图缓存目录：`data/thumbs/`。/ The preview cache directory: `data/thumbs/`.
export function thumbsDir(configPath: string): string {
  return join(dirname(configPath), "thumbs");
}

// 某个最长边档位的缓存路径：`thumbs/<maxEdge>/<id>.jpg`。
// The cache path for one longest-edge bucket: `thumbs/<maxEdge>/<id>.jpg`.
function thumbPath(configPath: string, maxEdge: number, id: string): string {
  return join(thumbsDir(configPath), String(maxEdge), `${id}.jpg`);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

function isAlreadyThere(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EEXIST";
}

// 文件名必须先过 PHOTO_NAME，杜绝 `../` 与任何非本库文件。
// The name must pass PHOTO_NAME, ruling out `../` and anything not stored by this library.
function assertPhotoId(id: string): void {
  if (!PHOTO_NAME.test(id)) {
    throw new PhotoStoreError("id", `图片 id 不合法 / invalid photo id: ${id}`);
  }
}

// 把 PhotoError 映射成同码的 PhotoStoreError（status 由码决定）。
// Maps a PhotoError to a PhotoStoreError of the same code (status follows the code).
function toStoreError(error: PhotoError): PhotoStoreError {
  return new PhotoStoreError(error.code, error.message);
}

/// 嗅探格式、解码校验后把字节存进 `images/<id>`；同内容重复上传视为成功。
/// Sniffs the format, validates by decoding, then stores the bytes at `images/<id>`; re-uploading
/// the same content counts as success.
export async function storePhoto(
  configPath: string,
  bytes: Uint8Array,
  opts: { fit?: PhotoFit; rotate?: 0 | 90 | 180 | 270 } = {},
): Promise<{ id: string; bytes: number }> {
  const format = sniffImageFormat(bytes);
  if (format === "unknown") {
    throw new PhotoStoreError(
      "type",
      "只收 PNG / JPEG / WebP / GIF / BMP / HEIC，收到认不出的字节 / only PNG, JPEG, WebP, GIF, BMP and HEIC, got unrecognised bytes",
    );
  }
  try {
    await photoToFrame(bytes, { fit: opts.fit, rotate: opts.rotate });
  } catch (error) {
    if (error instanceof PhotoError) throw toStoreError(error);
    throw error;
  }

  const id = `${createHash("sha1").update(bytes).digest("hex").slice(0, 12)}.${FORMAT_EXTENSION[format]}`;
  try {
    await mkdir(imagesDir(configPath), { recursive: true });
    await writeFile(join(imagesDir(configPath), id), bytes, { flag: "wx" });
  } catch (error) {
    // wx：同名文件已存在就不再写，重复上传同一张图因此是幂等的。
    // wx: an existing file is left alone, so re-uploading one photo is idempotent.
    if (!isAlreadyThere(error)) {
      throw new PhotoStoreError("io", `写入照片失败 / writing the photo failed: ${describe(error)}`);
    }
  }
  return { id, bytes: bytes.length };
}

/// 列出全部存下的照片，按 modified 倒序，最多 1000 条；目录不存在是空表。
/// Lists every stored photo, newest first by modified, at most 1000 rows; a missing directory is
/// an empty list.
export async function listPhotos(
  configPath: string,
): Promise<{ id: string; bytes: number; modified: number }[]> {
  const dir = imagesDir(configPath);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const photos: { id: string; bytes: number; modified: number }[] = [];
  for (const name of names) {
    if (!PHOTO_NAME.test(name)) continue;
    try {
      const info = await stat(join(dir, name));
      if (!info.isFile()) continue;
      photos.push({ id: name, bytes: info.size, modified: Math.round(info.mtimeMs) });
    } catch {
      // 正好被删掉：跳过这一条。/ Removed in between: skip this row.
      continue;
    }
  }
  photos.sort((left, right) => right.modified - left.modified);
  return photos.slice(0, PHOTO_LIST_LIMIT);
}

/// 单张照片的信息；id 不合法抛 `id`，文件不存在返 null。
/// One photo's info; an illegal id raises `id`, a missing file yields null.
export async function photoFileInfo(
  configPath: string,
  id: string,
): Promise<{ id: string; bytes: number; modified: number; description?: never } | null> {
  assertPhotoId(id);
  try {
    const info = await stat(join(imagesDir(configPath), id));
    if (!info.isFile()) return null;
    return { id, bytes: info.size, modified: Math.round(info.mtimeMs) };
  } catch (error) {
    if (isNotFound(error)) return null;
    throw new PhotoStoreError("io", `读取照片信息失败 / reading photo info failed: ${describe(error)}`);
  }
}

/// 删除一张照片并尽力清掉它的缩略图缓存；原图不存在返 false。
/// Deletes one photo and best-effort clears its preview caches; a missing original yields false.
export async function deletePhoto(configPath: string, id: string): Promise<boolean> {
  assertPhotoId(id);
  try {
    await unlink(join(imagesDir(configPath), id));
  } catch (error) {
    if (isNotFound(error)) return false;
    throw new PhotoStoreError("io", `删除照片失败 / deleting the photo failed: ${describe(error)}`);
  }
  await deleteThumbs(configPath, id);
  return true;
}

// 尽力删掉 thumbs/*/<id>.jpg；任何错误都忽略，不影响原图删除结果。
// Best-effort removes thumbs/*/<id>.jpg; any error is ignored and never undoes the original delete.
async function deleteThumbs(configPath: string, id: string): Promise<void> {
  let buckets: string[];
  try {
    buckets = await readdir(thumbsDir(configPath));
  } catch {
    return;
  }
  for (const bucket of buckets) {
    try {
      await unlink(join(thumbsDir(configPath), bucket, `${id}.jpg`));
    } catch {
      // 缓存删不掉不算失败。/ A cache that cannot be removed is not a failure.
    }
  }
}

/// 读原图字节；id 不合法抛 `id`，不存在抛 `not_found`。
/// Reads the original bytes; an illegal id raises `id`, a missing file raises `not_found`.
export async function readPhoto(configPath: string, id: string): Promise<Buffer> {
  assertPhotoId(id);
  try {
    return await readFile(join(imagesDir(configPath), id));
  } catch (error) {
    if (isNotFound(error)) throw new PhotoStoreError("not_found", `照片不存在 / no such photo: ${id}`);
    throw new PhotoStoreError("io", `读取照片失败 / reading the photo failed: ${describe(error)}`);
  }
}

/// 最长边 maxEdge 的 JPEG 预览：命中缓存直接回，否则解码生成并回写缓存（写失败不影响返回）。
/// A JPEG preview fitting `maxEdge`: a cache hit returns as-is, otherwise it is decoded, generated
/// and cached best-effort (a failed cache write never blocks the answer).
export async function photoPreview(configPath: string, id: string, maxEdge: number): Promise<Buffer> {
  assertPhotoId(id);
  if (!Number.isInteger(maxEdge) || maxEdge <= 0) {
    throw new PhotoStoreError(
      "decode",
      `maxEdge 必须是正整数，收到 ${String(maxEdge)} / maxEdge must be a positive integer, got ${String(maxEdge)}`,
    );
  }
  const cached = await readCachedThumb(configPath, maxEdge, id);
  if (cached !== null) return cached;

  const original = await readPhoto(configPath, id);
  let jpeg: Buffer;
  try {
    jpeg = await imageToJpegPreview(original, maxEdge);
  } catch (error) {
    if (error instanceof PhotoError) throw toStoreError(error);
    throw new PhotoStoreError("decode", `预览生成失败 / preview failed: ${describe(error)}`);
  }
  await writeCachedThumb(configPath, maxEdge, id, jpeg);
  return jpeg;
}

// 读缓存；不在或读不出来都当未命中。
// Reads the cache; missing or unreadable both count as a miss.
async function readCachedThumb(configPath: string, maxEdge: number, id: string): Promise<Buffer | null> {
  try {
    return await readFile(thumbPath(configPath, maxEdge, id));
  } catch {
    return null;
  }
}

// 回写缓存，目录自动建；任何失败都忽略。
// Writes the cache back, creating the directory on demand; any failure is ignored.
async function writeCachedThumb(configPath: string, maxEdge: number, id: string, jpeg: Buffer): Promise<void> {
  const path = thumbPath(configPath, maxEdge, id);
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, jpeg);
  } catch {
    // 缓存只是加速，写不进去照样回图。/ The cache is only a speed-up; the image is returned anyway.
  }
}
