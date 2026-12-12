/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：常驻服务的路由与服务装配：配置读写、手动推一拍、读设备状态、出预览图、托管网页壳，
 * 外加把渲染、推送、调度器接到一起。除 `GET /api/health` 外每条 `/api` 路由都要过口令；
 * 静态文件没有秘密，免鉴权。不 listen、不读时钟（用注入的 now）、不直接碰网络（推送与状态都走
 * device/client）。
 *
 * English: The resident service's routes and wiring: read/write the config, push once by hand,
 * read the device state, paint the preview and serve the page shell, plus hooking rendering,
 * pushing and the scheduler together. Every `/api` route but `GET /api/health` passes the password
 * check; static files hold no secrets and skip it. Nothing here listens, reads a clock (the
 * injected `now` is used) or touches the network directly — pushing and state go through
 * device/client.
 *
 * 冻结：调度器把配置当快照，所以改配置只能 stop() 旧的再 createScheduler() 新建，不能原地改。
 * Frozen: The scheduler treats its config as a snapshot, so a config change stops the old one and
 * creates a new scheduler; it is never mutated in place.
 */

import { access, readFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { fileURLToPath } from "node:url";

import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";

import { ConfigError, loadConfig, parseConfig, saveConfig } from "../app/config.js";
import type { AppConfig } from "../app/config.js";
import { createScheduler } from "../app/scheduler.js";
import type { RunOutcome, Scheduler } from "../app/scheduler.js";
import { pushPages, readState } from "../device/client.js";
import type { DeviceTarget } from "../device/client.js";
import { grayTo1bpp } from "../render/bits.js";
import { PaintError, paintPages } from "../render/paint.js";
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

/// 建 Fastify 实例（不 listen），测试用 `app.inject()`。
/// Builds a Fastify instance without listening, so tests can use `app.inject()`.
export async function buildApp(deps: ServerDeps): Promise<FastifyInstance> {
  const app = Fastify({ bodyLimit: BODY_LIMIT_BYTES });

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

  // 预览图：服务端渲染出来的那一帧，给人看。灰阶是默认；`mono=1` 按设备阈值压成黑白再展开。
  // 渲染失败一律折成 500：字体缺失是运维要动手的那一种，message 里已经写清该装什么。
  // The preview is the frame the server painted, for human eyes. Gray levels by default; `mono=1`
  // splits them at the device threshold and expands back. A paint failure folds into a 500: a
  // missing font is the operator-actionable case and the message already names what to install.
  app.get(PREVIEW_PATH, async (request, reply) => {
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
  return { page, mode: query.mono === "1" ? "mono" : "gray" };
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
