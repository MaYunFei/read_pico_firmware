/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：给看板绘制找一套能画中文的字体家族。只查本机环境变量、本机常见路径与已装家族，
 * 不下载、不联网、不生成字体。
 *
 * English: Picks a CJK-capable font family for dashboard painting. It only looks at one
 * environment variable, the usual local paths and already-installed families; nothing is
 * downloaded, no network is used and no font is generated.
 *
 * 冻结：查找顺序是 READPICO_FONT → 常见 CJK 字体路径 → 已装家族；一个进程只注册一次。
 * serif 找不到时回退无衬线家族。`resolveFontFilePath()` 取路径时沿用同一查找顺序。
 * Frozen: The order is READPICO_FONT, then the usual CJK font paths, then installed families;
 * registration happens once per process. Serif falls back to the sans family when none is found.
 * `resolveFontFilePath()` keeps the same order when it returns a path.
 */

import { GlobalFonts } from "@napi-rs/canvas";
import { existsSync } from "node:fs";

// 注册用的家族别名：换字体文件不影响调用方拼的 font 字符串。
// Family alias used at registration, so swapping the file never changes a caller's font string.
const FAMILY_ALIAS = "ReadPicoDashboard";

// 衬线家族别名，与无衬线分开注册。/ The serif family alias, registered apart from the sans one.
const SERIF_ALIAS = "ReadPicoSerif";

// 候选路径按优先级排列：macOS 在前，其次常见 Linux 发行版的 Noto / 文泉驿位置。
// Candidate paths in priority order: macOS first, then the Noto and WenQuanYi locations the
// common Linux distributions ship.
const CANDIDATE_PATHS: readonly string[] = [
  "/System/Library/Fonts/PingFang.ttc",
  "/System/Library/Fonts/Hiragino Sans GB.ttc",
  "/System/Library/Fonts/STHeiti Light.ttc",
  "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
  "/Library/Fonts/Arial Unicode.ttf",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
  "/usr/share/fonts/wenquanyi/wqy-zenhei/wqy-zenhei.ttc",
];

// 衬线候选路径按优先级排列：容器 Noto Serif 在前，macOS 宋体在后。
// Serif candidate paths in priority order: container Noto Serif first, macOS Songti last.
const SERIF_CANDIDATE_PATHS: readonly string[] = [
  "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
  "/usr/share/fonts/truetype/noto/NotoSerifCJK-Regular.ttc",
  "/System/Library/Fonts/Supplemental/Songti.ttc",
];

// 路径全没命中时按家族名找已装字体，覆盖少数只装了单一 CJK 字体的机器。
// Families to try when no path registers, covering machines with a single CJK family installed.
const CANDIDATE_FAMILIES: readonly string[] = [
  "PingFang SC",
  "Hiragino Sans GB",
  "Heiti SC",
  "Noto Sans CJK SC",
  "Noto Sans SC",
  "Source Han Sans SC",
  "WenQuanYi Zen Hei",
];

// 注册成功后的家族名；空串表示还没算过。
// The registered family name; an empty string means it has not been resolved yet.
let cached: string | undefined;

// 衬线家族注册结果；未算过时是 undefined。
// The serif family registration; undefined until resolved.
let cachedSerif: string | undefined;

/// 取一个可用于绘制中文的字体家族名；找不到抛 Error，提示里给出可操作的下一步。
/// The family name to paint Chinese with; raises an Error whose message names the next step.
export function resolveFontFamily(): string {
  if (cached !== undefined) return cached;
  cached = lookup();
  return cached;
}

/// 取一个可用于绘制中文的衬线家族名；找不到回退无衬线家族，不抛错。
/// The serif family name for Chinese; falls back to the sans family instead of raising.
export function resolveSerifFamily(): string {
  if (cachedSerif !== undefined) return cachedSerif;
  cachedSerif = lookupSerif();
  return cachedSerif;
}

// 衬线查找：先按候选路径注册，全失败就回退到无衬线家族。
// Serif lookup: register from the candidate paths, falling back to the sans family on total miss.
function lookupSerif(): string {
  for (const path of SERIF_CANDIDATE_PATHS) {
    if (!existsSync(path)) continue;
    const family = register(path, SERIF_ALIAS);
    if (family !== null) return family;
  }
  return resolveFontFamily();
}

/// 取一个可用于绘制中文的字体文件路径；找不到抛 Error，提示里给出可操作的下一步。
/// The font file path to paint Chinese with; raises an Error whose message names the next step.
export function resolveFontFilePath(): string {
  const fromEnv = process.env.READPICO_FONT?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    if (!existsSync(fromEnv)) {
      throw new Error(`READPICO_FONT=${fromEnv} 不存在 / does not exist`);
    }
    return fromEnv;
  }

  for (const path of CANDIDATE_PATHS) {
    if (existsSync(path)) return path;
  }

  throw new Error(
    "找不到可画中文的字体 / no CJK-capable font found: " +
      "设置 READPICO_FONT 指向 TTF/OTF 绝对路径（例：/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc） / " +
      "set READPICO_FONT to an absolute TTF/OTF path",
  );
}

// 真正的查找；与缓存分开，便于只在这里抛错。
// The real lookup, split from the cache so the throwing stays in one place.
function lookup(): string {
  const fromEnv = process.env.READPICO_FONT?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    // 显式指定就不猜：路径不对直接报错，免得悄悄画成豆腐块。
    // An explicit path is never second-guessed: a bad one fails loudly instead of drawing tofu.
    if (!existsSync(fromEnv)) {
      throw new Error(`READPICO_FONT=${fromEnv} 不存在 / does not exist`);
    }
    const family = register(fromEnv);
    if (family === null) {
      throw new Error(`READPICO_FONT=${fromEnv} 不是可注册的字体文件 / is not a registerable font file`);
    }
    return family;
  }

  for (const path of CANDIDATE_PATHS) {
    if (!existsSync(path)) continue;
    const family = register(path);
    if (family !== null) return family;
  }

  const installed = GlobalFonts.families.map((entry) => entry.family);
  for (const family of CANDIDATE_FAMILIES) {
    if (installed.includes(family)) return family;
  }

  throw new Error(
    "找不到可画中文的字体 / no CJK-capable font found: " +
      "设置 READPICO_FONT 指向 TTF/OTF 绝对路径（例：/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc） / " +
      "set READPICO_FONT to an absolute TTF/OTF path",
  );
}

/// 按给定路径注册一个预览专用字体家族并返回家族名；文件不存在或不可注册时抛 Error。
/// Register a preview-only font family from the given path and return its family name; throws
/// when the file is missing or not registerable.
export function registerFontPath(path: string, alias: string = "ReadPicoPreviewSans"): string {
  if (!existsSync(path)) {
    throw new Error(`预览字体文件不存在 / preview font file does not exist: ${path}`);
  }
  const family = register(path, alias);
  if (family === null) {
    throw new Error(`预览字体文件不可注册 / preview font file is not registerable: ${path}`);
  }
  return family;
}

// 注册一个字体文件并返回家族别名；文件读不了或不是字体重返回 null，让调用方继续找下一个。
// Register one font file and return the family alias; a file that cannot be read or is not a
// font returns null so the caller moves on to the next candidate.
function register(path: string, alias: string = FAMILY_ALIAS): string | null {
  try {
    const key = GlobalFonts.registerFromPath(path, alias);
    return key === null ? null : alias;
  } catch {
    return null;
  }
}
