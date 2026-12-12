/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：常驻服务的路由与服务装配：配置读写、手动推一拍、读设备状态、收照片与列照片、出预览图、
 * 托管网页壳，外加把渲染、推送、调度器接到一起。照片存进配置文件旁边的 `images/`，文件名是内容的
 * sha1 前缀，解码不过关的字节一个都不落盘。除 `GET /api/health` 外每条 `/api` 路由都要过口令；
 * 静态文件没有秘密，免鉴权。不 listen、不读时钟（用注入的 now）、不直接碰网络（推送与状态都走
 * device/client）。
 *
 * English: The resident service's routes and wiring: read/write the config, push once by hand,
 * read the device state, take in and list photos, paint the preview and serve the page shell, plus
 * hooking rendering, pushing and the scheduler together. Photos land in `images/` beside the config
 * file under the content's sha1 prefix, and bytes no decoder accepts are never written at all.
 * Every `/api` route but `GET /api/health` passes the password check; static files hold no secrets
 * and skip it. Nothing here listens, reads a clock (the injected `now` is used) or touches the
 * network directly — pushing and state go through device/client.
 *
 * 冻结：调度器把配置当快照，所以改配置只能 stop() 旧的再 createScheduler() 新建，不能原地改。
 * Frozen: The scheduler treats its config as a snapshot, so a config change stops the old one and
 * creates a new scheduler; it is never mutated in place.
 */

import { createHash } from "node:crypto";
import { access, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyPluginCallback, type FastifyReply, type FastifyRequest } from "fastify";

import { ConfigError, loadConfig, parseConfig, saveConfig } from "../app/config.js";
import type { AppConfig } from "../app/config.js";
import { createScheduler } from "../app/scheduler.js";
import type { RunOutcome, Scheduler } from "../app/scheduler.js";
import { pushPages, readState } from "../device/client.js";
import type { DeviceTarget } from "../device/client.js";
import { CANVAS_HEIGHT, CANVAS_WIDTH, grayTo1bpp } from "../render/bits.js";
import { PaintError, paintPages } from "../render/paint.js";
import { PhotoError, photoToFrame, quantize16 } from "../render/photo.js";
import type { PhotoFit } from "../render/photo.js";
import { checkAuth, WWW_AUTHENTICATE } from "./auth.js";
import type { AuthOptions } from "./auth.js";
import { frameToPng } from "./preview.js";
import type { PreviewMode } from "./preview.js";

/// 与 package.json 的 version 同值；对外只用来判断进程是否活着。
/// Same value as package.json's version; only used to tell whether the process is alive.
const SERVICE_VERSION = "0.0.0";

/// 请求体上限 64 KiB：看板是文本，不该更大。/ Body cap of 64 KiB: a dashboard is text, never bigger.
const BODY_LIMIT_BYTES = 64 * 1024;

/// 免鉴权的那一条路由。/ The one route that skips the password check.
const HEALTH_PATH = "/api/health";

/// 带数据的路由前缀；只有前缀之下的路由过口令。
/// The prefix that carries data; only paths under it pass the password check.
const API_PREFIX = "/api";

/// 预览图路由：唯一的非 JSON 应答，`onSend` 要为它让路。
/// The preview route: the one non-JSON answer, which `onSend` must let through.
const PREVIEW_PATH = "/api/preview.png";

/// 收照片与列照片的两条路由。/ The two routes that take in and list photos.
const IMAGE_PATH = "/api/image";
const IMAGES_PATH = "/api/images";

/// multipart 里照片那一段的字段名。/ The field name the photo arrives under in the multipart body.
const IMAGE_FIELD = "file";

/// 单张照片上限 8 MiB：手机直出的照片够用，也不至于把内存吃穿。
/// 8 MiB per photo: enough for a phone's own output without eating the memory.
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;

/// 只收这三种 MIME，扩展名跟着它走；网页的 `accept` 必须与这里一致。
/// Only these three MIME types, and the extension follows; the page's `accept` must match.
const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

/// 存下的照片一律叫 `<sha1 前 12 位>.<后缀>`；列目录时据此认自己存的东西。
/// A stored photo is always `<12 hex of sha1>.<ext>`; the listing recognises its own that way.
const IMAGE_NAME = /^[0-9a-f]{12}\.(png|jpg|jpeg|webp)$/;

/// 清单最多回 100 条，够网页挑，不做分页。/ The listing answers at most 100 rows; no paging.
const IMAGE_LIST_LIMIT = 100;

/// 旋转只认这四个角度。/ Only these four rotations count.
const IMAGE_ROTATIONS: readonly number[] = [0, 90, 180, 270];

/// 网页壳所在目录，编译前后都指向 `server/web/`。
/// The page shell's directory, which resolves to `server/web/` from both src and dist.
const WEB_ROOT = fileURLToPath(new URL("../../../web/", import.meta.url));

/// 建服务需要的注入点。/ What building the service needs.
export interface ServerDeps {
  /// 配置文件路径，不存在时启动会落一份缺省。/ Config file path; the defaults are written when missing.
  configPath: string;
  /// 口令校验开关。/ The password check's switches.
  auth: AuthOptions;
  /// 覆盖配置里的设备地址，仅测试用。/ Overrides the configured device host; tests only.
  deviceHost?: string;
  /// 时钟注入点，调度器与推送限频共用。/ Clock injection point shared by scheduler and rate limit.
  now?: () => number;
}

/// 进程入口要用的两个动作：起停调度器。/ The two actions the process entry needs: start and stop.
export interface ServerApi {
  startScheduler(): void;
  stopScheduler(): void;
}

declare module "fastify" {
  interface FastifyInstance {
    readpico: ServerApi;
  }
}

declare module "fastify" {
  interface FastifyRequest {
    /// 这条请求是不是 multipart；插件加上来的。/ Whether the request is multipart; added by the plugin.
    isMultipart(): boolean;
    /// 逐个交出 multipart 的段；插件加上来的。/ Yields the multipart parts; added by the plugin.
    parts(): AsyncIterableIterator<UploadPart>;
  }
}

/// 上传里的一段：一个字段，或一个待读的文件。
/// One part of an upload: a field, or a file still to be read.
type UploadPart =
  | { type: "field"; fieldname: string; value: unknown }
  | { type: "file"; fieldname: string; mimetype: string; file: Readable; toBuffer(): Promise<Buffer> };

/// `@fastify/multipart` 的注入选项，只声明本文件用到的那个上限。
/// The injection options of `@fastify/multipart`, limited to the one limit this file sets.
interface MultipartOptions {
  limits?: { fileSize?: number; files?: number; fields?: number; parts?: number };
}

// @fastify/multipart 的 .d.ts 会顺手给 `stream.Readable` 加一个 `on("limit")` 重载，那一条顶掉了
// 别处 `.on("data", …)` 的上下文类型（@fastify/busboy 的已知问题）。所以这里只取运行时对象，
// 用到的那一点形状在上面自己声明。
// The plugin's .d.ts adds a `stream.Readable.on("limit")` overload that shadows the contextual
// typing of `.on("data", …)` elsewhere in the tree (a known @fastify/busboy issue), so only the
// runtime object is taken here and the little shape used is declared above.
const multipart = createRequire(import.meta.url)(
  "@fastify/multipart",
) as unknown as FastifyPluginCallback<MultipartOptions>;

/// 建 Fastify 实例（不 listen），测试用 `app.inject()`。
/// Builds a Fastify instance without listening, so tests can use `app.inject()`.
export async function buildApp(deps: ServerDeps): Promise<FastifyInstance> {
  const app = Fastify({ bodyLimit: BODY_LIMIT_BYTES });

  // 照片是二进制、可达 8 MiB，与 64 KiB 的 JSON 体上限不是一回事：插件按流解析并自带单文件上限，
  // JSON 那一条继续按 64 KiB 拦。多余的文件段由路由自己读掉丢弃。
  // A photo is binary and up to 8 MiB, nothing like the 64 KiB JSON cap: the plugin parses it as a
  // stream with its own per-file limit, while JSON keeps the 64 KiB check. Surplus file parts are
  // drained and dropped by the route itself.
  await app.register(multipart, {
    limits: { fileSize: IMAGE_MAX_BYTES, files: 8, fields: 16, parts: 32 },
  });

  let config = await loadOrSeedConfig(deps.configPath);
  let lastOutcome: RunOutcome | null = null;
  let started = false;
  let scheduler = newScheduler();

  // 设备地址以 deviceHost 覆盖后的为准；配置里存的那一份不动。
  // The device target uses the deviceHost override; the stored config keeps its own host.
  function deviceTarget(): DeviceTarget {
    return { host: deps.deviceHost ?? config.device.host, port: config.device.port };
  }

  function newScheduler(): Scheduler {
    return createScheduler({
      config: { ...config, device: { host: deviceTarget().host, port: config.device.port } },
      // paintPages 出的是灰度帧，设备要的是 1bpp：装配处负责抖动这一步。
      // paintPages yields gray frames and the device takes 1bpp, so the wiring dithers here.
      render: (doc, opts) => paintPages(doc, opts).map((gray) => grayTo1bpp(gray)),
      // now 一路传到底：调度器的到点判定与 client 的限频用同一个表。
      // now goes all the way down so the due check and the client's rate limit share one clock.
      push: (target, pages, opts) => pushPages(target, pages, { ...opts, now: deps.now }),
      // source 为 image 时调度器自己读图、换算、编 PNG；注进去的这一步只管从盘上取字节。
      // With source image the scheduler reads, converts and encodes; the injected step only takes
      // the bytes off the disk.
      loadImage: (name) => readImageBytes(deps.configPath, name),
      now: deps.now,
      onOutcome: (outcome) => {
        lastOutcome = outcome;
      },
    });
  }

  // 配置变了就重建：旧实例 stop()，再用新配置新建，并在服务已起的前提下重新 start()。
  // A config change rebuilds: stop the old instance, create a new one, and restart it only when
  // the service was already started.
  function rebuild(next: AppConfig): void {
    scheduler.stop();
    config = next;
    scheduler = newScheduler();
    if (started) scheduler.start();
  }

  app.decorate("readpico", {
    startScheduler(): void {
      started = true;
      scheduler.start();
    },
    stopScheduler(): void {
      started = false;
      scheduler.stop();
    },
  });

  // 关服务时定时器必须停，否则进程退不掉。
  // Closing the app must stop the timer, or the process never exits.
  app.addHook("onClose", async () => {
    started = false;
    scheduler.stop();
  });

  // `/api` 的响应都是 JSON，统一在这里定内容类型，省得每条路由各写一遍。静态文件与 PNG 预览
  // 自带正确的类型，在这里让路，否则 .css 会被标成 JSON。
  // Every `/api` response is JSON, so the content type is set once here instead of per route.
  // Static files and the PNG preview carry their own type and are let through here, or a .css file
  // would be labelled JSON.
  app.addHook("onSend", async (request, reply, payload) => {
    const path = pathOf(request.url);
    if (!path.startsWith(API_PREFIX) || path === PREVIEW_PATH) return payload;
    reply.header("content-type", "application/json; charset=utf-8");
    return payload;
  });

  // `/api` 里除 health 外一律先过口令；拒绝时带 Basic 质询头，客户端才知道该弹登录框。网页壳与
  // 静态资源没有秘密，数据都在 `/api` 后面，所以它们整片免鉴权，否则页面一加载就 401。
  // Under `/api`, everything but health passes the password check first; the refusal carries the
  // Basic challenge so a client knows to ask for credentials. The page shell and its assets hold no
  // secrets (the data is behind `/api`), so they skip the check entirely — a page that 401s on its
  // own assets cannot load.
  app.addHook("onRequest", async (request, reply) => {
    const path = pathOf(request.url);
    if (!path.startsWith(API_PREFIX)) return;
    if (request.method === "GET" && path === HEALTH_PATH) return;
    if (checkAuth(deps.auth, headerRecord(request.headers), request.ip)) return;
    await reply
      .code(401)
      .header("WWW-Authenticate", WWW_AUTHENTICATE)
      .send({ code: "unauthorized", message: "需要口令 / password required" });
  });

  app.get(HEALTH_PATH, async () => ({ ok: true, version: SERVICE_VERSION }));

  app.get("/api/config", async () => readConfigJson(deps.configPath));

  app.put("/api/config", async (request, reply) => {
    const next = parseOrReject(request.body, reply);
    if (next === null) return reply;
    await saveConfig(deps.configPath, next);
    rebuild(next);
    return readConfigJson(deps.configPath);
  });

  app.get("/api/dashboard", async () => {
    const json = await readConfigJson(deps.configPath);
    return json.dashboard ?? null;
  });

  app.put("/api/dashboard", async (request, reply) => {
    // 只换 dashboard 段：其余两段原样从盘上取回，免得网页编辑器把设备地址一起覆盖掉。
    // Only the dashboard section is replaced; the other two come back from disk so a web editor
    // cannot overwrite the device address by accident.
    const json = await readConfigJson(deps.configPath);
    const next = parseOrReject({ device: json.device, push: json.push, dashboard: request.body }, reply);
    if (next === null) return reply;
    await saveConfig(deps.configPath, next);
    rebuild(next);
    return (await readConfigJson(deps.configPath)).dashboard ?? null;
  });

  app.post("/api/push", async () => scheduler.tick());

  // 收一张照片：先解一次再落盘，解不开的字节永远进不了目录。文件名取内容的 sha1 前 12 位，
  // 同一张图重复上传因此落在同一个名字上，第二次直接复用。
  // Takes one photo: it is decoded first and only then written, so bytes no decoder accepts never
  // reach the directory. The name is the sha1's first 12 characters, so re-uploading one photo lands
  // on the same name and the second upload reuses the file.
  app.post(IMAGE_PATH, async (request, reply) => {
    if (!request.isMultipart()) {
      return reply
        .code(415)
        .send({ code: "type", message: "只收 multipart/form-data / multipart/form-data only" });
    }

    let upload: PhotoUpload;
    try {
      upload = await readPhotoUpload(request.parts());
    } catch (error) {
      // 超限是插件在流里抛的，与解码无关，先认它。
      // An oversize part is thrown from inside the stream rather than by the decoder, so it goes first.
      if (isFileTooLarge(error)) return reply.code(413).send(tooLargeBody());
      return reply.code(400).send({
        code: "multipart",
        message: `这个表单读不出来 / the form cannot be read: ${describe(error)}`,
      });
    }
    if (!upload.ok) return reply.code(upload.status).send({ code: upload.code, message: upload.message });

    // 落盘前先在内存里解一次：解不开的字节只回 422，一个字节都不写。
    // Decoded once in memory before anything is written: bytes no decoder accepts answer 422 and
    // not one byte reaches the disk.
    try {
      await photoToFrame(upload.bytes, { fit: upload.fit, rotate: upload.rotate });
    } catch (error) {
      if (error instanceof PhotoError) {
        const tooLarge = error.code === "too_large";
        return reply.code(tooLarge ? 413 : 422).send({ code: error.code, message: error.message });
      }
      throw error;
    }

    const id = `${createHash("sha1").update(upload.bytes).digest("hex").slice(0, 12)}.${upload.extension}`;
    await mkdir(imagesDir(deps.configPath), { recursive: true });
    try {
      // wx：同名文件已存在就不再写，重复上传同一张图因此是幂等的。
      // wx: an existing file is left alone, so re-uploading one photo is idempotent.
      await writeFile(imagePath(deps.configPath, id), upload.bytes, { flag: "wx" });
    } catch (error) {
      if (!isAlreadyThere(error)) throw error;
    }
    return { id, bytes: upload.bytes.length, width: CANVAS_WIDTH, height: CANVAS_HEIGHT };
  });

  // 已存照片的清单：只认 sha1 命名的那些，按修改时间倒序，最多 100 条。目录不存在是空表而非 500。
  // The stored photos: only the sha1-named files, newest first, at most 100 rows. A missing
  // directory is an empty list, not a 500.
  app.get(IMAGES_PATH, async () => {
    const dir = imagesDir(deps.configPath);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return { images: [] };
    }
    const images: { id: string; bytes: number; modified: number }[] = [];
    for (const name of names) {
      if (!IMAGE_NAME.test(name)) continue;
      try {
        const info = await stat(join(dir, name));
        if (!info.isFile()) continue;
        images.push({ id: name, bytes: info.size, modified: Math.round(info.mtimeMs) });
      } catch {
        // 正好被删掉：跳过这一条。/ Removed in between: skip this row.
        continue;
      }
    }
    images.sort((left, right) => right.modified - left.modified);
    return { images: images.slice(0, IMAGE_LIST_LIMIT) };
  });

  // 预览图：服务端渲染出来的那一帧，给人看。灰阶是默认；`mono=1` 按设备阈值压成黑白再展开。
  // 渲染失败一律折成 500：字体缺失是运维要动手的那一种，message 里已经写清该装什么。
  // The preview is the frame the server painted, for human eyes. Gray levels by default; `mono=1`
  // splits them at the device threshold and expands back. A paint failure folds into a 500: a
  // missing font is the operator-actionable case and the message already names what to install.
  app.get(PREVIEW_PATH, async (request, reply) => {
    // 内容源是照片时，预览就是那张照片：读字节 → 换算成帧 → 量化到 16 级 → 编 PNG，与调度器
    // 走同一串步骤，网页看到的因此正是会被推上去的那一帧。图片恒一页，`page` 不参与。
    // With source image the preview is that photo: read, convert, quantise and encode along the same
    // path the scheduler takes, so the page shows exactly the frame that gets pushed. A photo is
    // always one page, so `page` plays no part.
    if (config.push.source === "image") {
      const mode = previewMode(request.query);
      const name = config.push.image ?? "";
      let gray: Uint8Array;
      try {
        if (name === "") throw new Error("push.image 为空 / push.image is empty");
        gray = quantize16(await photoToFrame(await readImageBytes(deps.configPath, name)));
      } catch (error) {
        return reply.code(500).send({ code: "image", message: describe(error) });
      }
      const png = await frameToPng(gray, mode);
      return reply.header("cache-control", "no-store").type("image/png").send(png);
    }

    const wanted = previewQuery(request.query);
    if (wanted === null) {
      return reply.code(400).send({ code: "page", message: "page 从 1 开始 / page starts at 1" });
    }
    let frames: Uint8Array[];
    try {
      frames = paintPages(config.dashboard);
    } catch (error) {
      if (error instanceof PaintError) {
        return reply.code(500).send({ code: error.code, message: error.message });
      }
      throw error;
    }
    const frame = frames[wanted.page - 1];
    if (frame === undefined) {
      return reply
        .code(400)
        .send({ code: "page", message: `只有 ${frames.length} 页 / only ${frames.length} pages` });
    }
    const png = await frameToPng(frame, wanted.mode);
    // 内容随时会变：快照预览与推上去的那一帧必须一致，所以不让浏览器留缓存。
    // The content changes at any time: a snapshot preview must match what gets pushed, so the
    // browser is not allowed to keep a copy.
    return reply.header("cache-control", "no-store").type("image/png").send(png);
  });

  app.get("/api/device", async () => {
    const state = await readState(deviceTarget());
    // 读不到只说读不到：地址错、设备关机、不在同一网段对调用方都一样。
    // An unreadable device says just that: a wrong address, a powered-off device and a different
    // subnet all look the same to the caller.
    if (!state.ok) return { ok: false, reason: "unreachable" };
    return {
      ok: true,
      page: state.page,
      onUsb: state.onUsb,
      chargeState: state.chargeState,
      frames: state.frames,
      lastOutcome,
      lastAttemptAt: scheduler.lastAttemptAt(),
    };
  });

  // 网页壳原样挂到根。`wildcard: false` 在注册时按目录里现有的文件逐条建路由（而不是一条
  // `/*` 兜底），所以仓库里多一个文件要重启服务才认；好处是缺文件就是干净的 404，不会被别的
  // 兜底逻辑接走。`index` 让 `/` 直接送 index.html。
  // The page shell is served from the root. `wildcard: false` registers one route per file present
  // at registration (rather than a `/*` catch-all), so a file added to the repo needs a restart; in
  // exchange a missing file is a plain 404 instead of being caught by another fallback. `index`
  // makes `/` send index.html.
  await app.register(fastifyStatic, {
    root: WEB_ROOT,
    prefix: "/",
    index: ["index.html"],
    wildcard: false,
  });

  return app;
}

// 预览参数：`page` 是 1 基页码，缺省 1；`mono=1` 取黑白。页码不是正整数就返回 null，
// 由调用方折成 400。
// Preview parameters: `page` is a 1-based page number, 1 by default; `mono=1` asks for black and
// white. A page number that is not a positive integer returns null for the caller to turn into a
// 400.
function previewQuery(raw: unknown): { page: number; mode: PreviewMode } | null {
  const query = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const rawPage = query.page;
  const page = rawPage === undefined ? 1 : Number(rawPage);
  if (!Number.isInteger(page) || page < 1) return null;
  return { page, mode: previewMode(raw) };
}

// 取色方式只有 `mono=1` 这一个开关；照片预览没有页码，所以单独一个入口。
// The only colour switch is `mono=1`; a photo preview has no page number, so it gets its own entry.
function previewMode(raw: unknown): PreviewMode {
  const query = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return query.mono === "1" ? "mono" : "gray";
}

// 去掉查询串，只留路径。/ Drops the query string, keeping the path.
function pathOf(url: string): string {
  const cut = url.indexOf("?");
  return cut < 0 ? url : url.slice(0, cut);
}

// 头原样交给鉴权：多值头折成逗号串，但一个头都不丢（反代头出现就要拒绝）。
// Headers reach the check unfiltered: multi-value ones fold into a comma string, but none are
// dropped (a proxy header's presence alone must refuse).
function headerRecord(headers: IncomingHttpHeaders): Record<string, string | undefined> {
  const record: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(headers)) {
    record[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return record;
}

/* ---- 照片 / Photos ---- */

// 照片目录跟着配置文件走：`data/config.json` 的照片在 `data/images/`。
// The photo directory follows the config file: `data/config.json` keeps its photos in `data/images/`.
function imagesDir(configPath: string): string {
  return join(dirname(configPath), "images");
}

// 文件名先过 basename 再拼，`../` 这类名字走不出目录。
// The name goes through basename before it is joined, so a `../` name cannot leave the directory.
function imagePath(configPath: string, name: string): string {
  const safe = basename(name);
  if (safe === "" || safe === "." || safe === "..") {
    throw new Error(`图片名不合法 / invalid image name: ${name}`);
  }
  return join(imagesDir(configPath), safe);
}

// 盘上的照片字节：调度器与预览共用这一步。
// A photo's bytes from the disk, the one step the scheduler and the preview share.
async function readImageBytes(configPath: string, name: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(imagePath(configPath, name)));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 插件把「这一段超过 fileSize」报成这个错误码，与「图片解不开」不是一回事。
// The plugin reports an oversize part with this code, which is not the same as an undecodable image.
function isFileTooLarge(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "FST_REQ_FILE_TOO_LARGE"
  );
}

function isAlreadyThere(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EEXIST";
}

function tooLargeBody(): { code: string; message: string } {
  return {
    code: "too_large",
    message: `照片上限 ${IMAGE_MAX_BYTES} 字节 / photos are capped at ${IMAGE_MAX_BYTES} bytes`,
  };
}

/// 一组 multipart 段的读入结局。/ What reading one set of multipart parts concludes.
type MultipartParts = ReturnType<FastifyRequest["parts"]>;

/// 收下的照片与选项，或该回给调用方的失败。
/// The photo and options that were accepted, or the failure the caller should answer with.
type PhotoUpload =
  | { ok: true; bytes: Buffer; extension: string; fit: PhotoFit; rotate: 0 | 90 | 180 | 270 }
  | { ok: false; status: number; code: string; message: string };

// 读一整组 multipart 段：`fit` / `rotate` 在文件前后都算，多出来的文件读掉丢弃。每段都读到尾 ——
// 提前 return 会让请求流悬着，连接收不了尾。
// Reads the whole set of multipart parts: `fit` and `rotate` count on either side of the file, and a
// surplus file is drained and dropped. Every part is read to its end — returning early leaves the
// request stream hanging and the connection never finishes.
async function readPhotoUpload(parts: MultipartParts): Promise<PhotoUpload> {
  let failure: { status: number; code: string; message: string } | null = null;
  let bytes: Buffer | null = null;
  let extension = "";
  let fit: PhotoFit = "contain";
  let rotate: 0 | 90 | 180 | 270 = 0;

  for await (const part of parts) {
    if (part.type === "field") {
      const value = String(part.value);
      if (part.fieldname === "fit") {
        if (value === "contain" || value === "cover") fit = value;
        else if (failure === null) {
          failure = {
            status: 400,
            code: "fit",
            message: `fit 只接受 contain / cover，收到 ${value} / fit must be contain or cover, got ${value}`,
          };
        }
      } else if (part.fieldname === "rotate") {
        const degrees = Number(value);
        if (IMAGE_ROTATIONS.includes(degrees)) rotate = degrees as 0 | 90 | 180 | 270;
        else if (failure === null) {
          failure = {
            status: 400,
            code: "rotate",
            message: `rotate 只接受 0 / 90 / 180 / 270，收到 ${value} / rotate must be 0, 90, 180 or 270, got ${value}`,
          };
        }
      }
      continue;
    }

    // 文件段：只收第一个叫作 `file` 的，其余读掉丢弃。
    // A file part: only the first one named `file` is taken; the rest are drained and dropped.
    if (bytes !== null || failure !== null || part.fieldname !== IMAGE_FIELD) {
      await drainPart(part.file);
      continue;
    }
    const partExtension = IMAGE_EXTENSIONS[part.mimetype];
    if (partExtension === undefined) {
      failure = {
        status: 415,
        code: "type",
        message: `只收 PNG / JPEG / WebP，收到 ${part.mimetype || "空"} / only PNG, JPEG and WebP, got ${part.mimetype || "none"}`,
      };
      await drainPart(part.file);
      continue;
    }
    bytes = await part.toBuffer();
    extension = partExtension;
  }

  if (failure !== null) return { ok: false, ...failure };
  if (bytes === null) {
    return { ok: false, status: 400, code: "file", message: `缺少文件字段 ${IMAGE_FIELD} / missing the ${IMAGE_FIELD} field` };
  }
  return { ok: true, bytes, extension, fit, rotate };
}

// 读空一个不用的文件段：不做这一步，剩下的请求体没人读，连接就收不了尾。
// Reads an unused file part to its end: without it nothing consumes the rest of the body and the
// connection never finishes.
async function drainPart(stream: Readable): Promise<void> {
  try {
    for await (const chunk of stream) void chunk;
  } catch {
    // 超限或中途断流都算读完，真正的错误在别处抛。
    // Oversize or a broken stream both count as drained; the real error is raised elsewhere.
  }
}

// 校验请求体；不合法时写好 400 并返回 null，调用方直接 return。
// Validates a body; on failure it writes the 400 and returns null so the caller just returns.
function parseOrReject(body: unknown, reply: FastifyReply): AppConfig | null {
  try {
    return parseConfig(body);
  } catch (error) {
    if (error instanceof ConfigError) {
      void reply.code(400).send({ code: error.code, message: error.message });
      return null;
    }
    throw error;
  }
}

// GET 的应答就是盘上那份 JSON：键名即 dashboard.json 的 snake_case 形状，与 PUT 收的形状对称。
// A GET answers with the JSON on disk: the keys are dashboard.json's snake_case shape, the mirror
// of what PUT accepts.
async function readConfigJson(path: string): Promise<Record<string, unknown>> {
  const text = await readFile(path, "utf8");
  return JSON.parse(text) as Record<string, unknown>;
}

// 首次启动落一份缺省配置：GET 读盘，先有文件才有应答，运维也能直接上手改。
// The first boot writes the defaults: GET reads the file, so it must exist, and an operator can
// edit it right away.
async function loadOrSeedConfig(path: string): Promise<AppConfig> {
  const config = await loadConfig(path);
  try {
    await access(path);
    return config;
  } catch {
    await saveConfig(path, config);
    return config;
  }
}
