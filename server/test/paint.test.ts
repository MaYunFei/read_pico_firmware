/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板分页绘制的宿主测试：页数上限、页眉只带一次、页脚页码、清单与正文断页位置、
 * deviceClock 保留区、越界报错与 1bpp 端到端。文本一律 ASCII，某边界用例是中文品牌名，
 * 只依赖本机已装的字体，不联网、不碰设备。
 *
 * English: Host tests for paginated dashboard painting: the page cap, the first-page-only header,
 * the footer page number, where lists and bodies break, the deviceClock reserved band, the
 * overflow error and the 1bpp end to end. Input text is ASCII only; the brand label is the one
 * non-ASCII string and it lives in the implementation. The font comes from the machine; nothing
 * touches the network or the device.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { CANVAS_HEIGHT, CANVAS_WIDTH, grayTo1bpp } from "../src/render/bits.js";
import type { DashboardDocument, DashboardItem } from "../src/render/document.js";
import { PaintError, paintPage, paintPages } from "../src/render/paint.js";

// 几何与 paint.ts 同值：左右边距、内容宽度、页脚分隔线与内容底线。
// Same geometry as paint.ts: side margin, content width, footer rule and content bottom.
const MARGIN = 44;
const CONTENT_WIDTH = CANVAS_WIDTH - MARGIN * 2;
const FOOTER_LINE_TOP = CANVAS_HEIGHT - 46;
const CONTENT_BOTTOM = FOOTER_LINE_TOP - 12;
// 页脚分隔线以下 2..40 px 是页码文字带，避开分隔线本身那几行。
// The page-number band sits 2..40 px below the footer rule, clear of the rule's own rows.
const FOOTER_TEXT_TOP = FOOTER_LINE_TOP + 2;
// 品牌标签落在内容栏右侧 40%：左侧留给 footer 文案。
// The brand label sits in the right 40% of the content column; the left is the footer text's.
const BRAND_LEFT = Math.round(CANVAS_WIDTH * 0.6);
const BRAND_WIDTH = CANVAS_WIDTH - BRAND_LEFT;

// 灰度 < 128 记作暗像素，与 1bpp 抖动的黑白分界一致。
// A gray below 128 counts as a dark pixel, matching the 1bpp black/white split.
const DARK = 128;
// 灰度 < 220 记作墨：正文、勾选框与 0.76 灰的行间细线都算，全白底不算。
// A gray below 220 counts as ink: text, checkboxes and the 0.76-grey row rule all do; white does not.
const INK = 220;

// 取一个像素；越界直接失败，避免测试悄悄读到别处。
// Read one pixel; an out-of-canvas read fails instead of silently landing elsewhere.
function pixel(gray: Uint8Array, x: number, y: number): number {
  assert.ok(x >= 0 && x < CANVAS_WIDTH && y >= 0 && y < CANVAS_HEIGHT, `像素越界 / out of canvas: ${x},${y}`);
  return gray[y * CANVAS_WIDTH + x]!;
}

// 矩形内是否有暗像素。/ Whether the rectangle holds any dark pixel.
function hasDark(gray: Uint8Array, left: number, top: number, width: number, height: number): boolean {
  for (let y = top; y < top + height; y += 1) {
    for (let x = left; x < left + width; x += 1) {
      if (pixel(gray, x, y) < DARK) return true;
    }
  }
  return false;
}

// 矩形内是否有墨（含浅灰细线）。/ Whether the rectangle holds ink, including pale rules.
function hasInk(gray: Uint8Array, left: number, top: number, width: number, height: number): boolean {
  for (let y = top; y < top + height; y += 1) {
    for (let x = left; x < left + width; x += 1) {
      if (pixel(gray, x, y) < INK) return true;
    }
  }
  return false;
}

// 列区间在整页高度上是否全白。/ Whether a column range is pure white over the whole height.
function columnsWhite(gray: Uint8Array, fromX: number, toX: number): boolean {
  for (let y = 0; y < CANVAS_HEIGHT; y += 1) {
    for (let x = fromX; x <= toX; x += 1) {
      if (pixel(gray, x, y) !== 255) return false;
    }
  }
  return true;
}

// 这一行是否是横跨内容栏的细线：整栏 95% 以上是墨。
// Whether this row is a rule across the content column: 95% of the column is ink.
function isRuleRow(gray: Uint8Array, y: number): boolean {
  let ink = 0;
  for (let x = MARGIN; x < MARGIN + CONTENT_WIDTH; x += 1) {
    if (pixel(gray, x, y) < INK) ink += 1;
  }
  return ink > CONTENT_WIDTH * 0.95;
}

// 整宽细线按连续行分组：页眉分隔线与清单行线都落在组里，细线可能占好几行。
// Group full-width rules by contiguous rows: the header rule and the list row rules both show up,
// and one rule can cover several rows.
function ruleGroups(gray: Uint8Array): number[][] {
  const groups: number[][] = [];
  let run: number[] = [];
  for (let y = 40; y < CONTENT_BOTTOM; y += 1) {
    if (isRuleRow(gray, y)) {
      run.push(y);
    } else if (run.length > 0) {
      groups.push(run);
      run = [];
    }
  }
  if (run.length > 0) groups.push(run);
  return groups;
}

// 页眉分隔线的 y：页眉是每页最上面那组整宽细线。
// The header rule's y: the header is the topmost full-width rule on every page.
function headerRuleY(gray: Uint8Array): number {
  const groups = ruleGroups(gray);
  assert.ok(groups.length > 0, "没有页眉分隔线 / no header rule");
  return groups[0]![0]!;
}

// 内容区（除去页眉）里最下面一行的墨的 y；没有墨时返回 -1。
// The lowest inked row in the content area below the header; -1 when there is none.
function lastInkRow(gray: Uint8Array, from = 40): number {
  for (let y = CONTENT_BOTTOM - 1; y >= from; y -= 1) {
    for (let x = MARGIN; x < MARGIN + CONTENT_WIDTH; x += 1) {
      if (pixel(gray, x, y) < INK) return y;
    }
  }
  return -1;
}

// 有墨的暗像素个数，用来比较两页的页眉或页脚带。
// Count inked pixels, to compare two pages' header or footer bands.
function inkCount(gray: Uint8Array, top: number, height: number): number {
  let count = 0;
  for (let y = top; y < top + height; y += 1) {
    for (let x = 0; x < CANVAS_WIDTH; x += 1) {
      if (pixel(gray, x, y) < DARK) count += 1;
    }
  }
  return count;
}

// 页脚文字带的字节，用来判断页码有没有变。
// The footer text band's bytes, to tell whether the page number changed.
function footerTextBand(gray: Uint8Array): Uint8Array {
  return gray.slice(FOOTER_TEXT_TOP * CANVAS_WIDTH, CANVAS_HEIGHT * CANVAS_WIDTH);
}

// 最小文档：标题 + 一个正文块。/ The smallest document: a title and one text block.
function minimal(): DashboardDocument {
  return {
    title: "Sprint Board",
    fontSize: "standard",
    blocks: [{ type: "text", body: "Hello dashboard" }],
  };
}

// 长正文文档：`lines` 行 ASCII，首页带副标题与更新时间。
// A long-body document: `lines` ASCII lines, with subtitle and updated label on the first page.
function longBody(lines: number, extra: Partial<DashboardDocument> = {}): DashboardDocument {
  return {
    title: "Long Board",
    subtitle: "Week 12",
    updated: "updated 09:30",
    fontSize: "standard",
    blocks: [{ type: "text", body: Array.from({ length: lines }, (_unused, index) => `Line ${index}`).join("\n") }],
    ...extra,
  };
}

// 最高的清单行：xlarge 档 + 长正文，一页只放得下两三条。
// A tall list row: xlarge scale with a long body, so only two or three fit on a page.
const FILLER = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron";

function tallItem(index: number): DashboardItem {
  return { text: `Row ${index} ${Array.from({ length: 4 }, () => FILLER).join(" ")}` };
}

test("最小文档：一页 684×1216 灰度帧，标题带出现暗像素", () => {
  const gray = paintPage(minimal());
  assert.equal(gray.length, CANVAS_WIDTH * CANVAS_HEIGHT);
  assert.equal(gray.length, 684 * 1216);
  assert.ok(hasDark(gray, 0, 40, CANVAS_WIDTH, 50), "标题带没有暗像素 / no dark pixel in the title band");
});

test("左右边距：x ∈ [0,43] 与 x ∈ [640,683] 整页全白", () => {
  const doc: DashboardDocument = {
    title: "Sprint Board",
    subtitle: "Week 12",
    updated: "updated 09:30",
    footer: "generated on the server",
    fontSize: "standard",
    blocks: [
      { type: "text", heading: "Notes", body: "Margin must stay clear on both sides." },
      {
        type: "list",
        heading: "Tasks",
        items: [
          { text: "Ship the painter", detail: "today", done: true },
          { text: "Wire the scheduler", status: "later" },
        ],
      },
      { type: "cards", heading: "Projects", items: [{ text: "Server render", detail: "Skia", status: "new" }] },
    ],
  };
  paintPages(doc).forEach((gray, index) => {
    assert.ok(columnsWhite(gray, 0, 43), `第 ${index + 1} 页左边距不干净 / dirty left margin`);
    assert.ok(columnsWhite(gray, 640, CANVAS_WIDTH - 1), `第 ${index + 1} 页右边距不干净 / dirty right margin`);
  });
});

test("页脚：分隔线与品牌标签无条件画，左侧文案只在给了 footer 时出现", () => {
  const withFooter = paintPage({
    title: "Board",
    footer: "generated at 09:30",
    fontSize: "standard",
    blocks: [],
  });
  assert.ok(
    hasInk(withFooter, 0, FOOTER_LINE_TOP - 1, CANVAS_WIDTH, 3),
    "页脚分隔线没画 / the footer rule is missing",
  );
  assert.ok(
    hasInk(withFooter, 0, FOOTER_TEXT_TOP, BRAND_LEFT, 40),
    "footer 文案没画 / the footer text is missing",
  );
  assert.ok(
    hasInk(withFooter, BRAND_LEFT, FOOTER_TEXT_TOP, BRAND_WIDTH, 40),
    "右侧品牌标签没画 / the brand label is missing",
  );

  // 没有 footer 时左侧保持空白，右侧品牌标签照画。
  // Without a footer the left side stays blank while the brand label still paints.
  const withoutFooter = paintPage({ title: "Board", fontSize: "standard", blocks: [] });
  assert.equal(
    hasInk(withoutFooter, 0, FOOTER_TEXT_TOP, BRAND_LEFT, 40),
    false,
    "没有 footer 时左侧应全白 / the left side must stay white without a footer",
  );
  assert.ok(
    hasInk(withoutFooter, BRAND_LEFT, FOOTER_TEXT_TOP, BRAND_WIDTH, 40),
    "单页也要画品牌标签 / a single page still paints the brand label",
  );
});

test("deviceClock：矩形内所有像素恰为 255", () => {
  const gray = paintPage({
    title: "Board",
    fontSize: "standard",
    blocks: [{ type: "text", body: "Clock area stays blank." }],
    deviceClock: { rect: { x: 300, y: 30, width: 260, height: 160 }, timePx: 72, datePx: 20, dateGap: 6 },
  });
  for (let y = 30; y < 190; y += 1) {
    for (let x = 300; x < 560; x += 1) {
      assert.equal(pixel(gray, x, y), 255, `时钟矩形内有墨 / ink inside the clock rect at ${x},${y}`);
    }
  }
});

test("空文档（title + blocks: []）不抛错", () => {
  const gray = paintPage({ title: "Empty", fontSize: "standard", blocks: [] });
  assert.equal(gray.length, CANVAS_WIDTH * CANVAS_HEIGHT);
});

test("超长内容抛 PaintError，code === overflow", () => {
  const body = Array.from({ length: 400 }, (_unused, index) => `Line ${index}`).join("\n");
  assert.throws(
    () => paintPage({ title: "Too long", fontSize: "standard", blocks: [{ type: "text", body }] }),
    (error: unknown) => {
      assert.ok(error instanceof PaintError, "不是 PaintError / not a PaintError");
      assert.equal(error.code, "overflow");
      return true;
    },
  );
});

test("端到端：paintPage → grayTo1bpp 恰 104576 字节", () => {
  const bits = grayTo1bpp(paintPage(minimal()));
  assert.equal(bits.length, 104576);
});

test("另外自测：list 与 cards 两种区块都画得出暗像素", () => {
  const gray = paintPage({
    title: "Board",
    fontSize: "standard",
    blocks: [
      { type: "list", items: [{ text: "Row one", detail: "today" }, { text: "Row two", done: true }] },
      { type: "cards", items: [{ text: "Card one", detail: "detail line", status: "new" }] },
    ],
  });
  assert.ok(hasDark(gray, 0, 40, CANVAS_WIDTH, CANVAS_HEIGHT - 40), "list/cards 没有画出东西 / neither block drew ink");
});

test("另外自测：subtitle 为空串与 deviceClock 无 font 字段都不影响出图", () => {
  const gray = paintPage({
    title: "Board",
    subtitle: "",
    fontSize: "small",
    blocks: [{ type: "text", body: "Small scale still fits." }],
    deviceClock: { rect: { x: 20, y: 20, width: 120, height: 80 }, timePx: 40, datePx: 14, dateGap: 4 },
  });
  assert.equal(gray.length, CANVAS_WIDTH * CANVAS_HEIGHT);
  assert.ok(hasDark(gray, 0, 100, CANVAS_WIDTH, CANVAS_HEIGHT - 400), "正文没有画出来 / the body did not draw");
});

/* ---- 分页 / Pagination ---- */

test("单页文档：paintPages 返回 1 页，页脚右侧有品牌标签", () => {
  const pages = paintPages(minimal());
  assert.equal(pages.length, 1);
  assert.ok(
    hasInk(pages[0]!, BRAND_LEFT, FOOTER_TEXT_TOP, BRAND_WIDTH, 40),
    "页脚右侧没有品牌标签 / no brand label on the right of the footer",
  );
});

test("长正文：多页且不超过 8 页，第 2 页没有 subtitle / updated", () => {
  const pages = paintPages(longBody(120));
  assert.ok(pages.length > 1, `只出了 ${pages.length} 页 / only ${pages.length} page(s)`);
  assert.ok(pages.length <= 8, `出了 ${pages.length} 页，超过上限 / over the page cap`);

  // 第 1 页多出副标题与 updated，页眉分隔线因此比第 2 页低；页眉带像素也不相同。
  // Page 1 adds the subtitle and the updated label, so its header rule sits lower than page 2's
  // and the two header bands differ.
  assert.ok(
    headerRuleY(pages[0]!) > headerRuleY(pages[1]!),
    "第 2 页页眉没有变短 / page 2's header is not shorter",
  );
  assert.notEqual(
    inkCount(pages[0]!, 40, headerRuleY(pages[0]!) - 40),
    inkCount(pages[1]!, 40, headerRuleY(pages[1]!) - 40),
    "第 1、2 页页眉带像素相同 / the two header bands look identical",
  );
});

test("页脚页码：2 页文档的第 1、2 页页脚带不同", () => {
  const pages = paintPages(longBody(60));
  assert.equal(pages.length, 2);
  assert.notDeepEqual(
    Array.from(footerTextBand(pages[0]!)),
    Array.from(footerTextBand(pages[1]!)),
    "两页页脚完全相同，页码没变 / the two footers are identical",
  );
});

test("清单断页：条目不被拆到两页，按行落位", () => {
  const pages = paintPages({
    title: "Board",
    subtitle: "Week 12",
    updated: "updated 09:30",
    fontSize: "xlarge",
    blocks: [{ type: "list", heading: "Tasks", items: Array.from({ length: 8 }, (_unused, index) => tallItem(index)) }],
  });
  assert.ok(pages.length > 1, `清单只出了 ${pages.length} 页 / the list did not paginate`);

  let rows = 0;
  pages.forEach((gray, index) => {
    // 页眉那组整宽细线不算行；其余每一条行线对应一条完整的条目。
    // The header's rule is not a row; every other full-width rule is one whole item's row.
    const groups = ruleGroups(gray);
    const headerEnd = groups[0]!.at(-1)!;
    const pageRows = groups.slice(1);
    assert.ok(pageRows.length >= 1, `第 ${index + 1} 页没有清单行 / page ${index + 1} has no list row`);
    assert.ok(pageRows.length <= 3, `第 ${index + 1} 页挤了 ${pageRows.length} 行 / too many rows on one page`);
    rows += pageRows.length;

    // 区块小标题在页眉之后重复一次：小黑块落在内容栏左侧。
    // The section heading repeats after the header: its small black square sits at the column's left.
    assert.ok(
      hasDark(gray, MARGIN, headerEnd + 1, 40, pageRows[0]![0]! - headerEnd - 1),
      `第 ${index + 1} 页没重复小标题 / page ${index + 1} lost the section heading`,
    );

    // 最下面一行墨必须是整宽行线：条目没被切开，页底留下空白带。
    // The lowest ink must be a row rule: the item was not split and a blank band is left below.
    const last = lastInkRow(gray);
    assert.ok(isRuleRow(gray, last), `第 ${index + 1} 页底部不是行线 / page ${index + 1} ends mid-row`);
    assert.ok(
      CONTENT_BOTTOM - last >= 5,
      `第 ${index + 1} 页底没有空白带 / no blank band at the bottom of page ${index + 1}`,
    );
  });
  assert.equal(rows, 8, `行线总数 ${rows}，应为 8 / expected 8 row rules`);
});

test("deviceClock：矩形内全 255，且矩形下方仍有正文（避让而不是刷白）", () => {
  const pages = paintPages({
    title: "Board",
    subtitle: "Week 12",
    updated: "updated 09:30",
    fontSize: "standard",
    blocks: [{ type: "text", body: Array.from({ length: 40 }, (_unused, index) => `Line ${index}`).join("\n") }],
    deviceClock: { rect: { x: 240, y: 480, width: 200, height: 200 }, timePx: 72, datePx: 20, dateGap: 6 },
  });

  pages.forEach((gray, index) => {
    for (let y = 480; y < 680; y += 1) {
      for (let x = 240; x < 440; x += 1) {
        assert.equal(pixel(gray, x, y), 255, `第 ${index + 1} 页时钟矩形内有墨 / ink at ${x},${y}`);
      }
    }
  });

  const first = pages[0]!;
  assert.ok(hasDark(first, MARGIN, 200, CONTENT_WIDTH, 280), "矩形上方没有正文 / no body above the rect");
  assert.ok(hasDark(first, MARGIN, 700, CONTENT_WIDTH, 400), "矩形下方没有正文 / no body below the rect");
});

test("超过 8 页的内容抛 PaintError，code === overflow 且提到页数上限", () => {
  assert.throws(
    () => paintPages(longBody(400)),
    (error: unknown) => {
      assert.ok(error instanceof PaintError, "不是 PaintError / not a PaintError");
      assert.equal(error.code, "overflow");
      assert.match(error.message, /上限 8/);
      return true;
    },
  );
});

test("每页都是 684×1216 灰度帧，经 grayTo1bpp 都是 104576 字节", () => {
  const pages = paintPages(longBody(60));
  assert.ok(pages.length > 1);
  for (const [index, gray] of pages.entries()) {
    assert.equal(gray.length, 684 * 1216, `第 ${index + 1} 页灰度帧尺寸不对 / wrong frame size`);
    assert.equal(grayTo1bpp(gray).length, 104576, `第 ${index + 1} 页 1bpp 长度不对 / wrong payload size`);
  }
});

/* ---- 边界自测 / Boundary self-tests ---- */

// 找到页数满足 `accept` 的最大行数：行数越多页数只增不减，可以二分。返回 [最大行数, 此时的页数]。
// Find the largest line count whose page count satisfies `accept`: more lines never need fewer
// pages, so a binary search works. Returns [largest line count, its page count].
function largestFit(accept: (pages: number) => boolean, from: number, to: number): [number, number] {
  let low = from;
  let high = to;
  let best = from;
  let bestPages = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    let pages: number;
    try {
      pages = paintPages(longBody(middle)).length;
    } catch {
      high = middle - 1;
      continue;
    }
    if (accept(pages)) {
      best = middle;
      bestPages = pages;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return [best, bestPages];
}

test("边界：正文刚好塞满一页，再加一行就变两页", () => {
  const [lines, pages] = largestFit((count) => count === 1, 1, 120);
  assert.equal(pages, 1);
  assert.equal(paintPages(longBody(lines)).length, 1, `${lines} 行应仍是 1 页 / ${lines} lines should fit`);
  assert.equal(paintPages(longBody(lines + 1)).length, 2, `${lines + 1} 行应变成 2 页 / one more line must break`);
});

test("边界：8 页正好放满，再加一行就报 overflow", () => {
  const [lines, pages] = largestFit((count) => count <= 8, 1, 400);
  assert.equal(pages, 8, `最大可用 ${pages} 页 / the cap-max was ${pages} pages`);
  assert.equal(paintPages(longBody(lines)).length, 8, `${lines} 行应仍是 8 页 / ${lines} lines should fit`);
  assert.throws(
    () => paintPages(longBody(lines + 1)),
    (error: unknown) => {
      assert.ok(error instanceof PaintError, "不是 PaintError / not a PaintError");
      assert.equal(error.code, "overflow");
      return true;
    },
    `${lines + 1} 行应报 overflow / one more line must overflow`,
  );
});

test("边界：deviceClock 高过半页时正文仍绕开且不被截断", () => {
  // 矩形高 700 px，已经超过画布 1216 的一半。
  // The rectangle is 700 px tall, more than half the 1216 px canvas.
  const clock = { rect: { x: 120, y: 300, width: 400, height: 700 }, timePx: 120, datePx: 30, dateGap: 8 };
  const pages = paintPages({
    title: "Board",
    fontSize: "standard",
    blocks: [{ type: "text", body: Array.from({ length: 60 }, (_unused, index) => `Line ${index}`).join("\n") }],
    deviceClock: clock,
  });
  assert.ok(pages.length >= 1);

  pages.forEach((gray, index) => {
    for (let y = 300; y < 1000; y += 1) {
      for (let x = 120; x < 520; x += 1) {
        assert.equal(pixel(gray, x, y), 255, `第 ${index + 1} 页时钟矩形内有墨 / ink at ${x},${y}`);
      }
    }
  });
  assert.ok(hasDark(pages[0]!, MARGIN, 1000, CONTENT_WIDTH, CONTENT_BOTTOM - 1000), "矩形下方没有正文 / no body below the rect");
});
