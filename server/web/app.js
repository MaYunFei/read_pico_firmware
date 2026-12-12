/*
 * 中文：网页壳的脚本，原生 JS，无构建、无 import。只做四件事：读设备状态、拉服务端预览图、
 * 手动推一拍、只读显示定时间隔。所有请求都走相对路径的 /api；口令存在本标签页的
 * sessionStorage 里，只以 Basic 头带出，不写 localStorage、不进 URL。
 *
 * English: The page shell's script: plain JS, no build step, no imports. It does four things only —
 * read the device state, fetch the server-rendered preview, push once by hand, and show the cadence
 * read-only. Every request goes to a relative /api path; the password lives in this tab's
 * sessionStorage and leaves only as a Basic header — never in localStorage, never in a URL.
 */

"use strict";

(function () {
  var PASSWORD_KEY = "readpico:password";
  var BASIC_USER = "readpico";

  var password = "";
  var previewUrl = null;

  var els = {};

  /* ---- 小工具 / Small helpers ---- */

  // 口令可能含非 Latin-1 字符，先按 UTF-8 取字节再 base64，与服务端的 utf8 解码对称。
  // The password may hold non-Latin-1 characters, so it is encoded to UTF-8 bytes before base64,
  // the mirror of the server's utf8 decoding.
  function basicAuth(value) {
    var bytes = new TextEncoder().encode(BASIC_USER + ":" + value);
    var binary = "";
    for (var index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
    return "Basic " + btoa(binary);
  }

  function formatTime(at) {
    if (typeof at !== "number" || !isFinite(at)) return "—";
    var date = new Date(at);
    return date.toLocaleTimeString() + " · " + date.toLocaleDateString();
  }

  function formatPower(device) {
    var parts = [];
    parts.push(device.onUsb ? "已接 USB / USB present" : "未接 USB / no USB");
    if (typeof device.chargeState === "string" && device.chargeState !== "") parts.push(device.chargeState);
    return parts.join(" · ");
  }

  // 把后端的推送结果翻成一句人话，带上一次尝试的时间；未知状态原样透出，不吞信息。
  // Turns the backend's push outcome into one line plus the last attempt's time when there is one;
  // an unknown status is shown verbatim instead of being swallowed.
  function outcomeText(outcome, at) {
    var suffix = typeof at === "number" && isFinite(at) ? " · " + formatTime(at) : "";
    if (outcome === null || typeof outcome !== "object") return "还没有推送记录 / no push yet" + suffix;
    switch (outcome.status) {
      case "pushed":
        return "已推送 " + outcome.pages + " 页 / " + outcome.pages + " pages pushed" + suffix;
      case "skipped":
        if (outcome.reason === "too_soon")
          return "距上次成功不足一个间隔（限频）/ too soon after the last accepted set" + suffix;
        if (outcome.reason === "unreachable") return "设备不可达 / device unreachable" + suffix;
        if (outcome.reason === "not_canvas") return "设备不在画布页 / device is not on the Canvas page" + suffix;
        return "跳过：" + outcome.reason + " / skipped" + suffix;
      case "render_failed":
        return "渲染失败 / render failed: " + outcome.message + suffix;
      case "push_failed":
        return (
          "推送失败 / push failed: " +
          outcome.reason +
          (outcome.message ? " — " + outcome.message : "") +
          suffix
        );
      default:
        return String(outcome.status) + suffix;
    }
  }

  /* ---- 请求 / Requests ---- */

  function setResult(text, tone) {
    els.result.textContent = text;
    if (tone) els.result.setAttribute("data-tone", tone);
    else els.result.removeAttribute("data-tone");
  }

  function askPassword() {
    els.auth.hidden = false;
    els.password.focus();
  }

  // 统一的 /api 请求：带上 Basic 头、禁掉缓存；401 就请用户输口令并抛出，让调用方安静退出。
  // The one /api request: carries the Basic header and skips caches; a 401 asks for the password
  // and throws so the caller can leave quietly.
  async function api(path, options) {
    var init = Object.assign({ cache: "no-store" }, options || {});
    init.headers = Object.assign({}, init.headers || {});
    if (password !== "") init.headers.authorization = basicAuth(password);
    var response = await fetch(path, init);
    if (response.status === 401) {
      askPassword();
      throw new Error("unauthorized");
    }
    return response;
  }

  /* ---- 三个区块 / The three panels ---- */

  async function loadDevice() {
    var device;
    try {
      var response = await api("/api/device");
      device = await response.json();
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.state.dataset.state = "offline";
      els.state.textContent = "读不到服务 / the service is unreachable";
      return;
    }

    // 三种状态按设备自己的回答区分：能读到且在画布页、能读到但不在画布页、读不到。
    // The three states come from the device's own answer: readable and on the Canvas page,
    // readable but elsewhere, unreadable.
    var offline = device === null || typeof device !== "object" || device.ok !== true;
    if (offline) {
      els.state.dataset.state = "offline";
      els.state.textContent = "离线 / offline";
      els.power.textContent = "—";
      els.frames.textContent = "—";
      els.hint.hidden = false;
      els.lastPush.textContent = "—";
      return;
    }

    els.hint.hidden = device.page === "canvas";
    if (device.page === "canvas") {
      els.state.dataset.state = "online";
      els.state.textContent = "在线（画布页）/ online (Canvas page)";
    } else {
      els.state.dataset.state = "elsewhere";
      els.state.textContent = "不在画布页，当前 " + device.page + " / not on the Canvas page";
    }
    els.power.textContent = formatPower(device);
    els.frames.textContent = typeof device.frames === "number" ? String(device.frames) : "—";
    els.lastPush.textContent = outcomeText(device.lastOutcome, device.lastAttemptAt);
  }

  async function loadInterval() {
    try {
      var response = await api("/api/config");
      var config = await response.json();
      var ms = config && config.push ? config.push.intervalMs : undefined;
      els.interval.textContent = typeof ms === "number" ? ms + " ms" : "—";
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.interval.textContent = "—";
    }
  }

  // 预览图：换时间戳避开缓存。没设口令时正是卡片要的 <img src="/api/preview.png?page=1&t=…">；
  // 设了口令时 <img> 带不出 Basic 头，于是先 fetch 成 blob 再交给同一个 <img>。
  // The preview, with a fresh timestamp to dodge caches. Without a password this is exactly the
  // card's <img src="/api/preview.png?page=1&t=…">; with one an <img> cannot carry the Basic header,
  // so it is fetched into a blob and handed to the same <img>.
  async function loadPreview() {
    var stamp = Date.now();
    try {
      if (password === "") {
        els.preview.src = "/api/preview.png?page=1&t=" + stamp;
      } else {
        var response = await api("/api/preview.png?page=1&t=" + stamp);
        if (!response.ok) throw new Error("preview " + response.status);
        var blob = await response.blob();
        if (previewUrl !== null) URL.revokeObjectURL(previewUrl);
        previewUrl = URL.createObjectURL(blob);
        els.preview.src = previewUrl;
      }
      els.previewNote.hidden = true;
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.previewNote.hidden = false;
    }
  }

  async function pushNow() {
    els.push.disabled = true;
    setResult("推送中… / pushing…", "");
    try {
      var response = await api("/api/push", { method: "POST" });
      var outcome = await response.json();
      if (outcome && outcome.status === "pushed") {
        setResult(outcomeText(outcome), "good");
        await loadDevice();
      } else if (outcome && outcome.status === "skipped") {
        setResult(outcomeText(outcome), "warn");
      } else {
        setResult(outcomeText(outcome), "bad");
      }
    } catch (error) {
      if (error.message === "unauthorized") setResult("需要口令 / password required", "warn");
      else setResult("推送请求失败 / the push request failed: " + error.message, "bad");
    } finally {
      els.push.disabled = false;
    }
  }

  function refreshAll() {
    loadDevice();
    loadInterval();
    loadPreview();
  }

  /* ---- 装配 / Wiring ---- */

  function pick() {
    els.state = document.getElementById("device-state");
    els.hint = document.getElementById("device-hint");
    els.power = document.getElementById("device-power");
    els.frames = document.getElementById("device-frames");
    els.lastPush = document.getElementById("last-push");
    els.preview = document.getElementById("preview");
    els.previewNote = document.getElementById("preview-note");
    els.push = document.getElementById("push");
    els.refresh = document.getElementById("refresh");
    els.result = document.getElementById("result");
    els.interval = document.getElementById("interval");
    els.auth = document.getElementById("auth");
    els.authForm = document.getElementById("auth-form");
    els.password = document.getElementById("password");
  }

  function start() {
    pick();
    password = sessionStorage.getItem(PASSWORD_KEY) || "";

    els.push.addEventListener("click", pushNow);
    els.refresh.addEventListener("click", loadPreview);
    // 图片取不到（401 之外的原因：路由缺失、渲染 500）也要说出来，不让空格子沉默。
    // A preview that fails for any reason other than 401 (route missing, render 500) is reported
    // rather than left as a silent empty box.
    els.preview.addEventListener("error", function () {
      els.previewNote.hidden = false;
    });
    els.authForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var value = els.password.value;
      if (value === "") return;
      password = value;
      sessionStorage.setItem(PASSWORD_KEY, value);
      els.password.value = "";
      els.auth.hidden = true;
      setResult("", "");
      refreshAll();
    });

    refreshAll();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
