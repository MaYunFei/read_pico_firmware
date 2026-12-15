/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：网页壳与预览图的路由测试。验七件事：静态资源免鉴权且不被 JSON 内容类型钩子污染、
 * 预览图要过口令且回的是真 PNG、页码越界报 `page`、`/api/health` 不回归，以及网页壳接上了
 * 后端（四栏与时钟栏预览在 HTML 里、10 s 轮询在脚本里、口令不落持久存储、已无看板编辑器）。
 * 后半段是页面模型 `web/model.js` 的真单测：校验报出 `blocks[i].items[j].text` 路径、
 * `fromJson(toJson())` 往返、`toJson` 出 snake_case。
 * 全部走 `app.inject()` 与 Node 里直接 import，不占端口、不连真机、不连网。
 *
 * English: Route tests for the page shell and the preview. Seven things are checked: static assets
 * skip the password check and escape the JSON content-type hook, the preview passes the password
 * check and answers with a real PNG, an out-of-range page reports `page`, `/api/health` does not
 * regress, and the page shell is wired to the backend (four panes and the clock pane's preview in
 * the HTML, the 10 s poll in the script, the password out of persistent storage, no dashboard editor
 * left). The second half unit-tests the page model `web/model.js`: validation reports a
 * `blocks[i].items[j].text` path, `fromJson(toJson())` round-trips, and `toJson` emits snake_case.
 * Everything goes through `app.inject()` and a plain Node import: no port, no device, no network.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { FastifyInstance } from "fastify";

import { buildApp } from "../src/server/routes.js";

/// 测试用的口令：设了口令，非回环地址不给口令就必须 401。
/// The test password: with one set, a non-loopback caller without it must get a 401.
const PASSWORD = "s3cret";

/// 非回环地址，模拟从内网另一台机器来的请求。
/// A non-loopback address, standing in for a request from another machine on the LAN.
const REMOTE_ADDRESS = "10.0.0.7";

/// 页面模型的地址：编译产物在 dist/test/，源码在 web/，从本文件往上两级就是它。
/// Where the page model lives: the build output sits in dist/test/ and the source in web/,
/// so it is two levels up from this file.
const MODEL_URL = new URL("../../web/model.js", import.meta.url).href;

/// 页面模型的形状（只写测试用到的部分）。
/// The page model's shape, limited to what the tests touch.
type ModelItem = { text: string; detail: string; done?: boolean; status?: string };
type ModelBlock =
  | { type: "text"; heading: string; body: string }
  | { type: "list" | "cards"; heading: string; items: ModelItem[] };
type Model = {
  title: string;
  subtitle: string;
  footer: string;
  fontSize: string;
  blocks: ModelBlock[];
  extras: Record<string, unknown>;
};
type Problem = { path: string; message: string };
type PageModel = {
  fromJson(json: unknown): Model;
  toJson(model: Model): Record<string, unknown>;
  validate(model: Model): Problem[];
};

// 纯函数、无状态：整个文件 import 一次。
// Pure functions with no state, so one import serves the whole file.
const pageModel = (await import(MODEL_URL)) as unknown as PageModel;

/// 一个临时配置目录里的服务；跑完关服务并删目录，不留给下一个用例。
/// A service over a throwaway config directory; it is closed and the directory removed afterwards.
async function withApp(run: (app: FastifyInstance) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "readpico-web-"));
  const app = await buildApp({
    configPath: join(directory, "dashboard.json"),
    auth: { password: PASSWORD, trustLocalhost: false, trustLan: false },
    weather: async () => null,
  });
  try {
    await run(app);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
}

// `Basic readpico:<password>` 的头取值，与服务端的解码对称。
// The `Basic readpico:<password>` header value, the mirror of the server's decoding.
function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`readpico:${password}`, "utf8").toString("base64")}`;
}

/// 页面脚本的两段取值文案函数：整段包在 IIFE 里、不导出，测试只能取源码跑。
/// The page script's two value-text helpers: the file is one IIFE with no exports, so the tests
/// lift their source text and run it.
type Formatting = {
  formatTime(at: unknown): string;
  outcomeText(outcome: unknown, at: unknown): string;
};

/// 按名字截出一个完整函数声明，从 `function` 到它自己的缩进闭合符。
/// Cut one whole function declaration out by name, from `function` to its own indented brace.
function liftFunction(source: string, name: string): string {
  const pattern = new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}`);
  const found = pattern.exec(source);
  assert.ok(found, `${name}() 不在 app.js 里 / ${name}() is missing from app.js`);
  return found[0];
}

/// 把两段函数放进沙箱，返回可直接调用的对象。
/// Put the two helpers in a sandbox and hand back something callable.
function loadFormatting(source: string): Formatting {
  const code = [
    liftFunction(source, "formatTime"),
    liftFunction(source, "outcomeText"),
    "return { formatTime: formatTime, outcomeText: outcomeText };",
  ].join("\n");
  return new Function(code)() as Formatting;
}
/// 降级文案的两个函数：同样在 IIFE 里、不导出，测试只能取源码跑。
/// The two degraded-line helpers: also inside the IIFE and unexported, so the tests lift the source.
type Degraded = {
  degradedReason(outcome: unknown): string;
  degradedText(device: unknown, now: number): string;
};
function loadDegraded(source: string): Degraded {
  const code = [
    liftFunction(source, "degradedReason"),
    liftFunction(source, "degradedText"),
    "return { degradedReason: degradedReason, degradedText: degradedText };",
  ].join("\n");
  return new Function(code)() as Degraded;
}
test("GET /app.js 降级文案：没成功过 / N 分钟未更新 / 400 指向朝向，class 与样式规则都在", async () => {
  await withApp(async (app) => {
    const js = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });
    assert.equal(js.statusCode, 200);
    const degraded = loadDegraded(js.body);
    const at = Date.UTC(2026, 0, 2, 3, 4, 5);
    // 起来后一次都没成功：不给分钟数（那会算成 1970 年以来的分钟）；健康度跨配置重建保留，
    // 所以只说「服务启动后尚未推送」，不说「设备从来没成功过」。
    // Nothing succeeded since start: no minute count, which would count from 1970; health survives a
    // config rebuild, so the line says nothing has been pushed since the service started rather
    // than that the device has never been pushed to.
    // 起来后一次都没与设备确认同步：不给分钟数（那会算成 1970 年以来的分钟）；健康度跨配置重建保留，
    // 所以只说「服务启动后尚未确认」，不说「设备从来没成功过」。
    // Nothing has been confirmed in sync since start: no minute count, which would count from 1970;
    // health survives a config rebuild, so the line says nothing has been confirmed since the service
    // started rather than that the device has never been pushed to.
    const never = degraded.degradedText({ health: { consecutiveFailures: 3, lastInSyncAt: 0 }, lastOutcome: null }, at);
    assert.match(never, /还没有与设备同步过（服务启动后尚未确认设备状态）/);
    assert.doesNotMatch(never, /设备还没成功更新过/);
    assert.doesNotMatch(never, /设备还没有成功推送过/);
    assert.doesNotMatch(never, /1970/);
    // 40 分钟没更新：N 是 40，原因翻成朝向那句（真机上就是 400 + 横竖屏对不上）。
    // 40 minutes without an update: N is 40 and the reason becomes the gear line (the 400 hit in the field).
    const bad = { status: "push_failed", reason: "http_error", message: "page 1: 400 400 Bad Request" };
    const stale = degraded.degradedText(
      { health: { consecutiveFailures: 40, lastInSyncAt: at }, lastOutcome: bad },
      at + 40 * 60 * 1000,
    );
    assert.match(stale, /设备已 40 分钟未更新/);
    assert.match(stale, /朝向与内容源不一致/);
    // 括号配对：全角开、全角收，整句不留半角右括号。
    // Brackets pair up: a full-width opener and closer, with no half-width closer in the line.
    assert.ok(
      stale.includes("（") && stale.includes("）") && !stale.includes(")"),
      `括号未配对 / brackets do not pair: ${stale}`,
    );
    assert.match(stale, /）$/);
    // 真机那一拍的样子：设备离线但已经有健康度，原因要说「设备离线」，不是「还没有推送记录」。
    // The shape the field hit: the device is offline but health exists, so the reason must read
    // "the device is offline" rather than "no push record yet".
    const offline = degraded.degradedText(
      {
        health: { consecutiveFailures: 4, lastInSyncAt: at },
        lastOutcome: { status: "skipped", reason: "unreachable" },
      },
      at + 5 * 60 * 1000,
    );
    assert.equal(offline, "设备已 5 分钟未更新（设备离线）");
    // 刚过阈值也要说 1 分钟，不说 0。
    // Just past the threshold the line still says one minute, never zero.
    const fresh = degraded.degradedText(
      { health: { consecutiveFailures: 3, lastInSyncAt: at }, lastOutcome: null },
      at + 1000,
    );
    assert.match(fresh, /设备已 1 分钟未更新/);
    // 原因：离线说「设备离线」，认不得的原样透出。
    // The reason: unreachable says so, and anything unrecognised passes through as is.
    assert.equal(degraded.degradedReason({ status: "skipped", reason: "unreachable" }), "设备离线");
    assert.equal(degraded.degradedReason({ status: "skipped", reason: "not_canvas" }), "not_canvas");
    // 状态条真加了 class，样式表里有那一条着色规则，且用的是现有变量。
    // The strip really takes the class, the stylesheet carries the one colour rule, on the existing var.
    assert.match(js.body, /还没有与设备同步过（服务启动后尚未确认设备状态）/);
    // 模板片段：全角开、全角收，中间夹 degradedReason()；整句只有中文，不再带英文后缀。
    // The template fragment opens and closes in full width around degradedReason(); the line is
    // Chinese-only and no longer carries an English suffix.
    assert.match(
      js.body,
      /分钟未更新（"[^;]*degradedReason\(device \? device\.lastOutcome : null\)[^;]*"）/,
    );
    assert.doesNotMatch(js.body, /no update for/);
    assert.match(js.body, /classList\.add\("degraded"\)/);
    assert.match(js.body, /classList\.remove\("degraded"\)/);
    const css = await app.inject({ method: "GET", url: "/style.css", remoteAddress: REMOTE_ADDRESS });
    assert.equal(css.statusCode, 200);
    assert.match(css.body, /\.statusline #last-push\.degraded/);
    assert.match(css.body, /var\(--bad\)/);
  });
});

test("GET / 免鉴权，回来的是 HTML", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /text\/html/);
    assert.match(response.body, /id="preview"/);
  });
});

test("GET /style.css 免鉴权，内容类型是 CSS 不是 JSON", async () => {
  await withApp(async (app) => {
    const response = await app.inject({
      method: "GET",
      url: "/style.css",
      remoteAddress: REMOTE_ADDRESS,
    });

    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /text\/css/);
    assert.doesNotMatch(String(response.headers["content-type"]), /json/);
  });
});

test("GET /style.css 不再有看板编辑器与看板栏两栏规则", async () => {
  await withApp(async (app) => {
    const response = await app.inject({
      method: "GET",
      url: "/style.css",
      remoteAddress: REMOTE_ADDRESS,
    });

    assert.equal(response.statusCode, 200);
    const css = response.body;

    // 编辑器、区块与清单行的样式都已随编辑器删掉。
    // The editor, its blocks and its list rows are gone with the editor.
    assert.doesNotMatch(css, /\.editor/);
    assert.doesNotMatch(css, /\.blocks/);
    assert.doesNotMatch(css, /\.item-actions/);
    // 看板栏两栏的断点也不在了。
    // The Dashboard pane's two-column breakpoint is gone too.
    assert.doesNotMatch(css, /data-pane="dashboard"/);
    assert.doesNotMatch(css, /@media \(min-width: 1024px\)/);
  });
});

test("GET /app.js 免鉴权，内容类型是 JS 不是 JSON", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /javascript/);
    assert.doesNotMatch(String(response.headers["content-type"]), /json/);
  });
});

test("GET / 不再有看板编辑器：没有区块看板字样，也没有 editor-form", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.doesNotMatch(response.body, /区块看板/);
    assert.doesNotMatch(response.body, /id="editor-form"/);
    assert.doesNotMatch(response.body, /保存并预览/);
  });
});

test("GET /app.js 不再碰 /api/dashboard，且不碰 localStorage", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.doesNotMatch(response.body, /\/api\/dashboard/);
    assert.doesNotMatch(response.body, /from "\.\/model\.js"/);
    assert.doesNotMatch(response.body, /localStorage/);
  });
});

test("GET /app.js 每 10 s 轮询状态，并在 visibilitychange 时暂停与补一次", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /10000/);
    assert.match(response.body, /visibilitychange/);
  });
});

test("GET /api/preview.png 未带口令 → 401；带正确 Basic → 200 且是真 PNG", async () => {
  await withApp(async (app) => {
    const refused = await app.inject({
      method: "GET",
      url: "/api/preview.png",
      remoteAddress: REMOTE_ADDRESS,
    });
    assert.equal(refused.statusCode, 401);

    const allowed = await app.inject({
      method: "GET",
      url: "/api/preview.png",
      remoteAddress: REMOTE_ADDRESS,
      headers: { authorization: basicAuth(PASSWORD) },
    });
    assert.equal(allowed.statusCode, 200);
    assert.match(String(allowed.headers["content-type"]), /image\/png/);
    assert.equal(String(allowed.headers["cache-control"]), "no-store");
    assert.deepEqual([...allowed.rawPayload.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.ok(allowed.rawPayload.length > 1000, `PNG 只有 ${allowed.rawPayload.length} 字节 / too small`);
  });
});

test("GET /api/preview.png：默认 clock 源忽略 page 参数，page=2 与 page=-1 仍 200 横版", async () => {
  await withApp(async (app) => {
    // 横版时钟只有一个页面，page 不参与：越界或负值都直接忽略。
    // The landscape clock has one page and page plays no part, so out-of-range and negative values
    // are ignored.
    for (const page of ["2", "-1"]) {
      const response = await app.inject({
        method: "GET",
        url: `/api/preview.png?page=${page}`,
        remoteAddress: REMOTE_ADDRESS,
        headers: { authorization: basicAuth(PASSWORD) },
      });
      assert.equal(response.statusCode, 200);
      assert.match(String(response.headers["content-type"]), /image\/png/);
      assert.equal(response.rawPayload.readUInt32BE(16), 1216);
      assert.equal(response.rawPayload.readUInt32BE(20), 684);
    }
  });
});

test("GET /api/preview.png?mono=1 在默认 clock 源下仍 200 PNG（横版）", async () => {
  await withApp(async (app) => {
    const response = await app.inject({
      method: "GET",
      url: "/api/preview.png?mono=1",
      remoteAddress: REMOTE_ADDRESS,
      headers: { authorization: basicAuth(PASSWORD) },
    });

    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /image\/png/);
    assert.deepEqual([...response.rawPayload.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(response.rawPayload.readUInt32BE(16), 1216);
    assert.equal(response.rawPayload.readUInt32BE(20), 684);
    assert.ok(response.rawPayload.length > 1000, `PNG 只有 ${response.rawPayload.length} 字节 / too small`);
  });
});

test("GET /api/health 仍免鉴权 200（回归）", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/api/health", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.equal((response.json() as { ok: boolean }).ok, true);
  });
});

test("GET / 脚本走 module，且不再有编辑器表单", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.doesNotMatch(response.body, /<form id="editor-form"/);
    assert.match(response.body, /<script type="module" src="\/app\.js">/);
  });
});

test("GET /model.js 免鉴权，内容类型是 JS，且导出 validate", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/model.js", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /javascript/);
    assert.match(response.body, /export function validate/);
  });
});

test("GET /app.js 不再用原生 required 拦保存，也不再 import model.js", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.doesNotMatch(response.body, /\.required\s*=/);
    assert.doesNotMatch(response.body, /from "\.\/model\.js"/);
  });
});

test("model.validate 对空条目报出 blocks[2].items[0].text", () => {
  const model = pageModel.fromJson({
    title: "今日安排",
    font_size: "standard",
    blocks: [
      { type: "text", heading: "提醒", body: "带伞" },
      { type: "text", body: "" },
      { type: "list", heading: "待办", items: [{ text: "" }] },
    ],
  });

  const problems = pageModel.validate(model);

  assert.equal(problems.length, 1);
  assert.equal(problems[0].path, "blocks[2].items[0].text");
  assert.match(problems[0].message, /block 3 item 1 needs text/);
});

test("model.validate 对空标题报 title，只有空白也算空", () => {
  const model = pageModel.fromJson({ title: "  ", blocks: [] });

  assert.deepEqual(
    pageModel.validate(model).map((problem) => problem.path),
    ["title"],
  );
});

test("model 往返：fromJson(toJson(model)) 保住 font_size / done / status", () => {
  const original: Model = {
    title: "今日安排",
    subtitle: "3 件事",
    footer: "第 1 页",
    fontSize: "large",
    blocks: [
      { type: "text", heading: "提醒", body: "下雨\n带伞" },
      { type: "list", heading: "待办", items: [{ text: "买菜", detail: "菜场", done: true }] },
      { type: "cards", heading: "进度", items: [{ text: "写卡", detail: "", status: "进行中" }] },
    ],
    extras: {},
  };

  assert.deepEqual(pageModel.fromJson(pageModel.toJson(original)), original);
});

test("model.toJson 出 snake_case，device_clock 原样带回", () => {
  const model = pageModel.fromJson({
    title: "今日安排",
    font_size: "small",
    device_clock: { rect: [1, 2, 3, 4], time_px: 40 },
    blocks: [],
  });

  const json = pageModel.toJson(model);

  assert.equal(json.font_size, "small");
  assert.deepEqual(json.device_clock, { rect: [1, 2, 3, 4], time_px: 40 });
  assert.equal(json.fontSize, undefined);
});

test("GET / 带照片上传块：多选、拖拽区、大图查看与轮播设置都在", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    const html = response.body;
    // 多选与 HEIC 都在 accept 里，文案写明单张上限。
    // Multiple selection and HEIC are in accept, and the copy states the per-file limit.
    assert.match(html, /id="photo-file"[^>]*multiple/);
    assert.match(html, /id="photo-file"[^>]*accept="[^"]*heic/);
    assert.match(html, /id="photo-drop"/);
    assert.match(html, /50 MB/);
    // 大图查看与轮播设置的控件各就各位。
    // The viewer and slideshow controls are all present.
    assert.match(html, /id="photo-viewer"[^>]*hidden/);
    assert.match(html, /id="photo-order"/);
    assert.match(html, /id="photo-slideshow-seconds"/);
    assert.match(html, /id="photo-view-delete"/);
    assert.match(html, /设为定时内容/);
    assert.match(html, /id="result"/);
    // 旧的选中行操作块已删。
    // The old selection action block is gone.
    assert.doesNotMatch(html, /id="photo-actions"/);
  });
});

test("GET /app.js 上传走 /api/image，设内容源走 /api/config，列表走 /api/images", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    const js = response.body;
    assert.match(js, /\/api\/image/);
    assert.match(js, /\/api\/images/);
    assert.match(js, /FormData/);
    // 设内容源时只改 push 里两格，配置其余部分从盘上取回原样带回去。
    // Setting the source changes two cells of `push`; the rest of the config comes off the disk.
    assert.match(js, /source: "image"/);
    assert.doesNotMatch(js, /alert\(/);
    // 拖拽上传、缩略图与大图取图、删除、轮播设置与 object URL 释放。
    // Drag-and-drop upload, thumbnail/view fetches, delete, slideshow settings and object URL release.
    assert.match(js, /dataTransfer/);
    assert.match(js, /drop/);
    assert.match(js, /\/api\/image\//);
    assert.match(js, /"\/thumb"/);
    assert.match(js, /"\/view"/);
    assert.match(js, /DELETE/);
    assert.match(js, /slideshowSeconds/);
    assert.match(js, /order/);
    assert.match(js, /URL\.revokeObjectURL/);
    // 不再有只列前 5 张的限制。
    // The five-row listing cap is gone.
    assert.doesNotMatch(js, /PHOTO_LIST_LIMIT/);
    assert.doesNotMatch(js, /slice\(0, 5\)/);
  });
});

test("GET /style.css 带照片卡的样式，且栏切换靠 pane 的 active 态", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/style.css", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /\.card-photo\s*\{/);
    assert.match(response.body, /\.pane\[data-active\]/);
    // 拖拽区、缩略图宫格、大图查看与轮播设置的样式块，大图最大宽 100%。
    // Style blocks for the drop zone, thumbnail grid, viewer and slideshow, with the viewer capped at
    // 100% wide.
    assert.match(response.body, /\.photo-drop\s*\{/);
    assert.match(response.body, /\.photo-drop\.drag\s*\{/);
    assert.match(response.body, /\.photo-grid\s*\{/);
    assert.match(response.body, /\.photo-tile\s*\{/);
    assert.match(response.body, /\.photo-thumb\s*\{/);
    assert.match(response.body, /\.photo-viewer\s*\{[^}]*max-width:\s*100%/);

    const page = await app.inject({ method: "GET", url: "/", remoteAddress: REMOTE_ADDRESS });

    assert.equal(page.statusCode, 200);
    assert.match(page.body, /data-pane="photo"/);
  });
});

/* ---- 顶部四栏 / The four top sections ---- */

test("GET / 分成四栏：四个 pane 与一个立即推送按钮", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    // 四栏各一个 pane，第一个（时钟）默认展开。
    // One pane per section, the first one (clock) open by default.
    assert.match(response.body, /data-pane="clock"/);
    assert.match(response.body, /data-pane="photo"/);
    assert.match(response.body, /data-pane="books"/);
    assert.match(response.body, /data-pane="device"/);
    assert.match(response.body, /data-pane="clock"[^>]*data-active/);
    assert.doesNotMatch(response.body, /data-pane="dashboard"/);
    assert.match(response.body, /id="push"/);
  });
});

test("GET /app.js 带栏切换：showPane 与 hashchange", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /function showPane\(/);
    assert.match(response.body, /hashchange/);
  });
});

/* ---- 书库卡 / The book card ---- */

test("GET / 带书库卡：选文件的 input 与状态行、列表容器都在", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /书库/);
    // 只接受这两种书，与后端的扩展名白名单一致。
    // Only these two kinds, matching the backend's extension whitelist.
    assert.match(response.body, /accept="\.txt,\.epub,text\/plain,application\/epub\+zip"/);
    assert.match(response.body, /id="book-upload"/);
    assert.match(response.body, /id="book-sync"/);
    assert.match(response.body, /id="books-device"/);
    assert.match(response.body, /id="books-result"/);
  });
});

test("GET /app.js 上传走 POST /api/book、同步走 POST /api/books/sync", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /"\/api\/book"/);
    assert.match(response.body, /"\/api\/books\/sync"/);
    assert.match(response.body, /"\/api\/books"/);
    // 三种设备状态各对应一句人话，遥测页拿到的 reason 直接落在这里。
    // Each of the three device states has its own sentence, keyed off the reason the API returns.
    assert.match(response.body, /not_transfer/);
    assert.match(response.body, /设备已有/);
    assert.match(response.body, /只在服务器/);
    assert.match(response.body, /大小不同/);
  });
});

test("GET /style.css 有书库卡的位置与书行样式", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/style.css", remoteAddress: REMOTE_ADDRESS });

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /\.card-books/);
    assert.match(response.body, /\.book-status/);
  });
});

/* ---- 两栏 / Two columns ---- */

test("GET / 照片与书库卡带两栏容器，且不再带英文副文", async () => {
  await withApp(async (app) => {
    const page = await app.inject({ method: "GET", url: "/", remoteAddress: REMOTE_ADDRESS });

    assert.equal(page.statusCode, 200);
    // 照片与书库两张卡内部各有一个两栏容器与两个 pane。
    // Both the photo and the book card hold one two-column container with two panes in it.
    assert.match(page.body, /class="card-split"/);
    assert.match(page.body, /class="card-pane"/);
    // 静态壳只留中文，英文副文元素不再存在。
    // The static shell is Chinese-only, so no English sub-label element remains.
    assert.doesNotMatch(page.body, /class="(?:title|tab|btn)-en"|class="en"/);

    const css = await app.inject({ method: "GET", url: "/style.css", remoteAddress: REMOTE_ADDRESS });

    assert.equal(css.statusCode, 200);
    // 只给英文副文用的样式块一并删除。
    // The rules that only served the English sub-labels are gone too.
    assert.doesNotMatch(css.body, /\.(?:title|tab|btn)-en|\.en\b/);
  });
});

/* ---- tab 键盘操作 / Keyboard on the tablist ---- */

test("GET /style.css 里 [hidden] 压过布局类；GET /app.js 带 tab 方向键", async () => {
  await withApp(async (app) => {
    const css = await app.inject({ method: "GET", url: "/style.css", remoteAddress: REMOTE_ADDRESS });

    assert.equal(css.statusCode, 200);
    // `.buttons` 这类块自带 display，靠属性优先的 reset 才能真的藏起来。
    // Blocks like `.buttons` carry their own display, so only an attribute-first reset hides them.
    assert.match(css.body, /\[hidden\]/);
    assert.match(css.body, /display: none !important/);

    const js = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });

    assert.equal(js.statusCode, 200);
    // 方向键在四栏之间移动，roving tabindex 让 Tab 键只停在选中的那一栏。
    // The arrow keys move across the four sections, and the roving tabindex leaves only the
    // selected section in the Tab order.
    assert.match(js.body, /ArrowRight/);
    assert.match(js.body, /tabIndex/);
  });
});

test("GET /app.js 把 0、负数与 null 当成「没有时间」，状态条不再出现 1970", async () => {
  await withApp(async (app) => {
    const js = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });

    assert.equal(js.statusCode, 200);
    const formatting = loadFormatting(js.body);

    // 三种「没有」都答破折号：容器刚重启时 `lastAttemptAt` 就是 0。
    // All three absences answer a dash; `lastAttemptAt` is 0 right after a container restart.
    assert.equal(formatting.formatTime(0), "—");
    assert.equal(formatting.formatTime(-1), "—");
    assert.equal(formatting.formatTime(null), "—");

    // 没有推送记录时不拼时间后缀，既不出 1970，也不出「还没有推送记录 · —」。
    // With no push recorded no time suffix is appended: neither 1970 nor a dangling dash.
    assert.equal(formatting.outcomeText(null, 0), "还没有推送记录");
    assert.equal(formatting.outcomeText(null, null), "还没有推送记录");
    assert.doesNotMatch(formatting.outcomeText(null, 0), /1970/);

    // 有真时间时照旧带上：只验形状，具体串随运行环境的 locale 变。
    // A real timestamp still rides along; only the shape is checked, since the exact wording
    // follows the runtime's locale.
    const at = Date.UTC(2026, 0, 2, 3, 4, 5);
    const time = formatting.formatTime(at);
    assert.notEqual(time, "—");
    assert.match(time, / · /);

    const pushed = formatting.outcomeText({ status: "pushed", pages: 3 }, at);
    assert.match(pushed, /已推送 3 页/);
    assert.match(pushed, / · /);
    assert.doesNotMatch(pushed, / —/);
  });
});
test("GET / 带内容源切换条：只有一个时钟 data-source、提示行与带方向的预览", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/", remoteAddress: REMOTE_ADDRESS });
    assert.equal(response.statusCode, 200);
    const html = response.body;
    // 切换条只剩时钟一个 chip，默认就是它。
    // The bar carries only the clock chip now, and it is selected by default.
    assert.match(html, /class="source-bar"/);
    assert.match(html, /data-source="clock" aria-pressed="true"/);
    assert.doesNotMatch(html, /data-source="dashboard"/);
    assert.doesNotMatch(html, /data-source="clock" aria-pressed="false"/);
    assert.match(html, /id="source-note"/);
    // 预览自带初始方向（时钟是横版），脚本随后按源改写。
    // The preview starts out with an orientation (landscape for the clock) the script then rewrites per
    // source.
    assert.match(html, /id="preview"[^>]*data-orientation="landscape"/);
  });
});
test("GET /app.js 带内容源：loadSource 读 push.source，setSource 走 PUT", async () => {
  await withApp(async (app) => {
    const js = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });
    assert.equal(js.statusCode, 200);
    assert.match(js.body, /function loadSource\(\)/);
    assert.match(js.body, /function setSource\(next\)/);
    assert.match(js.body, /\/api\/preview\.png/);
    // 时钟看板的源名与横竖方向都要在脚本里出现，否则按钮点下去没有反应。
    // The clock source and both orientations must be in the script, or the button does nothing.
    assert.match(js.body, /"clock"/);
    assert.match(js.body, /data-orientation|dataset\.orientation/);
    assert.match(js.body, /aria-pressed/);
  });
});
test("GET /style.css 按内容源的朝向给预览比例，横版在窄屏按宽度封顶", async () => {
  await withApp(async (app) => {
    const css = await app.inject({ method: "GET", url: "/style.css", remoteAddress: REMOTE_ADDRESS });
    assert.equal(css.statusCode, 200);
    assert.match(css.body, /\.preview\[data-orientation="landscape"\]\s*\{[^}]*aspect-ratio:\s*1216 \/ 684/);
    assert.match(css.body, /\.preview\[data-orientation="portrait"\]\s*\{[^}]*aspect-ratio:\s*684 \/ 1216/);
    assert.match(css.body, /\.source-bar\s*\{/);
    assert.match(css.body, /\.source\[aria-pressed="true"\]/);
  });
});
test("GET / 带设备屏幕卡：画面 img、刷新按钮与三个 data-gear 档位", async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: "GET", url: "/", remoteAddress: REMOTE_ADDRESS });
    assert.equal(response.statusCode, 200);
    const html = response.body;
    // 画面图初始隐藏，取到第一张前不占空框；刷新按钮与朝向档位各就各位。
    // The image starts hidden so no empty frame sits there before the first fetch; the refresh
    // button and the gear buttons are both present.
    assert.match(html, /id="device-screen"[^>]*hidden/);
    assert.match(html, /id="screen-refresh"/);
    assert.match(html, /id="screen-state"/);
    assert.match(html, /id="screen-orientation"/);
    assert.match(html, /id="screen-size"/);
    const gears = html.match(/data-gear=/g) ?? [];
    assert.equal(gears.length, 3);
  });
});
test("GET /app.js 取设备画面走 screen.png，切朝向走 orientation，且换图前 revoke", async () => {
  await withApp(async (app) => {
    const js = await app.inject({ method: "GET", url: "/app.js", remoteAddress: REMOTE_ADDRESS });
    assert.equal(js.statusCode, 200);
    assert.match(js.body, /\/api\/device\/screen\.png/);
    assert.match(js.body, /\/api\/device\/orientation/);
    // 每点一次都要先把上一张的 object URL 放掉，否则一直漏。
    // Each click has to release the previous object URL first, or it leaks.
    assert.match(js.body, /URL\.revokeObjectURL/);
  });
});
test("GET /style.css 有设备画面的 .screen-shot 块，且不用最近邻缩放", async () => {
  await withApp(async (app) => {
    const css = await app.inject({ method: "GET", url: "/style.css", remoteAddress: REMOTE_ADDRESS });
    assert.equal(css.statusCode, 200);
    // 块要存在，且按真实比例放大到 900 px；里面不能有 image-rendering，缩小时交给浏览器平滑。
    // The block must exist and grow to 900 px at the real ratio, and must not set image-rendering:
    // downscaling is left to the browser's smoothing.
    const block = css.body.match(/\.screen-shot\s*\{([^}]*)\}/);
    assert.ok(block, "style.css 里缺 .screen-shot 块 / .screen-shot block is missing from style.css");
    assert.match(block[1], /max-width:\s*900px/);
    assert.doesNotMatch(block[1], /image-rendering/);
  });
});
