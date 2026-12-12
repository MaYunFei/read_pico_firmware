/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板编辑器的页面模型。只做三件事：看板 JSON → 页面模型、页面模型 → PUT 的请求体、
 * 保存前的校验。纯函数、零依赖、不碰 DOM、不发请求，所以浏览器里的 app.js 和 Node 单测
 * 可以直接 import 同一份。
 *
 * English: The dashboard editor's page model. Three jobs only: dashboard JSON into the page model,
 * the page model into a PUT body, and the checks run before saving. Pure functions, no dependencies,
 * no DOM, no requests, so app.js in the browser and the Node unit tests import the very same file.
 *
 * 冻结：字段名在页面模型里是 camelCase，snake_case 只在 fromJson / toJson 里出现；
 * 校验只报「哪一格不对」，不替用户改内容。
 * Frozen: page-model fields stay camelCase and snake_case appears only inside fromJson / toJson;
 * validation only names the cell that is wrong and never rewrites what the user typed.
 */

/// 服务端认的四档字号，顺序与表单里的选项一致。
/// The four type scales the server accepts, in the order of the form's options.
export const FONT_SIZES = ["small", "standard", "large", "xlarge"];

/// 服务端认的区块类型。/// The block kinds the server accepts.
export const BLOCK_KINDS = ["text", "list", "cards"];

const DEFAULT_FONT_SIZE = "standard";

// 表单拥有的键；其余键（`updated` / `device_clock`）原样带回去。
// The keys the form owns; every other key (`updated` / `device_clock`) rides along untouched.
const EDITED_KEYS = ["title", "subtitle", "footer", "font_size", "blocks"];

// 错误提示里的中文量词，按区块类型说人话。
// The Chinese classifier in an error message, so the sentence names the kind that is wrong.
const KIND_WORDS = { list: "清单", cards: "卡片" };

/* ---- 小工具 / Small helpers ---- */

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function str(value) {
  return typeof value === "string" ? value : "";
}

/* ---- 页面模型 / The page model ---- */

// 一条空条目：卡片带 status，清单带 done，两种形状不混。
// One empty row: cards carry status, lists carry done, and the two shapes never mix.
export function emptyItem(asCard) {
  var item = { text: "", detail: "" };
  if (asCard) item.status = "";
  else item.done = false;
  return item;
}

/// 新加一个区块：文字块只有正文，清单与卡片先给一条空条目。
/// A fresh block: text carries a body only; lists and cards start with one empty row.
export function emptyBlock(kind) {
  if (kind === "text") return { type: "text", heading: "", body: "" };
  return { type: kind, heading: "", items: [emptyItem(kind === "cards")] };
}

/// 把任意一条 JSON 条目收成页面模型里的条目；`asCard` 决定带 status 还是 done。
/// Turns any JSON row into a page-model row; `asCard` picks status over done.
export function itemModel(raw, asCard) {
  var source = isRecord(raw) ? raw : {};
  var item = { text: str(source.text), detail: str(source.detail) };
  if (asCard) item.status = str(source.status);
  else item.done = source.done === true;
  return item;
}

function blockModel(raw) {
  if (!isRecord(raw)) return null;
  var heading = str(raw.heading);
  if (raw.type === "list") return { type: "list", heading: heading, items: itemsModel(raw.items, false) };
  if (raw.type === "cards") return { type: "cards", heading: heading, items: itemsModel(raw.items, true) };
  // 服务端已经校验过 `type`，剩下来的只有旧 JSON 里的意外值：当文字块收下，不连标题一起丢。
  // The server already checks `type`, so only odd old JSON lands here: it is kept as a text block
  // rather than dropped along with its heading.
  return { type: "text", heading: heading, body: str(raw.body) };
}

function itemsModel(raw, asCard) {
  if (!Array.isArray(raw)) return [];
  return raw.map(function (entry) {
    return itemModel(entry, asCard);
  });
}

/* ---- 收发边界 / The two edges ---- */

/// GET 的应答 → 页面模型。不在表单里的键收进 `extras`，保存时原样写回。
/// A GET answer becomes the page model; keys the form does not own are kept in `extras`.
export function fromJson(json) {
  var source = isRecord(json) ? json : {};
  var extras = {};
  Object.keys(source).forEach(function (key) {
    if (EDITED_KEYS.indexOf(key) === -1) extras[key] = source[key];
  });
  var blocks = [];
  if (Array.isArray(source.blocks)) {
    source.blocks.forEach(function (raw) {
      var block = blockModel(raw);
      if (block !== null) blocks.push(block);
    });
  }
  return {
    title: str(source.title),
    subtitle: str(source.subtitle),
    footer: str(source.footer),
    fontSize: FONT_SIZES.indexOf(source.font_size) === -1 ? DEFAULT_FONT_SIZE : source.font_size,
    blocks: blocks,
    extras: extras,
  };
}

function itemJson(item, asCard) {
  var json = { text: str(item.text) };
  if (str(item.detail) !== "") json.detail = item.detail;
  if (asCard) {
    if (str(item.status) !== "") json.status = item.status;
  } else if (item.done === true) {
    json.done = true;
  }
  return json;
}

function blockJson(block) {
  var source = isRecord(block) ? block : {};
  var type = BLOCK_KINDS.indexOf(source.type) === -1 ? "text" : source.type;
  var json = { type: type };
  if (str(source.heading) !== "") json.heading = source.heading;
  if (type === "text") {
    json.body = str(source.body);
    return json;
  }
  json.items = (Array.isArray(source.items) ? source.items : []).map(function (item) {
    return itemJson(item, type === "cards");
  });
  return json;
}

/// 页面模型 → PUT 的请求体：空的可选字段不写，`extras` 里的键原样带回去。
/// The page model becomes the PUT body: empty optional fields are left out and `extras` rides along.
export function toJson(model) {
  var source = isRecord(model) ? model : {};
  var json = Object.assign({}, isRecord(source.extras) ? source.extras : {});
  json.title = str(source.title);
  if (str(source.subtitle) !== "") json.subtitle = source.subtitle;
  if (str(source.footer) !== "") json.footer = source.footer;
  json.font_size = FONT_SIZES.indexOf(source.fontSize) === -1 ? DEFAULT_FONT_SIZE : source.fontSize;
  json.blocks = (Array.isArray(source.blocks) ? source.blocks : []).map(blockJson);
  return json;
}

/* ---- 校验 / Validation ---- */

/// 保存前跑一遍：返回 `{ path, message }[]`，空数组表示可以发请求。
/// `path` 形如 `title` / `blocks[3].items[0].text`，调用方据此把光标与红框放到出错的格子上。
/// Runs before saving: `{ path, message }[]`, empty when the request may go out. A `path` looks like
/// `title` or `blocks[3].items[0].text`, so the caller can put the caret and the red frame there.
export function validate(model) {
  var problems = [];
  var source = isRecord(model) ? model : {};
  if (str(source.title).trim() === "") {
    problems.push({
      path: "title",
      message: "标题不能为空，没有保存 / the title cannot be empty; nothing was saved",
    });
  }
  var blocks = Array.isArray(source.blocks) ? source.blocks : [];
  blocks.forEach(function (block, atBlock) {
    if (!isRecord(block) || block.type === "text" || !Array.isArray(block.items)) return;
    block.items.forEach(function (item, atItem) {
      if (isRecord(item) && str(item.text).trim() !== "") return;
      problems.push({
        path: "blocks[" + atBlock + "].items[" + atItem + "].text",
        message:
          "第 " +
          (atBlock + 1) +
          " 个" +
          (KIND_WORDS[block.type] || "区块") +
          "的第 " +
          (atItem + 1) +
          " 条缺文字 / block " +
          (atBlock + 1) +
          " item " +
          (atItem + 1) +
          " needs text",
      });
    });
  });
  return problems;
}
