/*
 * 中文：网页壳的脚本，原生 JS、无构建。只做七件事：读设备状态、拉服务端预览图、手动推一拍、
 * 上传照片并把它设为定时内容、管书库（上传 / 列表 / 同步到设备传书页）、编辑并保存看板、
 * 只读显示定时间隔与内容源。看板的页面模型、收发转换与校验在 model.js（同目录的 ES module，
 * 纯函数），这里只负责画表单并把它接上 DOM。
 * 所有请求都走相对路径的 /api；口令存在本标签页的 sessionStorage 里，只以 Basic 头带出，
 * 关掉即失效，不进 URL、不写持久存储。
 *
 * English: The page shell's script: plain JS, no build step. It does seven things only — read the
 * device state, fetch the server-rendered preview, push once by hand, upload a photo and make it
 * the timer's source, keep the book library (upload, list, sync to the device's Transfer page),
 * edit and save the dashboard, and show the cadence and the content source read-only. The board's
 * page model, its two JSON edges and the checks live in model.js (a pure ES module next door); this
 * file only paints the form and wires it to the DOM. Every request goes to a relative /api path;
 * the password lives in this tab's sessionStorage and leaves only as a Basic header — gone when the
 * tab closes, never in a URL, never in a persistent store.
 */

import { emptyBlock, emptyItem, fromJson, itemModel, toJson, validate } from "./model.js";

"use strict";

(function () {
  var PASSWORD_KEY = "readpico:password";
  var BASIC_USER = "readpico";

  // 状态条的轮询间隔：10 s 一次。
  // The status strip polls once every 10 s.
  var POLL_INTERVAL_MS = 10000;

  // 照片列表只列前 5 张：挑得出来就够，再多在手机上是噪声。
  // Only the first five photos are listed: enough to pick from, and more is noise on a phone.
  var PHOTO_LIST_LIMIT = 5;
  // 内容源的中文名：切换条、提示语与设备卡那一行共用这一份，三处不会各写各的。
  // The sources' Chinese names, shared by the switch bar, the note and the device card's row so
  // the three of them cannot drift apart.
  var SOURCE_LABELS = { dashboard: "区块看板", clock: "时钟看板", image: "照片" };
  // 时钟看板的城市缺省值与服务端配置的缺省值一致。
  // The clock board's default city, the same one the server's config defaults to.
  var DEFAULT_CLOCK_CITY = "保定·徐水";

  var password = "";
  var previewUrl = null;
  // 上一次画面图的 object URL，换图前要 revoke，否则每点一次漏一块内存。
  // The last screen image's object URL; revoke it before replacing, or every click leaks one.
  var screenUrl = null;

  // 当前选中的照片 id（服务端给的文件名）；null 表示还没选。
  // The selected photo's id (the file name the backend gave it); null means nothing is selected.
  var selectedImage = null;

  var els = {};

  // 编辑器只保页面模型：camelCase，与服务端的文档模型同名；snake_case 只出现在收发两端。
  // 不在表单里的键（`updated` / `device_clock`）在模型的 `extras` 里，保存时原样带回去。
  // The editor holds the page model only, in camelCase like the server's document model;
  // snake_case appears at the request and response edges and nowhere else. Keys the form does not
  // own (`updated` / `device_clock`) stay in the model's `extras` and ride along on save.
  var draft = null;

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

  // 0 与负数不是时间，是「没有」；返回破折号，避免容器重启后出现 1970 年。
  // 0 and negatives are not a time but an absence, so they answer a dash instead of 1970.
  function formatTime(at) {
    if (typeof at !== "number" || !isFinite(at) || at <= 0) return "—";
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
    var suffix = typeof at === "number" && isFinite(at) && at > 0 ? " · " + formatTime(at) : "";
    if (outcome === null || typeof outcome !== "object") return "还没有推送记录 / no push yet" + suffix;
    switch (outcome.status) {
      case "pushed":
        return "已推送 " + outcome.pages + " 页 / " + outcome.pages + " pages pushed" + suffix;
      case "skipped":
        if (outcome.reason === "too_soon")
          return "距上次成功不足一个间隔（限频）/ too soon after the last accepted set" + suffix;
        if (outcome.reason === "unreachable") return "设备不可达 / device unreachable" + suffix;
        if (outcome.reason === "not_canvas") return "设备不在画布页 / device is not on the Canvas page" + suffix;
        if (outcome.reason === "unchanged") return "内容没变，没有推送 / unchanged, nothing pushed" + suffix;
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

  // 降级的原因：把最后一次结果翻成一句人话，认不得的照原样透出，不吞信息。
  // The degraded reason: the last outcome in one line; anything unrecognised is passed through as is
  // rather than swallowed.
  function degradedReason(outcome) {
    if (outcome === null || typeof outcome !== "object") return "还没有推送记录";
    if (outcome.status === "push_failed") {
      // 400 基本都是内容源与屏幕朝向对不上：横屏的时钟看板收到了竖屏的位图，反过来也一样。
      // A 400 is almost always a content source that does not match the screen's gear: the landscape
      // clock board got a portrait bitmap, or the other way round.
      if (typeof outcome.message === "string" && outcome.message.indexOf("400") >= 0)
        return "朝向与内容源不一致：横屏用时钟看板，竖屏用看板/照片";
      if (typeof outcome.message === "string" && outcome.message !== "") return outcome.message;
      return String(outcome.reason);
    }
    if (outcome.reason === "unreachable" || outcome.status === "unreachable") return "设备离线";
    if (outcome.status === "render_failed") return String(outcome.message);
    if (outcome.status === "skipped") return String(outcome.reason);
    return String(outcome.status);
  }
  // 降级文案：连续失败够多或太久没与设备确认同步时，状态条要说「已经多久没更新」与原因。
  // 优先级高于 outcomeText：成功一次就会覆盖上一次的结果，只有这里能留下「好久没更新」。
  // The degraded line: after enough failures in a row, or no confirmed sync for long, the strip says
  // how long the device has gone without an update and why. It outranks outcomeText, which a single
  // success would overwrite.
  function degradedText(device, now) {
    var health = (device && device.health) || {};
    var at = typeof health.lastInSyncAt === "number" ? health.lastInSyncAt : 0;
    // 服务起来后一次都没与设备确认同步：不给分钟数，那会算成 1970 年以来的分钟。健康度跨配置重建保留，
    // 所以这里只说「服务启动后还没确认过」，不意味着设备从来没被推过。
    // Nothing has been confirmed in sync since the service started: no minute count, which would count
    // from 1970. Health survives a config rebuild, so this says only that nothing has been confirmed
    // since start — not that the device has never been pushed to.
    if (at <= 0)
      return "还没有与设备同步过（服务启动后尚未确认设备状态） / no sync with the device yet (nothing confirmed since the service started)";
    // 至少显示 1 分钟：刚过阈值时「0 分钟」看着像没降级。原因取最后一次真实结果，
    // 所以括号用全角开、全角收。
    // At least one minute: "0 min" just past the threshold reads like no degradation at all. The
    // reason is the last real outcome; the parentheses open and close in full width.
    var minutes = Math.max(1, Math.round((now - at) / 60000));
    return (
      "设备已 " +
      minutes +
      " 分钟未更新（" +
      degradedReason(device ? device.lastOutcome : null) +
      "） / no update for " +
      minutes +
      " min"
    );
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

  // `soft` 是轮询用的：失败时只把状态改成离线，不清掉上一次读到的电量、帧数与推送时间。
  // `soft` is the polling flavour: on failure only the state turns offline; the last known power,
  // frame count and push time are left alone.
  async function loadDevice(options) {
    var soft = Boolean(options && options.soft);
    var device;
    try {
      var response = await api("/api/device");
      device = await response.json();
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.state.dataset.state = "offline";
      els.state.textContent = "离线 / offline";
      if (!soft) els.hint.hidden = false;
      return;
    }

    // 三种状态按设备自己的回答区分：能读到且在画布页、能读到但不在画布页、读不到。
    // The three states come from the device's own answer: readable and on the Canvas page,
    // readable but elsewhere, unreadable.
    var offline = device === null || typeof device !== "object" || device.ok !== true;
    // 降级比「读不到设备」与最后一次结果都优先：读不到设备时服务端照样带着健康度，而这正是最该
    // 报警的一种；读到的时候也一样，一次成功就会把 outcomeText 盖掉。
    // Degradation outranks both "unreadable" and the last outcome: the server still sends health when
    // the device cannot be read, which is exactly the case that needs the alarm, and a single success
    // would otherwise overwrite outcomeText.
    var degraded = device !== null && typeof device === "object" && device.degraded === true;
    if (degraded) {
      els.lastPush.classList.add("degraded");
      els.lastPush.textContent = degradedText(device, Date.now());
    } else {
      els.lastPush.classList.remove("degraded");
    }
    if (offline) {
      els.state.dataset.state = "offline";
      els.state.textContent = "离线 / offline";
      if (soft) return;
      els.power.textContent = "—";
      els.frames.textContent = "—";
      els.hint.hidden = false;
      // 降级文案比一个破折号有用，留着它。
      // The degraded line beats a dash, so it stays.
      if (!degraded) els.lastPush.textContent = "—";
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
    if (!degraded) els.lastPush.textContent = outcomeText(device.lastOutcome, device.lastAttemptAt);
  }

  // 朝向档位的中文名：只在切档的确认文案里用到。
  // The gears' Chinese names, used only in the set-gear confirmation.
  var GEAR_LABELS = { portrait: "竖屏", landscape: "横屏", auto: "自动" };

  // 取一次设备画面。只由「刷新屏幕」与页内首次显式点击触发，不做轮询、进栏不自动拉取。
  // 状态码与设备侧一致：409 不在画布页、502 读不到设备。
  // One device-screen read. Only the button (or an explicit press) triggers it: no polling and no
  // fetch on entering the pane. Statuses follow the device: 409 off the Canvas page, 502 unreachable.
  async function loadDeviceScreen() {
    els.screenState.dataset.state = "unknown";
    els.screenState.textContent = "正在取设备画面… / reading the panel…";
    var response;
    try {
      response = await api("/api/device/screen.png?t=" + Date.now());
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.screenState.dataset.state = "offline";
      els.screenState.textContent = "读不到设备 / the device is unreachable";
      return;
    }
    if (!response.ok) {
      if (response.status === 409) {
        els.screenState.dataset.state = "elsewhere";
        els.screenState.textContent = "设备不在画布页，切到画布页再取 / not on the Canvas page";
      } else {
        els.screenState.dataset.state = "offline";
        els.screenState.textContent = "读不到设备 / the device is unreachable";
      }
      return;
    }
    var blob = await response.blob();
    if (screenUrl !== null) URL.revokeObjectURL(screenUrl);
    screenUrl = URL.createObjectURL(blob);
    // 每次覆盖 onload 就是解绑上一张，尺寸只跟当前这张图走。
    // Overwriting onload each time unbinds the last one, so the size follows only the current image.
    els.screenShot.onload = function () {
      els.screenSize.textContent = els.screenShot.naturalWidth + " × " + els.screenShot.naturalHeight;
    };
    els.screenShot.src = screenUrl;
    els.screenShot.hidden = false;
    els.screenOrientation.textContent = response.headers.get("x-device-orientation") || "—";
    els.screenState.dataset.state = "online";
    els.screenState.textContent = "已取到 / fetched";
  }

  // 远程切朝向：PUT {gear}；200 只表示设备受理，结果要用户自己点「刷新屏幕」看。
  // Set the gear remotely: a PUT of {gear}; a 200 only means accepted, so the user presses
  // "Refresh screen" to see the result.
  async function setGear(gear) {
    els.gearButtons.forEach(function (button) {
      button.disabled = true;
    });
    try {
      var response = await api("/api/device/orientation", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ gear: gear }),
      });
      if (response.status === 200) {
        els.screenState.dataset.state = "online";
        els.screenState.textContent =
          "已切到 " + (GEAR_LABELS[gear] || gear) + "，点「刷新屏幕」看结果 / accepted, press Refresh screen";
      } else if (response.status === 409) {
        els.screenState.dataset.state = "elsewhere";
        els.screenState.textContent = "设备不在画布页 / not on the Canvas page";
      } else if (response.status === 400) {
        els.screenState.dataset.state = "offline";
        els.screenState.textContent = "档位不被接受 / the gear was refused";
      } else {
        els.screenState.dataset.state = "offline";
        els.screenState.textContent = "读不到设备 / the device is unreachable";
      }
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.screenState.dataset.state = "offline";
      els.screenState.textContent = "读不到设备 / the device is unreachable";
    } finally {
      els.gearButtons.forEach(function (button) {
        button.disabled = false;
      });
    }
  }

  async function loadInterval() {
    try {
      var response = await api("/api/config");
      var config = await response.json();
      var push = config && config.push ? config.push : {};
      var ms = push.intervalMs;
      els.interval.textContent = typeof ms === "number" ? ms + " ms" : "—";
      // 内容源放在设备卡片里：看板与照片是两种完全不同的画面，得一眼看出在推哪一个。
      // The content source sits in the device card: a dashboard and a photo look nothing alike, so
      // which one is being pushed must read at a glance.
      els.source.textContent =
        push.source === "image" ? "照片 / photo" : push.source === "dashboard" ? "看板 / dashboard" : "—";
      // 定时内容已经是那张照片时，页面载入后先选中它；用户在列表里改选则是另一回事。
      // When a photo is already the timer's source it starts out selected; picking another row in
      // the list is a separate act.
      if (typeof push.image === "string" && selectedImage === null) setSelectedImage(push.image);
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.interval.textContent = "—";
      els.source.textContent = "—";
    }
  }

  // 内容源：读配置里的 push.source，把切换条、预览方向、设备卡那一行与提示语一次对齐。
  // 这里失败不吭声：401 已经由 api() 请过口令，403 也在那一层有统一去处。
  // The content source: read `push.source` and line up the switch bar, the preview's orientation,
  // the device card's row and the note in one pass. A failure here stays quiet — api() has already
  // asked for the password on a 401, and a 403 lands in that same layer.
  async function loadSource() {
    try {
      var response = await api("/api/config");
      var raw = await response.json();
      var config = raw !== null && typeof raw === "object" ? raw : {};
      var push = config.push !== null && typeof config.push === "object" ? config.push : {};
      var source = push.source === "clock" || push.source === "image" ? push.source : "dashboard";
      els.sourceButtons.forEach(function (button) {
        button.setAttribute("aria-pressed", button.dataset.source === source ? "true" : "false");
      });
      // 提示只说「现在推的是哪个」：照片带文件名，时钟带城市，区块看板就在当前栏，留空。
      // The note only says which source is live: a photo brings its file name, the clock its city,
      // and the dashboard needs nothing since it is the section the note sits in.
      if (source === "image") {
        els.sourceNote.textContent =
          typeof push.image === "string" && push.image !== "" ? "当前：照片 · " + push.image : "当前：照片";
      } else if (source === "clock") {
        var city = config.clock !== null && typeof config.clock === "object" ? config.clock.city : null;
        var name = city !== null && typeof city === "object" ? city.name : null;
        els.sourceNote.textContent =
          "当前：时钟看板 · " + (typeof name === "string" && name !== "" ? name : DEFAULT_CLOCK_CITY);
      } else {
        els.sourceNote.textContent = "";
      }
      // 预览框按当前源的朝向取比例：竖版 684:1216，横版 1216:684。
      // The preview frame takes the ratio of the current source: portrait 684:1216, landscape 1216:684.
      els.preview.dataset.orientation = source === "clock" ? "landscape" : "portrait";
      els.source.textContent = SOURCE_LABELS[source] ?? source;
    } catch (error) {
      return;
    }
  }
  // 切内容源：先读盘上那份完整配置再只改 push.source 一格，device、dashboard 与 clock 原样带回去。
  // Switch the source: the whole config is read off the disk and only `push.source` changes, so
  // device, dashboard and clock ride along untouched.
  async function setSource(next) {
    setResult("切换中… / switching…", "");
    try {
      var read = await api("/api/config");
      if (!read.ok) throw new Error("HTTP " + read.status);
      var config = await read.json();
      var push = Object.assign({}, config.push, { source: next });
      var response = await api("/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.assign({}, config, { push: push })),
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      setResult("已切到 " + SOURCE_LABELS[next], "");
      await loadSource();
      await loadPreview();
    } catch (error) {
      if (error.message === "unauthorized") setResult("需要口令 / password required", "warn");
      else setResult("切换失败 / switch failed: " + error.message, "bad");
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

  /* ---- 照片 / Photo ---- */

  // 选中一张照片：列表行、提示行与那两个按钮一起变，状态只有一个来源。
  // Selecting a photo moves the list row, the note and the two buttons together; the state has one
  // source only.
  function setSelectedImage(id) {
    selectedImage = id;
    els.photoActions.hidden = id === null;
    els.photoSelected.hidden = id === null;
    els.photoSelected.textContent = id === null ? "" : "选中 / selected: " + id;
    for (var index = 0; index < els.photoList.children.length; index += 1) {
      var row = els.photoList.children[index];
      if (row.dataset && row.dataset.id === id) row.setAttribute("data-selected", "");
      else row.removeAttribute("data-selected");
    }
  }

  // 盘上那几张照片：文件名（id）加保存时间，点一行即选中。
  // The photos on disk: the id plus the save time; clicking a row selects it.
  function renderImages(images) {
    els.photoList.textContent = "";
    if (images.length === 0) {
      els.photoList.appendChild(element("p", "photo-empty", "还没有照片 / no photos yet"));
      return;
    }
    images.slice(0, PHOTO_LIST_LIMIT).forEach(function (image) {
      var row = element("button", "photo-row");
      row.type = "button";
      row.dataset.id = image.id;
      row.appendChild(element("span", "photo-id", image.id));
      row.appendChild(element("span", "photo-time", formatTime(image.modified)));
      row.addEventListener("click", function () {
        setSelectedImage(image.id);
        setResult("已选中 " + image.id + " / selected", "");
      });
      els.photoList.appendChild(row);
    });
    // 列表重画后行都是新的，选中态得重新标上去。
    // The rows are new after a repaint, so the selection is marked again.
    if (selectedImage !== null) setSelectedImage(selectedImage);
  }

  async function loadImages() {
    try {
      var response = await api("/api/images");
      if (!response.ok) throw new Error("HTTP " + response.status);
      var payload = await response.json();
      renderImages(payload && Array.isArray(payload.images) ? payload.images : []);
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.photoList.textContent = "";
      els.photoList.appendChild(element("p", "photo-empty", "读不到照片列表 / the photo list could not be read"));
    }
  }

  // 上传：失败原因直接用后端口径写进状态行，不弹窗、不猜。
  // Upload: a failure is written into the status line in the backend's own words — no dialog, no
  // guessing.
  async function uploadPhoto() {
    var file = els.photoFile.files && els.photoFile.files[0];
    if (!file) {
      setResult("先选一张照片 / choose an image first", "warn");
      return;
    }
    els.photoUpload.disabled = true;
    setResult("上传中… / uploading…", "");
    try {
      var body = new FormData();
      body.append("file", file, file.name);
      var response = await api("/api/image", { method: "POST", body: body });
      var payload = null;
      try {
        payload = await response.json();
      } catch (error) {
        payload = null;
      }
      if (!response.ok) {
        var reason =
          payload !== null && typeof payload.message === "string" ? payload.message : "HTTP " + response.status;
        setResult("上传失败 / upload failed: " + reason, "bad");
        return;
      }
      setSelectedImage(payload.id);
      setResult("已上传，" + Math.max(1, Math.round(payload.bytes / 1024)) + " KB / uploaded", "good");
      els.photoFile.value = "";
      await loadImages();
      await loadPreview();
    } catch (error) {
      if (error.message === "unauthorized") setResult("需要口令 / password required", "warn");
      else setResult("上传请求失败 / the upload request failed: " + error.message, "bad");
    } finally {
      els.photoUpload.disabled = false;
    }
  }

  // 设为定时内容：先读盘上那份完整配置再只改 push 里两格，device 与 dashboard 原样带回去。
  // Use for the timer: the whole config is read off the disk and only two cells of `push` change, so
  // device and dashboard ride along untouched.
  async function usePhotoForTimer() {
    if (selectedImage === null) {
      setResult("先选一张照片 / pick a photo first", "warn");
      return;
    }
    els.photoSet.disabled = true;
    setResult("设置中… / saving…", "");
    try {
      var read = await api("/api/config");
      if (!read.ok) throw new Error("HTTP " + read.status);
      var config = await read.json();
      var push = Object.assign({}, config.push, { source: "image", image: selectedImage });
      var response = await api("/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.assign({}, config, { push: push })),
      });
      var payload = null;
      try {
        payload = await response.json();
      } catch (error) {
        payload = null;
      }
      if (!response.ok) {
        var reason =
          payload !== null && typeof payload.message === "string" ? payload.message : "HTTP " + response.status;
        setResult("设置失败 / failed: " + reason, "bad");
        return;
      }
      setResult("已设为定时内容 / the timer now pushes this photo", "good");
      await loadInterval();
      await loadPreview();
    } catch (error) {
      if (error.message === "unauthorized") setResult("需要口令 / password required", "warn");
      else setResult("设置请求失败 / the request failed: " + error.message, "bad");
    } finally {
      els.photoSet.disabled = false;
    }
  }

  /* ---- 书库 / Books ---- */

  // 字节换 KB：不足 1 KB 报 1 KB，与照片上传的提示口径一致。
  // Bytes to KB: anything under 1 KB reads as 1 KB, the same wording the photo upload uses.
  function formatKiB(bytes) {
    if (typeof bytes !== "number" || !isFinite(bytes)) return "—";
    return Math.max(1, Math.round(bytes / 1024)) + " KB";
  }

  // 应答正文：不是 JSON（反代的 HTML 之类的）就当没有，不让它把整段流程打断。
  // The response body: anything that is not JSON (a proxy's HTML, say) counts as none, so it never
  // breaks the flow.
  async function readJson(response) {
    try {
      return await response.json();
    } catch (error) {
      return null;
    }
  }

  // 失败原因：优先用后端的 message，其次用状态码。
  // The failure's reason: the backend's own message first, the status code second.
  function failureText(payload, response) {
    if (payload !== null && typeof payload === "object" && typeof payload.message === "string") return payload.message;
    return "HTTP " + response.status;
  }

  function setBooksResult(text, tone) {
    els.booksResult.textContent = text;
    if (tone) els.booksResult.setAttribute("data-tone", tone);
    else els.booksResult.removeAttribute("data-tone");
  }

  // 设备状态那一行三句话：就绪时报剩余空间、不在传书页要人切页、别的只说读不到。
  // Three sentences for the device line: free space when ready, switch pages when elsewhere, and
  // just "unreadable" for anything else.
  function bookDeviceText(device) {
    if (device === null || typeof device !== "object") return "读不到设备 / the device could not be read";
    if (device.ok === true) {
      if (typeof device.freeBytes !== "number" || !isFinite(device.freeBytes)) return "设备就绪 / the device is ready";
      var free = Math.max(0, Math.round(device.freeBytes / 1024));
      return "设备就绪，" + free + " KB 可用 / ready, " + free + " KB free";
    }
    if (device.reason === "not_transfer") return "设备不在传书页，切到传书页后再同步 / the device is not on the Transfer page";
    if (device.reason === "unreachable") return "读不到设备，是否同一网络？ / the device is unreachable";
    return "设备暂时不可用：" + String(device.reason) + " / the device is not available right now";
  }

  // 设备状态沿用设备卡那三个 data-state，配色不用另写一套。
  // The device line reuses the device card's three data-state values, so no second palette.
  function bookDeviceState(device) {
    if (device === null || typeof device !== "object" || device.ok !== true) {
      return device !== null && typeof device === "object" && device.reason === "not_transfer" ? "elsewhere" : "offline";
    }
    return "online";
  }

  // 一本书在设备上的状态：设备读不到就未知，否则按名字找，大小一致才是设备已有。
  // One book's state on the device: unknown when the device could not be read, otherwise found by
  // name, and only an equal size counts as already there.
  function bookRowStatus(book, device) {
    if (device === null || typeof device !== "object" || device.ok !== true || !Array.isArray(device.items)) {
      return "unknown";
    }
    for (var index = 0; index < device.items.length; index += 1) {
      var item = device.items[index];
      if (item !== null && typeof item === "object" && item.name === book.name) {
        return item.size === book.bytes ? "same" : "size";
      }
    }
    return "only";
  }

  var BOOK_STATUS = {
    same: ["设备已有 / on device", "online"],
    size: ["大小不同 / size differs", "elsewhere"],
    only: ["只在服务器 / server only", "elsewhere"],
    unknown: ["设备状态未知 / device unknown", "offline"],
  };

  // 服务器书目一行：名字、大小与时间，右侧一个设备状态小标。设备那一段读不到也把服务器书目列完。
  // One server book per row: name, size and time, with the device state as a small tag on the right.
  // The server list is shown in full even when the device section could not be read.
  function renderBooks(payload) {
    var server = payload !== null && typeof payload === "object" && Array.isArray(payload.server) ? payload.server : [];
    var device = payload !== null && typeof payload === "object" && payload.device ? payload.device : null;
    els.booksDevice.textContent = bookDeviceText(device);
    els.booksDevice.dataset.state = bookDeviceState(device);

    els.bookList.textContent = "";
    if (server.length === 0) {
      els.bookList.appendChild(element("p", "photo-empty", "服务器上还没有书 / no books on the server yet"));
      return;
    }
    server.forEach(function (book) {
      var row = element("div", "book-row");
      row.appendChild(element("span", "book-name", book.name));
      row.appendChild(element("span", "book-meta", formatKiB(book.bytes) + " · " + formatTime(book.modified)));
      var status = BOOK_STATUS[bookRowStatus(book, device)];
      var tag = element("span", "book-status", status[0]);
      tag.dataset.state = status[1];
      row.appendChild(tag);
      els.bookList.appendChild(row);
    });
  }

  async function loadBooks() {
    try {
      var response = await api("/api/books");
      if (!response.ok) throw new Error("HTTP " + response.status);
      renderBooks(await response.json());
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.booksDevice.dataset.state = "offline";
      els.booksDevice.textContent = "读不到书库 / the library could not be read";
      els.bookList.textContent = "";
      els.bookList.appendChild(element("p", "photo-empty", "读不到书库列表 / the book list could not be read"));
    }
  }

  // 上传：成功后刷新列表并报一本的名字与大小；失败原因直接用后端口径。
  // Upload: a success refreshes the list and reports the one book's name and size; a failure is
  // written in the backend's own words.
  async function uploadBook() {
    var file = els.bookFile.files && els.bookFile.files[0];
    if (!file) {
      setBooksResult("先选一本书 / choose a book first", "warn");
      return;
    }
    els.bookUpload.disabled = true;
    setBooksResult("上传中… / uploading…", "");
    try {
      var body = new FormData();
      body.append("file", file, file.name);
      var response = await api("/api/book", { method: "POST", body: body });
      var payload = await readJson(response);
      if (!response.ok) {
        setBooksResult("上传失败 / upload failed: " + failureText(payload, response), "bad");
        return;
      }
      setBooksResult("已上传 " + payload.name + " " + formatKiB(payload.bytes) + " / uploaded", "good");
      els.bookFile.value = "";
      await loadBooks();
    } catch (error) {
      if (error.message === "unauthorized") setBooksResult("需要口令 / password required", "warn");
      else setBooksResult("上传请求失败 / the upload request failed: " + error.message, "bad");
    } finally {
      els.bookUpload.disabled = false;
    }
  }

  // 同步：设备不在传书页时把后端那句 `hint` 原样贴在提示行，推了哪几本、还剩几本都在同一行说完。
  // Sync: when the device is elsewhere the backend's own `hint` goes into the status line, and what
  // was pushed and what is left are said in that same line.
  async function syncBooks() {
    els.bookSync.disabled = true;
    setBooksResult("同步中… / syncing…", "");
    try {
      var response = await api("/api/books/sync", { method: "POST" });
      var payload = await readJson(response);
      if (!response.ok) {
        setBooksResult("同步失败 / sync failed: " + failureText(payload, response), "bad");
        return;
      }
      if (payload === null || typeof payload !== "object" || payload.ok !== true) {
        setBooksResult(failureText(payload, response), "warn");
        await loadBooks();
        return;
      }
      var pushed = Array.isArray(payload.pushed) ? payload.pushed : [];
      var failed = Array.isArray(payload.failed) ? payload.failed : [];
      var text =
        pushed.length === 0
          ? "设备上已经是最新的 / the device is up to date"
          : "已推送 " + pushed.length + " 本 / " + pushed.length + " pushed: " + pushed.join("、");
      if (typeof payload.remaining === "number" && payload.remaining > 0) {
        text += "；还有 " + payload.remaining + " 本留给下一次 / " + payload.remaining + " left for next time";
      }
      if (failed.length > 0) {
        text +=
          "；失败 " +
          failed.length +
          " 本 / " +
          failed.length +
          " failed: " +
          failed
            .map(function (row) {
              return row !== null && typeof row === "object" ? row.name + "（" + row.reason + "）" : String(row);
            })
            .join("、");
      }
      setBooksResult(text, failed.length > 0 ? "bad" : "good");
      await loadBooks();
    } catch (error) {
      if (error.message === "unauthorized") setBooksResult("需要口令 / password required", "warn");
      else setBooksResult("同步请求失败 / the sync request failed: " + error.message, "bad");
    } finally {
      els.bookSync.disabled = false;
    }
  }

  /* ---- 看板编辑器 / The dashboard editor ---- */

  // 表单拥有的键由 model.js 负责，这里只留区块类型的下拉文案。
  // model.js owns the form's keys; only the kind dropdown's wording lives here.
  var BLOCK_KINDS = [
    ["text", "文字 / Text"],
    ["list", "清单 / List"],
    ["cards", "卡片 / Cards"],
  ];

  function element(tag, className, content) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }

  function button(label, className, onClick) {
    var node = element("button", className, label);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  }

  function moveButton(label, title, onClick) {
    var node = button(label, "secondary small", onClick);
    node.setAttribute("aria-label", title);
    node.title = title;
    return node;
  }

  /* ---- 绘制表单 / Painting the form ---- */

  function field(labelText, control) {
    var wrap = element("label", "field");
    wrap.appendChild(element("span", "field-label", labelText));
    wrap.appendChild(control);
    return wrap;
  }

  // 文字输入框：只负责取值与取消红框，必填与否交给 model.js 的 validate。
  // A text input: it holds the value and clears the red frame; model.js's validate owns what is
  // required.
  function textInput(className, value, options) {
    var settings = options || {};
    var input = document.createElement("input");
    input.type = "text";
    input.className = className;
    input.value = value;
    if (settings.placeholder) input.placeholder = settings.placeholder;
    if (settings.label) input.setAttribute("aria-label", settings.label);
    input.addEventListener("input", function () {
      // 一敲字就把红框取消，错误提示交给下一次保存。
      // Typing clears the red frame; the next save reports again.
      input.removeAttribute("data-invalid");
      if (settings.onInput) settings.onInput(input.value);
    });
    return input;
  }

  function itemNode(block, item) {
    var asCard = block.type === "cards";
    var row = element("div", "item");

    if (asCard) {
      row.appendChild(
        field(
          "状态 / Status",
          textInput("item-status", item.status, {
            placeholder: "可空 / optional",
            label: "状态 / Status",
            onInput: function (value) {
              item.status = value;
            },
          }),
        ),
      );
    } else {
      var done = document.createElement("input");
      done.type = "checkbox";
      done.className = "item-done";
      done.checked = item.done === true;
      done.setAttribute("aria-label", "完成 / Done");
      done.addEventListener("change", function () {
        item.done = done.checked;
      });
      row.appendChild(field("完成 / Done", done));
    }

    row.appendChild(
      field(
        "文字 / Text",
        textInput("item-text", item.text, {
          placeholder: "必填 / required",
          label: "文字 / Text",
          onInput: function (value) {
            item.text = value;
          },
        }),
      ),
    );
    row.appendChild(
      field(
        "说明 / Detail",
        textInput("item-detail", item.detail, {
          placeholder: "可空 / optional",
          label: "说明 / Detail",
          onInput: function (value) {
            item.detail = value;
          },
        }),
      ),
    );

    var actions = element("div", "item-actions");
    actions.appendChild(
      moveButton("↑", "上移 / Move up", function () {
        moveItem(block, item, -1);
      }),
    );
    actions.appendChild(
      moveButton("↓", "下移 / Move down", function () {
        moveItem(block, item, 1);
      }),
    );
    actions.appendChild(
      button("删除 / Remove", "secondary small", function () {
        removeItem(block, item);
      }),
    );
    row.appendChild(actions);

    item.node = row;
    return row;
  }

  function itemsNode(block) {
    var wrap = element("div", "items");
    block.items.forEach(function (item) {
      wrap.appendChild(itemNode(block, item));
    });
    wrap.appendChild(
      button("加一条 / Add row", "secondary small", function () {
        block.items.push(emptyItem(block.type === "cards"));
        renderBlocks();
      }),
    );
    return wrap;
  }

  // 区块头一行带序号：错误提示里的「第 2 个块」能直接对到眼前这一块。
  // The block header starts with its number, so an error saying "block 2" points at the block on screen.
  function blockNode(block, index) {
    var node = element("article", "block");
    node.dataset.kind = block.type;

    var kind = document.createElement("select");
    kind.className = "block-kind";
    kind.setAttribute("aria-label", "区块类型 / Block kind");
    BLOCK_KINDS.forEach(function (pair) {
      var option = document.createElement("option");
      option.value = pair[0];
      option.textContent = pair[1];
      kind.appendChild(option);
    });
    kind.value = block.type;
    kind.addEventListener("change", function () {
      switchKind(block, kind.value);
      renderBlocks();
    });

    var head = element("div", "block-head");
    head.appendChild(element("span", "block-no", "区块 " + (index + 1) + " / block " + (index + 1)));
    head.appendChild(field("类型 / Kind", kind));
    head.appendChild(
      field(
        "小标题 / Heading",
        textInput("block-heading", block.heading, {
          placeholder: "可空 / optional",
          label: "小标题 / Heading",
          onInput: function (value) {
            block.heading = value;
          },
        }),
      ),
    );
    head.appendChild(
      button("删除 / Remove", "secondary small", function () {
        removeBlock(block);
      }),
    );
    node.appendChild(head);

    if (block.type === "text") {
      var body = document.createElement("textarea");
      body.className = "block-body";
      body.rows = 4;
      body.value = block.body;
      body.setAttribute("aria-label", "正文 / Body");
      body.addEventListener("input", function () {
        body.removeAttribute("data-invalid");
        block.body = body.value;
      });
      node.appendChild(field("正文 / Body", body));
    } else {
      node.appendChild(itemsNode(block));
    }

    block.node = node;
    return node;
  }

  function renderBlocks() {
    els.blocks.textContent = "";
    if (draft === null) return;
    if (draft.blocks.length === 0) {
      els.blocks.appendChild(
        element("p", "blocks-empty", "还没有区块，用下面的按钮加一个 / no blocks yet — add one below"),
      );
      return;
    }
    draft.blocks.forEach(function (block, index) {
      els.blocks.appendChild(blockNode(block, index));
    });
  }

  function fillEditor() {
    els.title.value = draft.title;
    els.subtitle.value = draft.subtitle;
    els.footer.value = draft.footer;
    els.fontSize.value = draft.fontSize;
    [els.title, els.subtitle, els.footer, els.fontSize].forEach(function (control) {
      control.removeAttribute("data-invalid");
    });
    renderBlocks();
  }

  // 四个标量字段直接写回页面模型；一改就把红框取消，错误提示留给下一次保存。
  // The four scalar fields write straight into the page model; a change clears the red frame and
  // leaves the next save to report again.
  function bindScalar(control, key, event) {
    control.addEventListener(event, function () {
      control.removeAttribute("data-invalid");
      if (draft !== null) draft[key] = control.value;
    });
  }

  /* ---- 编辑动作 / Edits ---- */

  function moveItem(block, item, delta) {
    var from = block.items.indexOf(item);
    var to = from + delta;
    if (from === -1 || to < 0 || to >= block.items.length) return;
    block.items.splice(to, 0, block.items.splice(from, 1)[0]);
    renderBlocks();
  }

  function removeItem(block, item) {
    var at = block.items.indexOf(item);
    if (at === -1) return;
    block.items.splice(at, 1);
    renderBlocks();
  }

  function removeBlock(block) {
    var at = draft.blocks.indexOf(block);
    if (at === -1) return;
    draft.blocks.splice(at, 1);
    renderBlocks();
  }

  // 换类型时把内容搬过去，不丢已敲的字；卡片不带 done，清单不带 status。
  // Switching kinds carries the content over so nothing typed is lost; cards drop done and lists
  // drop status.
  function switchKind(block, kind) {
    if (kind === block.type) return;
    if (kind === "text") {
      var lines = block.items
        ? block.items.map(function (item) {
            return item.text;
          })
        : [];
      block.type = "text";
      block.body = lines.join("\n");
      delete block.items;
      return;
    }
    var items = block.items;
    if (block.type === "text") {
      items = block.body
        .split("\n")
        .filter(function (line) {
          return line.trim() !== "";
        })
        .map(function (line) {
          return { text: line, detail: "" };
        });
    }
    block.type = kind;
    block.items = items.map(function (item) {
      return itemModel(item, kind === "cards");
    });
    delete block.body;
  }

  function addBlock(kind) {
    if (draft === null) return;
    var block = emptyBlock(kind);
    draft.blocks.push(block);
    renderBlocks();
    // 新区块在末尾，把光标直接放进它的第一个输入框。
    // The new block is last, so the caret goes straight into its first input.
    var first = block.node ? block.node.querySelector("input, textarea") : null;
    if (first) first.focus();
  }

  /* ---- 校验与保存 / Validation and saving ---- */

  function markInvalid(control) {
    if (!control) return;
    control.setAttribute("data-invalid", "");
    control.focus();
  }

  // 存成功就把红框全收掉：上次失败留下的标记不该挂在已经存好的表单上。
  // A successful save clears every red frame, so a failure's marks never outlive the fix.
  function clearInvalid() {
    els.editorForm.querySelectorAll("[data-invalid]").forEach(function (control) {
      control.removeAttribute("data-invalid");
    });
  }

  function setEditorResult(message, tone) {
    els.editorResult.textContent = message;
    if (tone) els.editorResult.setAttribute("data-tone", tone);
    else els.editorResult.removeAttribute("data-tone");
  }

  // 页面模型里的路径 → 表单上的控件。路径由 model.js 的 validate 给出，形如 `title` 或
  // `blocks[3].items[0].text`；定位不到就返回 null，不猜。
  // A page-model path becomes the control on the form. The paths come from model.js's validate as
  // `title` or `blocks[3].items[0].text`; null is returned when nothing matches instead of guessing.
  function controlForPath(path) {
    if (typeof path !== "string") return null;
    if (path === "title") return els.title;
    if (path === "subtitle") return els.subtitle;
    if (path === "footer") return els.footer;
    if (path === "fontSize") return els.fontSize;
    var atBlock = /^blocks\[(\d+)\]/.exec(path);
    if (atBlock === null || draft === null) return null;
    var block = draft.blocks[Number(atBlock[1])];
    if (block === undefined || !block.node) return null;
    var atItem = /^blocks\[\d+\]\.items\[(\d+)\]/.exec(path);
    if (atItem !== null) {
      var item = block.items ? block.items[Number(atItem[1])] : undefined;
      var row = item !== undefined && item.node ? item.node.querySelector(".item-text") : null;
      return row !== null ? row : block.node.querySelector("input, textarea");
    }
    if (/\.body$/.test(path)) return block.node.querySelector(".block-body");
    return block.node.querySelector("input, textarea");
  }

  // 把出错的地方都标红、光标放到第一处；提示只说第一处，多处时补一句总数。
  // Frames every offending control and puts the caret on the first; the line names the first problem
  // and adds a count when there is more than one.
  function reportProblems(problems) {
    var first = null;
    problems.forEach(function (problem) {
      var control = controlForPath(problem.path);
      if (control === null) return;
      control.setAttribute("data-invalid", "");
      if (first === null) first = control;
    });
    if (first !== null) first.focus();
    var message = problems[0].message;
    if (problems.length > 1) message += "（共 " + problems.length + " 处 / " + problems.length + " problems）";
    setEditorResult(message, "bad");
  }

  // 400 的 message 里带 `blocks[i].items[j]` 路径，code 直接说 `title` / `font_size`：
  // 能定位就把光标放到那个字段上，定位不到就只显示 message。
  // A 400's message carries a `blocks[i].items[j]` path and its code names `title` / `font_size`
  // outright; when it can be located the caret goes there, and when it cannot only the message shows.
  function focusFromCode(code, message) {
    if (code === "title") return markInvalid(els.title);
    if (code === "font_size") return markInvalid(els.fontSize);
    if (typeof message !== "string") return;
    var atBlock = /blocks\[(\d+)\]/.exec(message);
    if (atBlock === null) return;
    var atItem = /items\[(\d+)\]/.exec(message);
    var tail = atItem === null ? "" : ".items[" + atItem[1] + "].text";
    markInvalid(controlForPath("blocks[" + atBlock[1] + "]" + tail));
  }

  function clockText(at) {
    var date = new Date(at);
    function pad(value) {
      return value < 10 ? "0" + value : String(value);
    }
    return pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
  }

  // 页面载入时把盘上那份看板填进表单；读不到只改编辑器那一行，不动其他面板。
  // Fills the form with the dashboard on disk at load time; a failure only touches the editor's own
  // line and leaves the other panels alone.
  async function loadDashboard() {
    try {
      var response = await api("/api/dashboard");
      if (!response.ok) throw new Error("HTTP " + response.status);
      draft = fromJson(await response.json());
      fillEditor();
      setEditorResult("", "");
    } catch (error) {
      if (error.message === "unauthorized") return;
      setEditorResult("读不到看板 / the dashboard could not be read: " + error.message, "bad");
    }
  }

  async function saveDashboard() {
    if (draft === null) {
      setEditorResult("看板还没读到 / the dashboard has not loaded yet", "bad");
      return;
    }
    // 校验在 model.js：有错就一个字都不发，只把光标与红框放到位，等用户改完再存。
    // Validation lives in model.js: with a problem nothing is sent at all — the caret and the red
    // frames move to the offenders and the user fixes them first.
    var problems = validate(draft);
    if (problems.length > 0) {
      reportProblems(problems);
      return;
    }
    els.save.disabled = true;
    setEditorResult("保存中… / saving…", "");
    try {
      var response = await api("/api/dashboard", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(toJson(draft)),
      });
      var payload = null;
      try {
        payload = await response.json();
      } catch (error) {
        payload = null;
      }
      if (!response.ok) {
        // 失败时一个字都不清：表单、光标、后端 message 全留在原处。
        // Nothing is cleared on failure: the form, the caret and the backend message all stay put.
        var message =
          payload !== null && typeof payload.message === "string" ? payload.message : "HTTP " + response.status;
        setEditorResult("保存失败 / save failed: " + message, "bad");
        focusFromCode(payload !== null ? payload.code : undefined, message);
        return;
      }
      setEditorResult("已保存 / saved · " + clockText(Date.now()), "good");
      clearInvalid();
      await loadPreview();
    } catch (error) {
      if (error.message === "unauthorized") setEditorResult("需要口令 / password required", "warn");
      else setEditorResult("保存请求失败 / the save request failed: " + error.message, "bad");
    } finally {
      els.save.disabled = false;
    }
  }

  /* ---- 状态轮询 / Status polling ---- */

  var pollTimer = null;

  function startPolling() {
    if (pollTimer !== null) return;
    pollTimer = setInterval(function () {
      loadDevice({ soft: true });
    }, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (pollTimer === null) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  // 页面藏起来就停轮询，回到前台立刻补一次再续上：手机上不后台空转。
  // A hidden page stops polling; coming back takes one sample at once and resumes, so a phone does
  // not keep waking up in the background.
  function onVisibilityChange() {
    if (document.hidden) {
      stopPolling();
      return;
    }
    loadDevice({ soft: true });
    startPolling();
  }

  function refreshAll() {
    loadDevice();
    loadInterval();
    loadSource();
    loadPreview();
    loadImages();
    loadBooks();
    loadDashboard();
  }

  /* ---- 顶部四栏 / The four top sections ---- */

  var PANES = ["dashboard", "photo", "books", "device"];
  var DEFAULT_PANE = "dashboard";

  // 地址栏 # 里的栏名，认不出就回看板：刷新后与分享出去的链接都停在同一栏。
  // The section name in the URL hash, falling back to the dashboard: a reload or a shared link
  // lands on the same section.
  function paneFromHash() {
    var name = location.hash.replace(/^#/, "");
    return PANES.indexOf(name) >= 0 ? name : DEFAULT_PANE;
  }

  // 只切显示与选中态，不动数据：各栏的数据还是 refreshAll() 一次取齐。
  // Only visibility and the selected state change here, never the data: refreshAll() still fetches
  // every section's data at once.
  function showPane(name) {
    PANES.forEach(function (key) {
      var pane = document.getElementById("pane-" + key);
      if (pane) pane.toggleAttribute("data-active", key === name);
      var tab = document.querySelector('.tab[data-pane="' + key + '"]');
      if (tab) {
        tab.setAttribute("aria-selected", key === name ? "true" : "false");
        tab.tabIndex = key === name ? 0 : -1;
      }
    });
  }

  function paneTabs() {
    return Array.prototype.slice.call(document.querySelectorAll(".tab"));
  }

  function focusTab(tabs, index) {
    var next = tabs[(index + tabs.length) % tabs.length];
    next.focus();
    showPane(next.dataset.pane);
    history.replaceState(null, "", "#" + next.dataset.pane);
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
    els.source = document.getElementById("push-source");
    els.sourceNote = document.getElementById("source-note");
    els.sourceButtons = Array.prototype.slice.call(document.querySelectorAll(".source"));
    els.photoFile = document.getElementById("photo-file");
    els.photoUpload = document.getElementById("photo-upload");
    els.photoActions = document.getElementById("photo-actions");
    els.photoSet = document.getElementById("photo-set");
    els.photoPush = document.getElementById("photo-push");
    els.photoSelected = document.getElementById("photo-selected");
    els.photoList = document.getElementById("photo-list");
    els.booksDevice = document.getElementById("books-device");
    els.bookFile = document.getElementById("book-file");
    els.bookUpload = document.getElementById("book-upload");
    els.bookSync = document.getElementById("book-sync");
    els.bookList = document.getElementById("book-list");
    els.booksResult = document.getElementById("books-result");
    els.auth = document.getElementById("auth");
    els.authForm = document.getElementById("auth-form");
    els.password = document.getElementById("password");
    els.editorForm = document.getElementById("editor-form");
    els.title = document.getElementById("dash-title");
    els.subtitle = document.getElementById("dash-subtitle");
    els.footer = document.getElementById("dash-footer");
    els.fontSize = document.getElementById("dash-font-size");
    els.blocks = document.getElementById("dash-blocks");
    els.save = document.getElementById("save");
    els.editorResult = document.getElementById("editor-result");
    els.addText = document.getElementById("add-text");
    els.addList = document.getElementById("add-list");
    els.addCards = document.getElementById("add-cards");
    els.screenShot = document.getElementById("device-screen");
    els.screenState = document.getElementById("screen-state");
    els.screenOrientation = document.getElementById("screen-orientation");
    els.screenSize = document.getElementById("screen-size");
    els.screenRefresh = document.getElementById("screen-refresh");
    els.gearButtons = document.querySelectorAll("[data-gear]");
  }

  function start() {
    pick();
    password = sessionStorage.getItem(PASSWORD_KEY) || "";

    showPane(paneFromHash());
    document.querySelectorAll(".tab").forEach(function (tab) {
      tab.addEventListener("click", function () {
        var target = tab.dataset.pane;
        showPane(target);
        history.replaceState(null, "", "#" + target);
      });
    });
    var tabs = paneTabs();
    tabs.forEach(function (tab, index) {
      tab.addEventListener("keydown", function (event) {
        if (event.key === "ArrowRight" || event.key === "ArrowDown") {
          event.preventDefault();
          focusTab(tabs, index + 1);
        } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          event.preventDefault();
          focusTab(tabs, index - 1);
        } else if (event.key === "Home") {
          event.preventDefault();
          focusTab(tabs, 0);
        } else if (event.key === "End") {
          event.preventDefault();
          focusTab(tabs, tabs.length - 1);
        }
      });
    });
    window.addEventListener("hashchange", function () {
      showPane(paneFromHash());
    });

    els.push.addEventListener("click", pushNow);
    els.sourceButtons.forEach(function (button) {
      button.addEventListener("click", function () {
        setSource(button.dataset.source);
      });
    });
    els.refresh.addEventListener("click", loadPreview);
    els.screenRefresh.addEventListener("click", loadDeviceScreen);
    els.gearButtons.forEach(function (button) {
      button.addEventListener("click", function () {
        setGear(button.dataset.gear);
      });
    });
    els.photoUpload.addEventListener("click", uploadPhoto);
    els.photoSet.addEventListener("click", usePhotoForTimer);
    els.photoPush.addEventListener("click", pushNow);
    els.bookUpload.addEventListener("click", uploadBook);
    els.bookSync.addEventListener("click", syncBooks);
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

    els.editorForm.addEventListener("submit", function (event) {
      event.preventDefault();
      saveDashboard();
    });
    bindScalar(els.title, "title", "input");
    bindScalar(els.subtitle, "subtitle", "input");
    bindScalar(els.footer, "footer", "input");
    bindScalar(els.fontSize, "fontSize", "change");
    els.addText.addEventListener("click", function () {
      addBlock("text");
    });
    els.addList.addEventListener("click", function () {
      addBlock("list");
    });
    els.addCards.addEventListener("click", function () {
      addBlock("cards");
    });
    document.addEventListener("visibilitychange", onVisibilityChange);

    refreshAll();
    startPolling();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
