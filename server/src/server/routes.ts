/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：常驻服务的路由与服务装配：配置读写、手动推一拍、读设备状态、代理设备画面与远程切朝向、
 * 收照片与列照片、出预览图、
 * 书库（上传 / 列表 / 删除 / 同步到设备传书页）、托管网页壳，外加把渲染、推送、调度器接到一起。
 * 照片存进配置文件旁边的 `images/`，文件名是内容的 sha1 前缀，解码不过关的字节一个都不落盘；
 * 书存进旁边的 `books/`，名字清洗过、扩展名只认 `.txt` / `.epub`。除 `GET /api/health` 外每条
 * `/api` 路由都要过口令；静态文件没有秘密，免鉴权。不 listen、不读时钟（用注入的 now）、不直接
 * 碰网络（推送与状态走 device/client，书库同步走 device/transfer）。
 *
 * English: The resident service's routes and wiring: read/write the config, push once by hand,
 * read the device state, proxy the device screen and set the gear remotely, take in and list photos, paint the preview, keep the book library (upload,
 * list, delete, sync to the device's Transfer page) and serve the page shell, plus hooking rendering,
 * pushing and the scheduler together. Photos land in `images/` beside the config file under the
 * content's sha1 prefix, and bytes no decoder accepts are never written at all; books land in
 * `books/` next door under a cleaned name whose extension is `.txt` or `.epub` only. Every `/api`
 * route but `GET /api/health` passes the password check; static files hold no secrets and skip it.
 * Nothing here listens, reads a clock (the injected `now` is used) or touches the network directly —
 * pushing and state go through device/client, the book sync through device/transfer.
 *
 * 冻结：调度器把配置当快照，所以改配置只能 stop() 旧的再 createScheduler() 新建，不能原地改。
 * Frozen: The scheduler treats its config as a snapshot, so a config change stops the old one and
 * creates a new scheduler; it is never mutated in place.
 */

import { access, mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyPluginCallback, type FastifyReply, type FastifyRequest } from "fastify";

import { ConfigError, loadConfig, parseConfig, saveConfig } from "../app/config.js";
import type { AppConfig } from "../app/config.js";
import {
  PHOTO_MAX_BYTES,
  PHOTO_MIME,
  PhotoStoreError,
  deletePhoto,
  imagesDir,
  listPhotos,
  photoPreview,
  readPhoto,
  storePhoto,
} from "../app/photo_store.js";
import { applyOutcome, buildClockSnapshot, createScheduler, isDegraded } from "../app/scheduler.js";
import type { PushHealth, RunOutcome, Scheduler } from "../app/scheduler.js";
import { planFromSnapshot } from "../app/taskplan.js";
import { parseTaskSnapshot, readTasks, TaskBodyError, writeTasks } from "../app/tasks.js";
import { pushClock, pushPages, readScreen, readState, writeOrientation } from "../device/client.js";
import type { DeviceTarget } from "../device/client.js";
import { listBooks, probeTransfer, uploadBook } from "../device/transfer.js";
import type { TransferTarget } from "../device/transfer.js";
import { CANVAS_HEIGHT, CANVAS_WIDTH } from "../render/bits.js";
import { CLOCK_BOARD } from "../render/clock.js";
import type { ClockWeather } from "../render/clock.js";
import { almanacFor, almanacSegments } from "../render/lunar.js";
import { renderClockPreviewFrame } from "../render/clock_preview.js";
import { photoToFrame, quantize16 } from "../render/photo.js";
import type { PhotoFit } from "../render/photo.js";
import { checkAuth, WWW_AUTHENTICATE } from "./auth.js";
import type { AuthOptions } from "./auth.js";
import { quoteOfDay } from "../render/quotes.js";
import { makeWeatherCache } from "../weather.js";
import type { WeatherCity } from "../weather.js";
import { encodeGrayPng } from "./pngGray.js";
import { frameToPng } from "./preview.js";
import type { PreviewMode } from "./preview.js";

/// 与 package.json 的 version 同值；对外只用来判断进程是否活着。
/// Same value as package.json's version; only used to tell whether the process is alive.
const SERVICE_VERSION = "0.0.0";

/// 请求体上限 64 KiB：配置与文本请求不该更大。/ Body cap of 64 KiB: config and text bodies are never bigger.
const BODY_LIMIT_BYTES = 64 * 1024;

/// 免鉴权的那一条路由。/ The one route that skips the password check.
const HEALTH_PATH = "/api/health";

/// 带数据的路由前缀；只有前缀之下的路由过口令。
/// The prefix that carries data; only paths under it pass the password check.
const API_PREFIX = "/api";

/// 时钟看板的时区，与 scheduler.ts / weather.ts 一致。
/// The clock board's time zone, the same as scheduler.ts and weather.ts.
const CLOCK_TZ = "Asia/Shanghai";

// 东八区的日历日：农历与节日按日算，跨时区时不能拿 UTC 的日子。
// The UTC+8 calendar day: the lunar line is per day, so UTC's day would be wrong.
function clockDay(now: number): { year: number; month: number; day: number } {
  const text = new Intl.DateTimeFormat("en-CA", {
    timeZone: CLOCK_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now));
  const [year, month, day] = text.split("-").map((part) => Number(part));
  return { year: year!, month: month!, day: day! };
}

/// 预览图路由：唯一的非 JSON 应答，`onSend` 要为它让路。
/// The preview route: the one non-JSON answer, which `onSend` must let through.
const PREVIEW_PATH = "/api/preview.png";

/// 设备画面代理：第二条非 JSON 应答，`onSend` 同样要为它让路。
/// The device-screen proxy: the second non-JSON answer, which `onSend` must let through too.
const DEVICE_SCREEN_PATH = "/api/device/screen.png";

/// 远程切朝向的路由；正文只有档位名，回读也不由它负责。
/// The remote gear route; the body is the gear name alone and reading it back is not its job.
const DEVICE_ORIENTATION_PATH = "/api/device/orientation";

/// 收照片与列照片的两条路由。/ The two routes that take in and list photos.
const IMAGE_PATH = "/api/image";
const IMAGES_PATH = "/api/images";

/// multipart 里照片那一段的字段名。/ The field name the photo arrives under in the multipart body.
const IMAGE_FIELD = "file";

/// 单批最多收 20 个文件。/ At most 20 files per batch.
const PHOTO_MAX_FILES = 20;

/// 照片的二进制应答路径：原图、缩略图与大图（均 GET）。
/// Binary photo response paths: original, thumb and view (all GET).
const PHOTO_BINARY_PATH = /^\/api\/image\/[^/]+(?:\/(?:thumb|view))?$/;

/// 书库的四条路由：上传 / 删除一本，列书库，把缺的书推给设备。
/// The library's four routes: upload and delete one book, list the library, push what is missing.
const BOOK_PATH = "/api/book";
const BOOKS_PATH = "/api/books";
const BOOKS_SYNC_PATH = "/api/books/sync";

/// 任务快照的两条路由：采集器投递、回读。/ The task snapshot's two routes: post and read back.
const TASKS_PATH = "/api/tasks";

/// multipart 里书那一段的字段名，与照片同名。/ The field name a book arrives under, the same as a photo's.
const BOOK_FIELD = "file";

/// 单本书上限 64 MiB：一套大部头 EPUB 够用，又不会把内存吃穿。
/// 64 MiB per book: enough for a hefty EPUB without eating the memory.
const BOOK_MAX_BYTES = 64 * 1024 * 1024;

/// 只收这两种书，由扩展名决定，不看 MIME。/ Only these two kinds, decided by extension, never by MIME.
const BOOK_EXTENSIONS: readonly string[] = [".txt", ".epub"];

/// 一次同步最多推 10 本：一本接一本发，不把设备一次点爆。
/// At most 10 books per sync, one at a time, so a single click never floods the device.
const BOOK_SYNC_LIMIT = 10;

/// 书名里允许留下的字符；其余一律换成 `_`。/ The characters a book name may keep; everything else becomes `_`.
const BOOK_NAME_ILLEGAL = /[^\p{L}\p{N} ._\-()（）]/gu;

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
  /// 覆盖天气取数（默认走跨拍复用的缓存），测试用它避开网络。
  /// Overrides the weather fetch (the default is the shared cache); tests use it to stay offline.
  weather?: (city: WeatherCity) => Promise<ClockWeather | null>;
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
    /// 逐个交出 multipart 的段；插件加上来的。`limits` 只覆盖这一次调用的单文件上限。
    /// Yields the multipart parts; added by the plugin. `limits` overrides this call's file cap only.
    parts(options?: MultipartPartsOptions): AsyncIterableIterator<UploadPart>;
  }
}

/// 上传里的一段：一个字段，或一个待读的文件。
/// One part of an upload: a field, or a file still to be read.
type UploadPart =
  | { type: "field"; fieldname: string; value: unknown }
  | {
      type: "file";
      fieldname: string;
      /// 浏览器给的原文件名，书的名字从这里来。/ The original file name the browser sent, which names a book.
      filename: string;
      mimetype: string;
      file: Readable;
      toBuffer(): Promise<Buffer>;
    };

/// `@fastify/multipart` 的注入选项，只声明本文件用到的那个上限。
/// The injection options of `@fastify/multipart`, limited to the one limit this file sets.
interface MultipartOptions {
  limits?: { fileSize?: number; files?: number; fields?: number; parts?: number };
}

/// 单次 `request.parts()` 的选项：只有书的 64 MiB 与照片的 8 MiB 不同，其余留给注册时那份。
/// The options one `request.parts()` call takes: only the book's 64 MiB differs from the photo's
/// 8 MiB, and the rest stay as registered.
interface MultipartPartsOptions {
  limits?: { fileSize?: number };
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

  // 照片是二进制、可达 50 MiB，与 64 KiB 的 JSON 体上限不是一回事：插件按流解析并自带单文件上限，
  // JSON 那一条继续按 64 KiB 拦。单次最多 20 个文件，多余的文件段由路由自己读掉丢弃。
  // A photo is binary and up to 50 MiB, nothing like the 64 KiB JSON cap: the plugin parses it as a
  // stream with its own per-file limit, while JSON keeps the 64 KiB check. At most 20 files per
  // request; surplus file parts are drained and dropped by the route itself.
  await app.register(multipart, {
    limits: { fileSize: PHOTO_MAX_BYTES, files: PHOTO_MAX_FILES, fields: 16, parts: 48 },
  });

  // 天气一小时一次；失败保留上次值。缓存必须活在 buildApp 作用域，不能每拍新建。
  // Weather once an hour, keeping the last good value. The cache lives in buildApp's scope:
  // building one per tick would refetch every time.
  const weatherCache = makeWeatherCache();

  // 取天气：注入的优先，没注入就走缓存；两者都不上抛，失败只是这一次没有。
  // Takes the weather: an injected fetch wins over the cache, and neither raises — a failure only
  // means nothing this time.
  async function getWeather(city: WeatherCity): Promise<ClockWeather | null> {
    if (deps.weather === undefined) return weatherCache.get(city);
    try {
      return await deps.weather(city);
    } catch {
      return null;
    }
  }

  let config = await loadOrSeedConfig(deps.configPath);
  let lastOutcome: RunOutcome | null = null;
  // 健康度必须活在 buildApp 作用域：调度器随配置重建，健康度不该跟着清零。
  // Health must live in buildApp's scope: a config change rebuilds the scheduler, and health must
  // not be cleared with it.
  let health: PushHealth = { consecutiveFailures: 0, lastInSyncAt: 0 };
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
      // now 一路传到底：调度器的到点判定与 client 的限频用同一个表。
      // now goes all the way down so the due check and the client's rate limit share one clock.
      push: (target, pages, opts) => pushPages(target, pages, { ...opts, now: deps.now }),
      // source 为 clock 时调度器组装 JSON 快照，走 `POST /clock`；now 同样一路传到底。
      // With source clock the scheduler assembles the JSON snapshot and posts it to `/clock`; now
      // goes down the same way.
      pushClock: (target, payload, opts) => pushClock(target, payload, { ...opts, now: deps.now }),
      // source 为 image 时调度器自己读图、换算、编 PNG；注进去的这一步只管从盘上取字节。
      // With source image the scheduler reads, converts and encodes; the injected step only takes
      // the bytes off the disk.
      loadImage: (name) => readImageBytes(deps.configPath, name),
      // 照片池的 id 列表（新的在前）：调度器按它取下一组轮播照片。
      // The photo pool's ids (newest first): the scheduler picks the next slideshow group from it.
      listImages: async () => (await listPhotos(deps.configPath)).map((photo) => photo.id),
      // 天气走建服务时那一份缓存，一小时内不重复取；失败保留旧值。
      // Weather goes through the cache built once here, so an hour passes between fetches and a
      // failure keeps the last good reading.
      weather: (city) => getWeather(city),
      // 任务快照走配置文件旁边那份 tasks.json；读失败/没有都是 null，调度器按空快照处理。
      // The task snapshot comes from tasks.json next door; a missing or broken file is null and the
      // scheduler treats it as an empty snapshot.
      tasks: () => readTasks(deps.configPath),
      // 内容没变的那一拍探活一次，看设备是不是刚重启（重启后屏上还是状态页）。
      // The tick with unchanged content probes once for a device that has just rebooted, whose
      // screen is still the status view.
      probe: (target) => readState(target),
      now: deps.now,
      onOutcome: (outcome) => {
        lastOutcome = outcome;
        health = applyOutcome(health, outcome, (deps.now ?? Date.now)());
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

  // `/api` 的响应都是 JSON，统一在这里定内容类型，省得每条路由各写一遍。静态文件、PNG 预览、
  // 设备画面代理与照片的二进制应答自带正确的类型，在这里让路，否则 .css 会被标成 JSON。
  // Every `/api` response is JSON, so the content type is set once here instead of per route.
  // Static files, the PNG preview, the device-screen proxy and binary photo answers carry their
  // own type and are let through here, or a .css file would be labelled JSON.
  app.addHook("onSend", async (request, reply, payload) => {
    const path = pathOf(request.url);
    if (!path.startsWith(API_PREFIX) || path === PREVIEW_PATH || path === DEVICE_SCREEN_PATH) return payload;
    if (request.method === "GET" && PHOTO_BINARY_PATH.test(path)) return payload;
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

  app.post("/api/push", async () => scheduler.tick(true));

  // 收照片：可一次收多张（最多 20 个同名字段 `file`），每个文件独立嗅探/解码/落盘，一个失败不
  // 影响其它。只收到一个文件时保持旧网页的响应形状；多个文件回 `results` 数组。
  // Takes photos: one or more (up to 20 `file` parts), each sniffed, decoded and stored on its own,
  // so one failure never affects the others. A single file keeps the old page's response shape; a
  // batch answers with `results`.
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
      // 超限与文件数超限都是插件在流里抛的，先认它们。
      // Oversize parts and the file-count limit are thrown from inside the stream, so they go first.
      if (isFileTooLarge(error)) return reply.code(413).send(tooLargeBody());
      if (isFilesLimit(error)) return reply.code(422).send(tooManyBody());
      return reply.code(400).send({
        code: "multipart",
        message: `这个表单读不出来 / the form cannot be read: ${describe(error)}`,
      });
    }
    if (!upload.ok) return reply.code(upload.status).send({ code: upload.code, message: upload.message });

    type PhotoResult =
      | { file: string; ok: true; id: string; bytes: number; width: number; height: number }
      | { file: string; ok: false; status: number; code: string; message: string };
    const results: PhotoResult[] = [];
    for (const item of upload.files) {
      // 结果的 file 用原名标识，没给原名就回字段名。
      // The result's file identifies by original name, falling back to the field name.
      const file = item.filename === "" ? item.fieldname : item.filename;
      try {
        const stored = await storePhoto(deps.configPath, item.bytes, { fit: upload.fit, rotate: upload.rotate });
        results.push({ file, ok: true, id: stored.id, bytes: stored.bytes, width: CANVAS_WIDTH, height: CANVAS_HEIGHT });
      } catch (error) {
        if (error instanceof PhotoStoreError) {
          results.push({ file, ok: false, status: error.status, code: error.code, message: error.message });
        } else {
          results.push({ file, ok: false, status: 500, code: "io", message: describe(error) });
        }
      }
    }

    // 旧网页只传一个文件：成功回 { id, bytes, width, height }，失败按错误状态回 code/message。
    // The old page sends one file: success answers { id, bytes, width, height }, failure answers
    // code/message with the error's status.
    if (results.length === 1) {
      const only = results[0]!;
      if (only.ok) return { id: only.id, bytes: only.bytes, width: only.width, height: only.height };
      return reply.code(only.status).send({ code: only.code, message: only.message });
    }
    return { results };
  });

  // 已存照片的清单：按修改时间倒序、最多 1000 条。目录不存在是空表而非 500。
  // The stored photos: newest first, at most 1000 rows. A missing directory is an empty list, not
  // a 500.
  app.get(IMAGES_PATH, async () => ({ images: await listPhotos(deps.configPath) }));

  // 删一张照片；若删的正是当前内容源，就把 push.image 换成剩余里最新的一张（没有则 null），
  // 写回配置并重建调度器。不是当前源就不动配置。
  // Deletes one photo; when it is the current source, push.image moves to the newest remaining one
  // (null when none is left), then the config is saved and the scheduler rebuilt. Otherwise the
  // config is left alone.
  app.delete(`${IMAGE_PATH}/:id`, async (request, reply) => {
    const { id } = request.params as { id: string };
    let deleted: boolean;
    try {
      deleted = await deletePhoto(deps.configPath, id);
    } catch (error) {
      if (error instanceof PhotoStoreError) return sendPhotoError(reply, error);
      throw error;
    }
    if (!deleted) {
      return reply.code(404).send({ code: "not_found", message: `照片不存在 / no such photo: ${id}` });
    }
    let image = config.push.image;
    if (image === id) {
      const remaining = await listPhotos(deps.configPath);
      image = remaining.length > 0 ? remaining[0]!.id : null;
      const next: AppConfig = { ...config, push: { ...config.push, image } };
      await saveConfig(deps.configPath, next);
      rebuild(next);
    }
    return { deleted: id, image };
  });

  // 缩略图（最长边 320）与大图（最长边 1600）：统一 JPEG，可公开缓存 1 小时。
  // The thumbnail (longest edge 320) and the view image (longest edge 1600): JPEG either way,
  // publicly cacheable for an hour.
  for (const [suffix, maxEdge] of [["thumb", 320], ["view", 1600]] as const) {
    app.get(`${IMAGE_PATH}/:id/${suffix}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const jpeg = await photoPreview(deps.configPath, id, maxEdge);
        return reply
          .header("cache-control", "public, max-age=3600")
          .type("image/jpeg")
          .send(jpeg);
      } catch (error) {
        if (error instanceof PhotoStoreError) return sendPhotoError(reply, error);
        throw error;
      }
    });
  }

  // 原图字节：类型按存盘扩展名给。/ The original bytes, typed by the stored extension.
  app.get(`${IMAGE_PATH}/:id`, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const bytes = await readPhoto(deps.configPath, id);
      const extension = id.slice(id.lastIndexOf(".") + 1);
      return reply.type(PHOTO_MIME[extension] ?? "application/octet-stream").send(bytes);
    } catch (error) {
      if (error instanceof PhotoStoreError) return sendPhotoError(reply, error);
      throw error;
    }
  });

  // 预览图：服务端渲染出来的那一帧，给人看。灰阶是默认；`mono=1` 按设备阈值压成黑白再展开。
  // 渲染失败一律折成 500：字体缺失是运维要动手的那一种，message 里已经写清该装什么。
  // The preview is the frame the server painted, for human eyes. Gray levels by default; `mono=1`
  // splits them at the device threshold and expands back. A paint failure folds into a 500: a
  // missing font is the operator-actionable case and the message already names what to install.
  app.get(PREVIEW_PATH, async (request, reply) => {
    // 内容源是照片时，预览就是当前图：`push.image` 非空用它，否则取照片池第一张。朝向跟随
    // 设备 `/state`（竖版 684×1216，其余含失败/缺字段按横版 1216×684），再走换算成帧 → 量化到
    // 16 级 → 编 PNG，与调度器的单图路径同一串步骤（预览与推送同一套适配/旋转）。`page` 不参与，
    // `mono=1` 仍生效。
    // With source image the preview is the current photo: `push.image` when non-empty, otherwise
    // the first photo in the pool. Orientation follows the device `/state` (portrait 684x1216,
    // everything else including failure or a missing field is landscape 1216x684), then goes
    // through frame, quantise and encode along the scheduler's single-image path with the same
    // fitting and rotation the push uses. `page` plays no part; `mono=1` still applies.
    if (config.push.source === "image") {
      const mode = previewMode(request.query);
      let gray: Uint8Array;
      let width = 1216;
      let height = 684;
      try {
        let name = config.push.image ?? "";
        if (name === "") {
          const photos = await listPhotos(deps.configPath);
          if (photos.length === 0) throw new Error("没有照片 / no photos");
          name = photos[0]!.id;
        }
        const state = await readState(deviceTarget());
        if (state.ok && state.orientation === "portrait") {
          width = 684;
          height = 1216;
        }
        gray = quantize16(
          await photoToFrame(await readImageBytes(deps.configPath, name), {
            width,
            height,
            fit: config.push.photoFit,
            rotatePortrait: config.push.rotatePortrait,
          }),
        );
      } catch (error) {
        return reply.code(500).send({ code: "image", message: describe(error) });
      }
      const png = await frameToPng(gray, mode, width, height);
      return reply.header("cache-control", "no-store").type("image/png").send(png);
    }

    // 其余只有横版时钟看板这一条路：取天气（可缺）→ 定名言 → 算今日计划 → 组装与调度器同一份
    // 快照 → 用共享 helper 的布局 + Skia 画成横版帧 → 编 PNG。横版只有一个页面，`page` 与 `mode`
    // 都不参与，多余参数直接忽略；天气取不到只画「—」，不让预览 500。helper 缺失、崩溃或快照
    // 解析失败一律折成 `paint` 500，不让异常穿出路由。
    // The only other path is the landscape clock board: optional weather, then the quote, today's
    // plan, the same snapshot the scheduler builds, the shared helper's layout painted with Skia
    // into the landscape frame and its PNG. There is exactly one landscape page, so `page` and
    // `mode` play no part and extra query parameters are ignored; a missing weather paints「—」
    // instead of failing the preview. A missing or crashing helper, or an unparsable snapshot,
    // folds into a `paint` 500.
    const now = (deps.now ?? Date.now)();
    const weather = await getWeather(config.clock.city);
    const quote = config.clock.quote ?? quoteOfDay(now, CLOCK_TZ);
    // 与调度器同一份任务数据：有快照走快照，没有就按空快照算（今日待办为空）。取快照失败
    // （readTasks 自己已经把坏文件当没有）按无快照处理。
    // The same task data the scheduler uses: a snapshot wins and without one an empty snapshot is
    // used (nothing due today). A failed read counts as no snapshot.
    const snapshot = await readTasks(deps.configPath);
    const plan = planFromSnapshot(
      snapshot ?? { collectedAt: now, listName: null, items: [] },
      now,
      CLOCK_TZ,
    );
    // 农历行与调度器同一套算法，网页看到的就是推上去的那一行。
    // The lunar line uses the same computation as the scheduler, so the page shows the pushed line.
    const today = clockDay(now);
    const almanac = almanacSegments(almanacFor(today.year, today.month, today.day));
    // 快照由调度器导出的同一份组装函数产出，预览与推送共用一套字段。
    // The snapshot comes from the same exported assembler the scheduler uses, so preview and push
    // share one field list.
    const { json } = buildClockSnapshot({
      weather,
      quote,
      plan,
      almanac,
      now,
      font: config.clock.deviceFont,
    });
    let gray: Uint8Array;
    try {
      gray = await renderClockPreviewFrame(json, now);
    } catch (error) {
      return reply.code(500).send({ code: "paint", message: describe(error) });
    }
    // 横版帧是 1216×684，宽高要显式传给编码器。
    // The landscape frame is 1216×684, so its size is passed to the encoder explicitly.
    const png = await frameToPng(gray, "gray", CLOCK_BOARD.width, CLOCK_BOARD.height);
    // 内容随时会变：快照预览与推上去的那一帧必须一致，所以不让浏览器留缓存。
    // The content changes at any time: a snapshot preview must match what gets pushed, so the
    // browser is not allowed to keep a copy.
    return reply.header("cache-control", "no-store").type("image/png").send(png);
  });

  app.get("/api/device", async () => {
    const state = await readState(deviceTarget());
    // 健康度与最后一次真实结果都带：设备读不到时网页恰恰最需要看到「已经多久没更新」与真正的原因
    // （400 朝向不对 / 设备离线），离线不是不给的理由。
    // Health and the last real outcome both ride on it: an unreadable device is exactly when the page
    // needs "how long since an update" and the real reason (a 400 for a gear mismatch, or the device
    // being offline), so being offline is no reason to withhold either.
    const now = (deps.now ?? Date.now)();
    const degraded = isDegraded(health, now, config.push.intervalMs);
    // 读不到只说读不到：地址错、设备关机、不在同一网段对调用方都一样。
    // An unreadable device says just that: a wrong address, a powered-off device and a different
    // subnet all look the same to the caller.
    if (!state.ok) return { ok: false, reason: "unreachable", lastOutcome, health, degraded };
    return {
      ok: true,
      page: state.page,
      onUsb: state.onUsb,
      chargeState: state.chargeState,
      frames: state.frames,
      lastOutcome,
      lastAttemptAt: scheduler.lastAttemptAt(),
      health,
      degraded,
    };
  });

  // 设备画面：把 `GET /screen` 的位图（4bpp 面板原生 16 级灰，老固件 1bpp）展开成 8 位灰度再编
  // PNG，供网页直接看图。竖屏档的内容在面板坐标里转了 90°，这里顺时针转回来，所以这个代理给的 PNG
  // 永远是正立的。服务端不缓存，每请求读一次设备；不在画布页是 409，读不到或帧不对是 502。
  // The device screen: the bitmap of `GET /screen` (4bpp, the panel's native 16 levels; 1bpp from
  // older firmware) expanded to 8-bit gray and encoded as PNG, so the page can show it. Portrait
  // content sits rotated 90° inside the panel's coordinates, so it is turned back clockwise here and
  // this proxy's PNGs are always upright. Nothing is cached — every request reads the device; off the
  // Canvas page is 409, an unreachable device or a bad frame is 502.
  app.get(DEVICE_SCREEN_PATH, async (_request, reply) => {
    const screen = await readScreen(deviceTarget());
    if (!screen.ok) {
      const status = screen.reason === "not_canvas" ? 409 : 502;
      return reply.code(status).send({ code: "device", message: screen.reason });
    }
    // 位图 → 8 位灰：4bpp 是面板原生 16 级（nibble * 17 把 0..15 铺满 0..255），1bpp 仍是黑白。
    // A bitmap into 8-bit gray: 4bpp is the panel's native 16 levels (nibble * 17 spreads 0..15 over
    // 0..255), while 1bpp stays black and white.
    const pixels = screen.width * screen.height;
    const gray = new Uint8Array(pixels);
    if (screen.bpp === 4) {
      for (let i = 0; i < pixels; i += 1) {
        const byte = screen.bits[i >> 1]!;
        const nibble = (i & 1) === 0 ? byte & 0x0f : byte >> 4;
        gray[i] = nibble * 17;
      }
    } else {
      for (let i = 0; i < pixels; i += 1) {
        gray[i] = (screen.bits[i >> 3]! & (0x80 >> (i & 7))) !== 0 ? 255 : 0;
      }
    }
    // 竖屏档下响应体是「面板坐标里的竖版内容」，顺时针转 90° 才是正立的 684×1216。
    // In the portrait gear the body is portrait content inside the panel's coordinates, so a 90°
    // clockwise turn makes it the upright 684×1216 image.
    const upright =
      screen.orientation === "portrait" ? rotateCw(gray, screen.width, screen.height) : null;
    // 交给 reply 的必须是 Buffer：裸 `Uint8Array` 会被当成对象序列化成 JSON。
    // What reply gets must be a Buffer: a bare `Uint8Array` would be serialised as a JSON object.
    const png = Buffer.from(
      encodeGrayPng(
        upright ? upright.gray : gray,
        upright ? upright.width : screen.width,
        upright ? upright.height : screen.height,
      ),
    );
    return reply
      .header("cache-control", "no-store")
      .header("x-device-orientation", screen.orientation)
      .type("image/png")
      .send(png);
  });

  // 远程切朝向：正文是 `{ gear }`，转手给设备的 `PUT /orientation`。200 只表示设备受理，
  // 不在这里回读 `/state` 当结果。
  // Remote gear change: the body is `{ gear }`, handed to the device's `PUT /orientation`. A 200 only
  // means the device accepted it, so `/state` is never read back here for the verdict.
  app.put(DEVICE_ORIENTATION_PATH, async (request, reply) => {
    const body: unknown = request.body;
    const gear =
      typeof body === "object" && body !== null && "gear" in body
        ? (body as { gear?: unknown }).gear
        : undefined;
    if (gear !== "portrait" && gear !== "landscape" && gear !== "auto") {
      return reply
        .code(400)
        .send({ code: "gear", message: "gear 只认 portrait / landscape / auto" });
    }
    const written = await writeOrientation(deviceTarget(), gear);
    if (written.ok) return { ok: true, gear: written.gear };
    const status = written.reason === "not_canvas" ? 409 : 502;
    return reply.code(status).send({ code: "device", message: written.reason });
  });

  // 任务快照：Mac 采集器把「提醒事项」当前状态整份投递过来，落盘在配置文件旁边的 tasks.json，
  // 供「今日任务」那一栏使用。体不合法一律 400 且不碰盘上那份：一份坏快照不会盖掉上一份好快照。
  // The task snapshot: the Mac collector posts the whole current state of its Reminders list, which
  // lands in tasks.json beside the config for today's tasks. An invalid body answers 400 and leaves
  // the file alone, so a bad snapshot never eats the last good one.
  app.post(TASKS_PATH, async (request, reply) => {
    let snapshot: ReturnType<typeof parseTaskSnapshot>;
    try {
      snapshot = parseTaskSnapshot(request.body);
    } catch (error) {
      if (error instanceof TaskBodyError) {
        return reply.code(400).send({ error: error.code, message: error.message });
      }
      throw error;
    }
    await writeTasks(deps.configPath, snapshot);
    return reply.code(204).send();
  });

  // 回读快照：采集器自检与网页都用它；还没投递过就是 404，不是空快照。
  // Reads the snapshot back, for the collector's own check and the page; before the first post it is
  // a 404 rather than an empty snapshot.
  app.get(TASKS_PATH, async (_request, reply) => {
    const snapshot = await readTasks(deps.configPath);
    if (snapshot === null) return reply.code(404).send({ error: "no_snapshot" });
    return snapshot;
  });

  // 收一本书：名字先清洗再落盘，扩展名不是 `.txt` / `.epub` 就 415 且一个字节不写。同名同大小
  // 视为已存在，重复上传因此是幂等的；同名不同大小则以这一份为准，设备对账才能看到变化。
  // Takes one book: the name is cleaned before anything is written, and an extension that is not
  // `.txt` / `.epub` answers 415 with not one byte written. A same-name file of the same size counts
  // as already there, so re-uploading is idempotent; a different size replaces it so the device
  // comparison can see the change.
  app.post(BOOK_PATH, async (request, reply) => {
    if (!request.isMultipart()) {
      return reply
        .code(415)
        .send({ code: "type", message: "只收 multipart/form-data / multipart/form-data only" });
    }

    let upload: BookUpload;
    try {
      // 书的上限是 64 MiB，与照片注册时的 8 MiB 不是一回事，所以这一次调用自带上限。
      // A book tops at 64 MiB, nothing like the photo's registered 8 MiB, so this call brings its own.
      upload = await readBookUpload(request.parts({ limits: { fileSize: BOOK_MAX_BYTES } }));
    } catch (error) {
      if (isFileTooLarge(error)) return reply.code(413).send(bookTooLargeBody());
      return reply.code(400).send({
        code: "multipart",
        message: `这个表单读不出来 / the form cannot be read: ${describe(error)}`,
      });
    }
    if (!upload.ok) return reply.code(upload.status).send({ code: upload.code, message: upload.message });

    const dir = booksDir(deps.configPath);
    await mkdir(dir, { recursive: true });
    const target = join(dir, upload.name);
    if ((await sizeOf(target)) !== upload.bytes.length) await writeFile(target, upload.bytes);
    return { name: upload.name, bytes: upload.bytes.length };
  });

  // 书库与设备上的书的对照：服务器那一份永远给；设备那一段读不到就只说原因（HTTP 仍 200）。
  // The library against the device's own books: the server's list is always given, and the device
  // section only names a reason it could not be read (HTTP stays 200).
  app.get(BOOKS_PATH, async () => {
    const server = await listStoredBooks(deps.configPath);
    const target = deviceTarget();
    const probe = await probeTransfer(target);
    if (!probe.ok) return { server, device: { ok: false, reason: probe.reason } };
    const listed = await listAllDeviceBooks(target);
    if (!listed.ok) return { server, device: { ok: false, reason: listed.reason } };
    return { server, device: { ok: true, freeBytes: probe.freeBytes, items: listed.items } };
  });

  // 同步：逐本推设备没有的、或者大小不同的书；一次最多 10 本，剩下的留给下一次。一本失败不
  // 中断其余，都记进 `failed`。设备不在传书页时一句人话，不是 500。
  // Sync: push the books the device lacks or holds at another size, at most 10 per call, leaving the
  // rest for next time. One failure never stops the others and each lands in `failed`. A device off
  // the Transfer page gets a plain sentence rather than a 500.
  app.post(BOOKS_SYNC_PATH, async () => {
    const target = deviceTarget();
    const probe = await probeTransfer(target);
    if (!probe.ok) return { ok: false, reason: probe.reason, hint: syncHint(probe.reason) };

    const listed = await listAllDeviceBooks(target);
    if (!listed.ok) return { ok: false, reason: listed.reason, hint: syncHint(listed.reason) };
    const onDevice = new Map(listed.items.map((item) => [item.name, item.size]));

    const skipped: string[] = [];
    const todo: { name: string }[] = [];
    for (const book of await listStoredBooks(deps.configPath)) {
      if (onDevice.get(book.name) === book.bytes) skipped.push(book.name);
      else todo.push({ name: book.name });
    }

    const batch = todo.slice(0, BOOK_SYNC_LIMIT);
    const remaining = todo.length - batch.length;
    const pushed: string[] = [];
    const failed: { name: string; reason: string }[] = [];
    for (const book of batch) {
      // 一本一读一推：10 本一起装着会是几百 MB。
      // One read and one push at a time: holding ten of them would be hundreds of MB.
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await readFile(join(booksDir(deps.configPath), book.name)));
      } catch (error) {
        failed.push({ name: book.name, reason: `read: ${describe(error)}` });
        continue;
      }
      // 空书是设备的硬约束（`uploadBook` 会抛），当失败记下来而不是让整次同步崩掉。
      // An empty book is a hard device constraint (`uploadBook` throws), so it is recorded as a
      // failure instead of taking the whole sync down.
      if (bytes.length === 0) {
        failed.push({ name: book.name, reason: "empty" });
        continue;
      }
      const result = await uploadBook(target, book.name, bytes, { overwrite: true });
      if (result.ok) pushed.push(book.name);
      else failed.push({ name: book.name, reason: result.reason });
    }
    return { ok: failed.length === 0, pushed, skipped, failed, remaining };
  });

  // 删服务器上的一本书，不动设备。名字走与上传同一套清洗，名字走过目录之外也删不到别处。
  // Deletes one book from the server and leaves the device alone. The name goes through the same
  // cleaning as an upload, so no name reaches outside the directory.
  app.delete(BOOK_PATH, async (request, reply) => {
    const query = (typeof request.query === "object" && request.query !== null ? request.query : {}) as Record<
      string,
      unknown
    >;
    const raw = query.name;
    if (typeof raw !== "string" || raw === "") {
      return reply.code(400).send({ code: "name", message: "缺少 name / name is required" });
    }
    const clean = bookName(raw);
    if (!clean.ok) return reply.code(clean.status).send({ code: clean.code, message: clean.message });
    try {
      await unlink(join(booksDir(deps.configPath), clean.name));
    } catch (error) {
      if (isNotFound(error)) {
        return reply
          .code(404)
          .send({ code: "missing", message: `服务器上没有这本书 / no such book: ${clean.name}` });
      }
      throw error;
    }
    return { ok: true, name: clean.name };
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

// 取色方式只有 `mono=1` 这一个开关；照片预览没有页码。
// The only colour switch is `mono=1`; a photo preview has no page number.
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

// 顺时针 90°：源 w×h → 新图 h×w；新图 (x, y) 取源 (y, h-1-x)。
// 90° clockwise: a w×h source becomes h×w, and the output pixel (x, y) reads source (y, h-1-x).
function rotateCw(
  gray: Uint8Array,
  width: number,
  height: number,
): { gray: Uint8Array; width: number; height: number } {
  const out = new Uint8Array(gray.length);
  for (let y = 0; y < width; y += 1) {
    for (let x = 0; x < height; x += 1) {
      out[y * height + x] = gray[(height - 1 - x) * width + y]!;
    }
  }
  return { gray: out, width: height, height: width };
}

/* ---- 照片 / Photos ---- */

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

// 插件把「文件数超过 files 上限」报成这个错误码，由路由折成 422 too_many。
// The plugin reports exceeding the `files` limit with this code; the route folds it into 422 too_many.
function isFilesLimit(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "FST_FILES_LIMIT";
}

function tooLargeBody(): { code: string; message: string } {
  return {
    code: "too_large",
    message: `照片上限 ${PHOTO_MAX_BYTES} 字节 / photos are capped at ${PHOTO_MAX_BYTES} bytes`,
  };
}

function tooManyBody(): { code: string; message: string } {
  return {
    code: "too_many",
    message: `一次最多上传 ${PHOTO_MAX_FILES} 个文件 / at most ${PHOTO_MAX_FILES} files per upload`,
  };
}

// 照片库错误 → 统一 JSON 错误应答。/ Photo store error to the uniform JSON error answer.
function sendPhotoError(reply: FastifyReply, error: PhotoStoreError): FastifyReply {
  return reply.code(error.status).send({ code: error.code, message: error.message });
}

/// 一组 multipart 段的读入结局。/ What reading one set of multipart parts concludes.
type MultipartParts = ReturnType<FastifyRequest["parts"]>;

/// 收下的一批照片与共用选项，或该回给调用方的失败。
/// A batch of accepted photos with shared options, or the failure the caller should answer with.
type PhotoUpload =
  | {
      ok: true;
      files: { fieldname: string; filename: string; bytes: Buffer }[];
      fit: PhotoFit;
      rotate: 0 | 90 | 180 | 270;
    }
  | { ok: false; status: number; code: string; message: string };

// 读一整组 multipart 段：收集全部名为 `file` 的文件段（最多 20 个），`fit` / `rotate` 在文件前后
// 都算；剩下的文件读掉丢弃。每段都读到尾 —— 提前 return 会让请求流悬着，连接收不了尾。
// Reads the whole set of multipart parts: collects every file part named `file` (up to 20) and
// `fit` / `rotate` count on either side of the files; surplus files are drained and dropped. Every
// part is read to its end — returning early leaves the request stream hanging and the connection
// never finishes.
async function readPhotoUpload(parts: MultipartParts): Promise<PhotoUpload> {
  let failure: { status: number; code: string; message: string } | null = null;
  const files: { fieldname: string; filename: string; bytes: Buffer }[] = [];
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

    // 文件段：只收字段名是 `file` 的，超出 20 个回 422 too_many；其余读掉丢弃。
    // A file part: only those named `file` are taken, more than 20 answers 422 too_many; the rest
    // are drained and dropped.
    if (failure !== null || part.fieldname !== IMAGE_FIELD) {
      await drainPart(part.file);
      continue;
    }
    if (files.length >= PHOTO_MAX_FILES) {
      failure = { ...tooManyBody(), status: 422 };
      await drainPart(part.file);
      continue;
    }
    const bytes = await part.toBuffer();
    files.push({ fieldname: part.fieldname, filename: part.filename, bytes });
  }

  if (failure !== null) return { ok: false, ...failure };
  if (files.length === 0) {
    return { ok: false, status: 400, code: "file", message: `缺少文件字段 ${IMAGE_FIELD} / missing the ${IMAGE_FIELD} field` };
  }
  return { ok: true, files, fit, rotate };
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

// GET 的应答就是盘上那份 JSON：键名即 config.json 的形状，与 PUT 收的形状对称。
// A GET answers with the JSON on disk: the keys are config.json's shape, the mirror of what PUT
// accepts.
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

/* ---- 书库 / Books ---- */

// 书库目录跟着配置文件走：`data/config.json` 的书在 `data/books/`。
// The book directory follows the config file: `data/config.json` keeps its books in `data/books/`.
function booksDir(configPath: string): string {
  return join(dirname(configPath), "books");
}

// 扩展名一律小写比较，`.TXT` 与 `.txt` 是同一类；没有点就是空串。
// Extensions compare lowercased, so `.TXT` and `.txt` are the same kind; no dot reads as empty.
function extensionOf(name: string): string {
  const at = name.lastIndexOf(".");
  return at < 0 ? "" : name.slice(at).toLowerCase();
}

// 书名清洗：先 basename 关在目录里，再把不认的字符换成 `_`，最后认扩展名与空名字。
// Cleans a book name: basename keeps it inside the directory, unknown characters become `_`, then
// the extension and a non-empty stem decide whether it is a book at all.
function bookName(raw: string): BookName {
  const flat = basename(raw).replace(BOOK_NAME_ILLEGAL, "_");
  const extension = extensionOf(flat);
  if (!BOOK_EXTENSIONS.includes(extension)) {
    return {
      ok: false,
      status: 415,
      code: "type",
      message: `只收 .txt / .epub，收到 ${flat === "" ? "空" : flat} / only .txt and .epub, got ${flat === "" ? "none" : flat}`,
    };
  }
  const stem = flat.slice(0, flat.length - extension.length).trim();
  if (stem === "" || stem === "." || stem === "..") {
    return { ok: false, status: 400, code: "name", message: `书名不能为空 / the book name cannot be empty: ${raw}` };
  }
  return { ok: true, name: `${stem}${extension}` };
}

// 盘上服务器那一侧的书：扩展名认得的那些，按名字排序。目录不存在是空表而非 500。
// The server-side books on disk: the recognised extensions, sorted by name. A missing directory is
// an empty list, not a 500.
async function listStoredBooks(configPath: string): Promise<{ name: string; bytes: number; modified: number }[]> {
  const dir = booksDir(configPath);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const books: { name: string; bytes: number; modified: number }[] = [];
  for (const name of names) {
    if (!BOOK_EXTENSIONS.includes(extensionOf(name))) continue;
    try {
      const info = await stat(join(dir, name));
      if (!info.isFile()) continue;
      books.push({ name, bytes: info.size, modified: Math.round(info.mtimeMs) });
    } catch {
      // 正好被删掉：跳过这一条。/ Removed in between: skip this row.
      continue;
    }
  }
  books.sort((left, right) => left.name.localeCompare(right.name));
  return books;
}

// 翻完设备的每一页：`/books` 一页 16 条，第一页带着总页数。中途任何一页读不到都当读不到。
// Walks every device page: `/books` answers 16 entries at a time and page one carries the count. A
// page that cannot be read leaves the whole listing unreadable.
async function listAllDeviceBooks(target: TransferTarget): Promise<DeviceBooks> {
  const first = await listBooks(target, { page: 0 });
  if (!first.ok) return { ok: false, reason: first.reason };
  const items = [...first.items];
  for (let page = 1; page < first.pages; page += 1) {
    const next = await listBooks(target, { page });
    if (!next.ok) return { ok: false, reason: next.reason };
    items.push(...next.items);
  }
  return { ok: true, items };
}

// 同步失败时说给人听的一句，按原因区分：不在传书页要切页，读不到要查网络。
// The one sentence a failed sync shows, by reason: switch pages when the device is elsewhere,
// check the network when it cannot be read.
function syncHint(reason: string): string {
  if (reason === "not_transfer") return "请把设备切到传书页";
  if (reason === "unreachable") return "读不到设备，检查是否同一网络";
  return "设备暂时不可用，稍后再试";
}

// 文件大小；不存在时给 -1，调用方据此决定要不要重写。
// A file's size, or -1 when it is missing, so the caller can decide whether to rewrite it.
async function sizeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return -1;
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

function bookTooLargeBody(): { code: string; message: string } {
  return {
    code: "too_large",
    message: `单本书上限 ${BOOK_MAX_BYTES} 字节 / books are capped at ${BOOK_MAX_BYTES} bytes`,
  };
}

/// 收下的书，或该回给调用方的失败。/ The book that was accepted, or the failure the caller should answer with.
type BookUpload =
  | { ok: true; name: string; bytes: Buffer }
  | { ok: false; status: number; code: string; message: string };

/// 清洗过的书名，或该回给调用方的失败。/ A cleaned book name, or the failure the caller should answer with.
type BookName =
  | { ok: true; name: string }
  | { ok: false; status: number; code: string; message: string };

/// 设备上一整份书目，或者读不到的原因。/ The device's whole listing, or why it could not be read.
type DeviceBooks = { ok: true; items: { name: string; size: number }[] } | { ok: false; reason: string };

// 读一整组 multipart 段，只取第一个叫作 `file` 的文件段，其余读掉丢弃；每段都读到尾，
// 否则剩下的请求体没人读，连接收不了尾。
// Reads the whole set of multipart parts, taking only the first file part named `file` and draining
// the rest; every part is read to its end or nothing consumes the rest and the connection hangs.
async function readBookUpload(parts: MultipartParts): Promise<BookUpload> {
  let failure: { status: number; code: string; message: string } | null = null;
  let bytes: Buffer | null = null;
  let name = "";

  for await (const part of parts) {
    // 书的表单只有文件那一段，字段读掉即可。
    // A book's form holds only the file part, so fields are drained.
    if (part.type === "field") continue;
    if (bytes !== null || failure !== null || part.fieldname !== BOOK_FIELD) {
      await drainPart(part.file);
      continue;
    }
    // 名字不认得就不必收下 64 MiB：读掉这一段，直接回失败。
    // An unrecognised name needs no 64 MiB taken in: drain the part and answer the failure.
    const clean = bookName(part.filename);
    if (!clean.ok) {
      failure = { status: clean.status, code: clean.code, message: clean.message };
      await drainPart(part.file);
      continue;
    }
    bytes = await part.toBuffer();
    name = clean.name;
  }

  if (failure !== null) return { ok: false, status: failure.status, code: failure.code, message: failure.message };
  if (bytes === null) {
    return { ok: false, status: 400, code: "file", message: `缺少文件字段 ${BOOK_FIELD} / missing the ${BOOK_FIELD} field` };
  }
  return { ok: true, name, bytes };
}
