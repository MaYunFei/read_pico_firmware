/*
 * 中文：网页壳的脚本，原生 JS、无构建。只做六件事：读设备状态、拉服务端预览图、手动推一拍、
 * 管照片库（批量上传、缩略图列表、大图查看、删除、设为定时内容与轮播设置）、
 * 管书库（上传 / 列表 / 同步到设备传书页）、
 * 只读显示定时间隔与内容源。不再有看板编辑器。
 * 所有请求都走相对路径的 /api；口令存在本标签页的 sessionStorage 里，只以 Basic 头带出，
 * 关掉即失效，不进 URL、不写持久存储。
 *
 * English: The page shell's script: plain JS, no build step. It does six things only — read the
 * device state, fetch the server-rendered preview, push once by hand, keep the photo library
 * (batch upload, thumbnail grid, viewer, delete, use as the timer's source and slideshow
 * settings), keep the book library (upload, list, sync to the device's Transfer page),
 * and show the cadence and the content source read-only. There is no dashboard editor any more.
 * Every request goes to a relative /api path;
 * the password lives in this tab's sessionStorage and leaves only as a Basic header — gone when the
 * tab closes, never in a URL, never in a persistent store.
 */

"use strict";

(function () {
  var PASSWORD_KEY = "readpico:password";
  var BASIC_USER = "readpico";

  // 内容源的中文名：内容源开关、提示语与设备卡那一行共用这一份，三处不会各写各的。
  // The sources' Chinese names, shared by the content-source switch, the note and the device
  // card's row so the three of them cannot drift apart.
  var SOURCE_LABELS = { clock: "时钟看板", image: "照片" };
  // 时钟看板的城市缺省值与服务端配置的缺省值一致。
  // The clock board's default city, the same one the server's config defaults to.
  var DEFAULT_CLOCK_CITY = "保定·徐水";

  var password = "";
  var previewUrl = null;
  // 预览与设备屏幕共用的显示大小倍数（默认 1 = 100% 适宽基线，不持久化）。
  // Display-size multiplier shared by the preview and the device screen (default 1 = 100% fit baseline, not persisted).
  var previewScale = 1;
  // 上一次画面图的 object URL，换图前要 revoke，否则每点一次漏一块内存。
  // The last screen image's object URL; revoke it before replacing, or every click leaks one.
  var screenUrl = null;

  // 当前查看的照片 id（服务端给的文件名）；null 表示查看区关着。
  // The photo id open in the viewer (the file name the backend gave it); null means closed.
  var viewerId = null;
  // 口令非空时大图先 fetch 成 blob，这里记着 object URL 以便换图、关闭或载入后释放。
  // With a password the view image is fetched into a blob; this keeps its object URL so replacing,
  // closing or loading can release it.
  var viewerUrl = null;
  // 缩略图的懒加载观察器；重画列表前先解绑旧实例。
  // Lazy-load observer for thumbnails; the old instance is disconnected before repainting the list.
  var thumbObserver = null;
  // 渲染代次：重画列表或换图后，旧请求回来的结果直接丢掉并释放。
  // Repaint generations: a response from an older list or viewer request is dropped and released.
  var thumbGeneration = 0;
  var viewerGeneration = 0;
  // 最近一次 loadSource() 读到的内容源，上传成功后据此决定要不要刷新预览。
  // The source last read by loadSource(), used after an upload to decide whether to refresh the preview.
  var currentSource = "clock";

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

  // 0 与负数不是时间，是「没有」；返回破折号，避免容器重启后出现 1970 年。
  // 0 and negatives are not a time but an absence, so they answer a dash instead of 1970.
  function formatTime(at) {
    if (typeof at !== "number" || !isFinite(at) || at <= 0) return "—";
    var date = new Date(at);
    return date.toLocaleTimeString() + " · " + date.toLocaleDateString();
  }

  function formatPower(device) {
    var parts = [];
    parts.push(device.onUsb ? "已接 USB" : "未接 USB");
    if (typeof device.chargeState === "string" && device.chargeState !== "") parts.push(device.chargeState);
    return parts.join(" · ");
  }

  // 把后端的推送结果翻成一句人话，带上一次尝试的时间；未知状态原样透出，不吞信息。
  // Turns the backend's push outcome into one line plus the last attempt's time when there is one;
  // an unknown status is shown verbatim instead of being swallowed.
  function outcomeText(outcome, at) {
    var suffix = typeof at === "number" && isFinite(at) && at > 0 ? " · " + formatTime(at) : "";
    if (outcome === null || typeof outcome !== "object") return "还没有推送记录" + suffix;
    switch (outcome.status) {
      case "pushed":
        return "已推送 " + outcome.pages + " 页" + suffix;
      case "skipped":
        if (outcome.reason === "too_soon")
          return "距上次成功不足一个间隔（限频）" + suffix;
        if (outcome.reason === "unreachable") return "设备不可达" + suffix;
        if (outcome.reason === "not_canvas") return "设备不在画布页" + suffix;
        if (outcome.reason === "unchanged") return "内容没变，没有推送" + suffix;
        return "跳过：" + outcome.reason + suffix;
      case "render_failed":
        return "渲染失败: " + outcome.message + suffix;
      case "push_failed":
        return (
          "推送失败: " +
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
        return "朝向与内容源不一致：横屏用时钟看板，竖屏用照片";
      if (typeof outcome.message === "string" && outcome.message !== "") return outcome.message;
      return String(outcome.reason);
    }
    if (outcome.reason === "unreachable" || outcome.status === "unreachable") return "设备离线";
    if (outcome.status === "render_failed") return String(outcome.message);
    if (outcome.status === "skipped") return String(outcome.reason);
    return String(outcome.status);
  }
  // 降级文案：连续失败够多或太久没与设备确认同步时，设备卡片的「上次推送」行要说「已经多久没更新」与原因。
  // 优先级高于 outcomeText：成功一次就会覆盖上一次的结果，只有这里能留下「好久没更新」。
  // The degraded line: after enough failures in a row, or no confirmed sync for long, the device
  // card's last-push row says how long the device has gone without an update and why. It outranks
  // outcomeText, which a single success would overwrite.
  function degradedText(device, now) {
    var health = (device && device.health) || {};
    var at = typeof health.lastInSyncAt === "number" ? health.lastInSyncAt : 0;
    // 服务起来后一次都没与设备确认同步：不给分钟数，那会算成 1970 年以来的分钟。健康度跨配置重建保留，
    // 所以这里只说「服务启动后还没确认过」，不意味着设备从来没被推过。
    // Nothing has been confirmed in sync since the service started: no minute count, which would count
    // from 1970. Health survives a config rebuild, so this says only that nothing has been confirmed
    // since start — not that the device has never been pushed to.
    if (at <= 0)
      return "还没有与设备同步过（服务启动后尚未确认设备状态）";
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
      "）"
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

  // `soft` 是事件驱动刷新用的：失败时只把右上角状态胶囊改成离线，不清掉上一次读到的电量、帧数、所在页与推送时间。
  // `soft` is the event-driven refresh flavour: on failure only the top-right state badge turns
  // offline; the last known power, frame count, page and push time are left alone.
  async function loadDevice(options) {
    var soft = Boolean(options && options.soft);
    var device;
    try {
      var response = await api("/api/device");
      device = await response.json();
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.state.dataset.state = "offline";
      els.state.textContent = "离线";
      if (els.devicePage) els.devicePage.textContent = "—";
      if (!soft) els.hint.hidden = false;
      return;
    }

    // 三种状态按设备自己的回答区分：能读到且在画布页、能读到但不在画布页、读不到；
    // 完整所在页另写进设备卡片的「所在页」一行。
    // The three states come from the device's own answer: readable and on the Canvas page,
    // readable but elsewhere, unreadable; the full page name goes to the device card's row.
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
      els.state.textContent = "离线";
      if (els.devicePage) els.devicePage.textContent = "—";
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
      els.state.textContent = "在线";
      if (els.devicePage) els.devicePage.textContent = "画布页";
    } else {
      els.state.dataset.state = "elsewhere";
      els.state.textContent = "不在画布页";
      if (els.devicePage) els.devicePage.textContent = String(device.page);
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
    els.screenState.textContent = "正在取设备画面…";
    var response;
    try {
      response = await api("/api/device/screen.png?t=" + Date.now());
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.screenState.dataset.state = "offline";
      els.screenState.textContent = "读不到设备";
      await loadDevice({ soft: true });
      return;
    }
    if (!response.ok) {
      if (response.status === 409) {
        els.screenState.dataset.state = "elsewhere";
        els.screenState.textContent = "设备不在画布页，切到画布页再取";
      } else {
        els.screenState.dataset.state = "offline";
        els.screenState.textContent = "读不到设备";
      }
      await loadDevice({ soft: true });
      return;
    }
    var blob = await response.blob();
    if (screenUrl !== null) URL.revokeObjectURL(screenUrl);
    screenUrl = URL.createObjectURL(blob);
    // 每次覆盖 onload 就是解绑上一张，尺寸只跟当前这张图走。
    // Overwriting onload each time unbinds the last one, so the size follows only the current image.
    els.screenShot.onload = function () {
      // 画面载入后立即释放 blob URL，不在标签页里留到下次刷新。
      // Release the screen blob URL as soon as it loads instead of keeping it until the next refresh.
      if (screenUrl !== null) {
        URL.revokeObjectURL(screenUrl);
        screenUrl = null;
      }
      els.screenSize.textContent = els.screenShot.naturalWidth + " × " + els.screenShot.naturalHeight;
      applyViewScale();
    };
    els.screenShot.onerror = function () {
      // 取图失败也同样释放，避免漏掉 object URL。
      // Release on failure too so the object URL does not leak.
      if (screenUrl !== null) {
        URL.revokeObjectURL(screenUrl);
        screenUrl = null;
      }
    };
    els.screenShot.src = screenUrl;
    els.screenShot.hidden = false;
    els.screenOrientation.textContent = response.headers.get("x-device-orientation") || "—";
    els.screenState.dataset.state = "online";
    els.screenState.textContent = "已取到";
    await loadDevice({ soft: true });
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
          "已切到 " + (GEAR_LABELS[gear] || gear) + "，点「刷新屏幕」看结果";
      } else if (response.status === 409) {
        els.screenState.dataset.state = "elsewhere";
        els.screenState.textContent = "设备不在画布页";
      } else if (response.status === 400) {
        els.screenState.dataset.state = "offline";
        els.screenState.textContent = "档位不被接受";
      } else {
        els.screenState.dataset.state = "offline";
        els.screenState.textContent = "读不到设备";
      }
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.screenState.dataset.state = "offline";
      els.screenState.textContent = "读不到设备";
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
      // 内容源放在设备卡片里：时钟看板与照片是两种完全不同的画面，得一眼看出在推哪一个。
      // The content source sits in the device card: a clock board and a photo look nothing alike, so
      // which one is being pushed must read at a glance.
      els.source.textContent = push.source === "image" ? "照片" : "时钟看板";
    } catch (error) {
      if (error.message === "unauthorized") return;
      els.interval.textContent = "—";
      els.source.textContent = "—";
    }
  }

  // 内容源：读配置里的 push.source，把设备卡片里的内容源开关、设备卡那一行与提示语一次对齐；
  // 预览框朝向由图片实际宽高决定，这里不管。
  // 这里失败不吭声：401 已经由 api() 请过口令，403 也在那一层有统一去处。
  // The content source: read `push.source` and line up the content-source switch in the device
  // card, the device card's row and the note in one pass; the preview's orientation is left to the
  // image's real pixel size. A failure here stays quiet — api() has already asked for the password
  // on a 401, and a 403 lands in that same layer.
  async function loadSource() {
    try {
      var response = await api("/api/config");
      var raw = await response.json();
      var config = raw !== null && typeof raw === "object" ? raw : {};
      var push = config.push !== null && typeof config.push === "object" ? config.push : {};
      var source = push.source === "image" ? "image" : "clock";
      currentSource = source;
      els.sourceChips.forEach(function (chip) {
        chip.setAttribute("aria-pressed", chip.dataset.sourceChip === source ? "true" : "false");
      });
      // 提示只说「现在推的是哪个」：照片带文件名，否则是时钟看板带城市。
      // The note only says which source is live: a photo brings its file name, otherwise the clock
      // brings its city.
      if (source === "image") {
        els.sourceNote.textContent =
          typeof push.image === "string" && push.image !== "" ? "当前：照片 · " + push.image : "当前：照片";
      } else {
        var city = config.clock !== null && typeof config.clock === "object" ? config.clock.city : null;
        var name = city !== null && typeof city === "object" ? city.name : null;
        els.sourceNote.textContent =
          "当前：时钟看板 · " + (typeof name === "string" && name !== "" ? name : DEFAULT_CLOCK_CITY);
      }
      els.source.textContent = SOURCE_LABELS[source] ?? source;
    } catch (error) {
      return;
    }
  }
  // 切内容源并立即推送：先读盘上那份完整配置再只改 push.source 一格，其余字段原样带回去，
  // 配置写成功后紧接着推一拍；点当前激活的 chip 也照跑一次，等于重推当前源。
  // Switch the source and push at once: the whole config is read off the disk and only
  // `push.source` changes, so the other fields ride along untouched, then one push follows.
  // Clicking the active chip runs the same path, which re-pushes the current source.
  async function switchSource(next) {
    var source = next === "image" ? "image" : "clock";
    setResult("切换中…", "");
    try {
      var read = await api("/api/config");
      if (!read.ok) throw new Error("HTTP " + read.status);
      var config = await read.json();
      var push = Object.assign({}, config.push, { source: source });
      var response = await api("/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.assign({}, config, { push: push })),
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      var pushed = await api("/api/push", { method: "POST" });
      if (!pushed.ok) throw new Error("HTTP " + pushed.status);
      setResult("已切到 " + (source === "image" ? "照片轮播" : "时钟看板") + "并推送", "good");
      await loadSource();
      await loadPreview();
    } catch (error) {
      if (error.message === "unauthorized") setResult("需要口令", "warn");
      else setResult("切换失败: " + error.message, "bad");
    }
    await loadDevice({ soft: true });
  }
  // 预览框朝向按实际载入图片的宽高定：宽不小于高是横版，否则竖版。
  // The preview frame's orientation follows the loaded image's pixel size: landscape when width is
  // at least height, otherwise portrait.
  function syncPreviewOrientation() {
    var w = els.preview.naturalWidth;
    var h = els.preview.naturalHeight;
    if (!(w > 0 && h > 0)) return;
    els.preview.dataset.orientation = w >= h ? "landscape" : "portrait";
    applyViewScale();
  }
  // 容器内容区宽：clientWidth 减去左右 padding，非数按 0 算。
  // Content-box width: clientWidth minus left and right padding, non-numbers count as 0.
  function contentWidth(el) {
    if (!el) return 0;
    var style = getComputedStyle(el);
    var padLeft = parseFloat(style.paddingLeft);
    var padRight = parseFloat(style.paddingRight);
    var width = el.clientWidth;
    width -= isNaN(padLeft) ? 0 : padLeft;
    width -= isNaN(padRight) ? 0 : padRight;
    return width > 0 ? width : 0;
  }
  // 预览与设备屏幕共用一个显示大小：基线按各自内容区宽封顶，再乘滑块倍数，且不超过内容区宽。
  // The preview and the device screen share one display size: the baseline is capped by each
  // container's content width, multiplied by the slider, and clamped to it so it never overflows.
  function applyViewScale() {
    var previewContainer = contentWidth(els.preview.parentElement);
    if (previewContainer > 0) {
      var portrait = els.preview.dataset.orientation === "portrait";
      var previewBase = Math.min(previewContainer, portrait ? 420 : 760);
      var previewWidth = Math.min(Math.round(previewBase * previewScale), previewContainer);
      els.preview.style.width = previewWidth + "px";
      els.preview.style.maxWidth = "none";
      els.preview.style.height = "auto";
    }
    var screenContainer = contentWidth(els.screenShot.parentElement);
    if (screenContainer > 0 && !els.screenShot.hidden && els.screenShot.clientWidth > 0) {
      var screenBase = Math.min(screenContainer, 900);
      var screenWidth = Math.min(Math.round(screenBase * previewScale), screenContainer);
      els.screenShot.style.width = screenWidth + "px";
      els.screenShot.style.maxWidth = "none";
      els.screenShot.style.height = "auto";
    }
    els.previewScaleValue.textContent = Math.round(previewScale * 100) + "%";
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
    setResult("推送中…", "");
    try {
      var response = await api("/api/push", { method: "POST" });
      var outcome = await response.json();
      if (outcome && outcome.status === "pushed") {
        setResult(outcomeText(outcome), "good");
      } else if (outcome && outcome.status === "skipped") {
        setResult(outcomeText(outcome), "warn");
      } else {
        setResult(outcomeText(outcome), "bad");
      }
    } catch (error) {
      if (error.message === "unauthorized") {
        setResult("需要口令", "warn");
      } else {
        setResult("推送请求失败: " + error.message, "bad");
        els.state.dataset.state = "offline";
        els.state.textContent = "离线";
        if (els.devicePage) els.devicePage.textContent = "—";
      }
    } finally {
      els.push.disabled = false;
    }
    await loadDevice({ soft: true });
  }

  /* ---- 照片 / Photo ---- */

  // 照片的接口路径：id 按 URL 段编码，哈希文件名里不会有斜杠但别指望。
  // The photo's API path: the id is encoded as a URL segment; hashed names carry no slash but do not
  // rely on that.
  function photoImagePath(id) {
    return "/api/image/" + encodeURIComponent(id);
  }

  function revokeViewerUrl() {
    if (viewerUrl !== null) {
      URL.revokeObjectURL(viewerUrl);
      viewerUrl = null;
    }
  }

  function setUploadResult(text, tone) {
    els.photoUploadResult.textContent = text;
    if (tone) els.photoUploadResult.setAttribute("data-tone", tone);
    else els.photoUploadResult.removeAttribute("data-tone");
  }

  function setSettingsResult(text, tone) {
    els.photoSettingsResult.textContent = text;
    if (tone) els.photoSettingsResult.setAttribute("data-tone", tone);
    else els.photoSettingsResult.removeAttribute("data-tone");
  }

  // 缩略图：口令为空时直接给 <img src>；口令非空时 <img> 带不出 Basic，先 fetch 成 blob 再挂 object URL。
  // Thumbnail: with no password the <img> src is the URL string; with one an <img> cannot carry the
  // Basic header, so it is fetched into a blob and the object URL is attached instead.
  async function loadThumb(img, id) {
    var path = photoImagePath(id) + "/thumb";
    if (password === "") {
      img.src = path;
      return;
    }
    var generation = thumbGeneration;
    try {
      var response = await api(path);
      if (!response.ok) throw new Error("thumb " + response.status);
      var blob = await response.blob();
      var url = URL.createObjectURL(blob);
      if (generation !== thumbGeneration) {
        URL.revokeObjectURL(url);
        return;
      }
      img.src = url;
      // 缩略图 blob 挂上即释放，不等下次重画或离开页面。
      // Release the thumbnail blob as soon as it loads, not on the next repaint or page leave.
      img.onload = img.onerror = function () {
        URL.revokeObjectURL(url);
        img.onload = img.onerror = null;
      };
    } catch (error) {
      if (error.message === "unauthorized") return;
    }
  }

  // 全部照片：缩略图宫格；每格是一张图、时间与大小，点开进大图查看。
  // Every photo as a thumbnail tile: an image plus time and size, and a click opens the viewer.
  function renderImages(images) {
    thumbGeneration += 1;
    if (thumbObserver !== null) {
      thumbObserver.disconnect();
      thumbObserver = null;
    }
    els.photoList.textContent = "";
    if (images.length === 0) {
      els.photoList.appendChild(element("p", "photo-empty", "还没有照片"));
      return;
    }
    var pending = [];
    images.forEach(function (image) {
      var tile = element("button", "photo-tile");
      tile.type = "button";
      tile.dataset.id = image.id;
      var img = element("img", "photo-thumb");
      img.dataset.id = image.id;
      img.loading = "lazy";
      img.alt = "";
      tile.appendChild(img);
      tile.appendChild(
        element("span", "photo-meta", formatTime(image.modified) + " · " + formatKiB(image.bytes)),
      );
      tile.addEventListener("click", function () {
        openViewer(image);
      });
      els.photoList.appendChild(tile);
      pending.push({ img: img, id: image.id });
    });
    if (typeof IntersectionObserver !== "function") {
      pending.forEach(function (entry) {
        loadThumb(entry.img, entry.id);
      });
      return;
    }
    // 进入视口才拉缩略图，不再渲染列表时全量请求。
    // Fetch a thumbnail only once it enters the viewport, not for the whole list while rendering.
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        observer.unobserve(entry.target);
        loadThumb(entry.target, entry.target.dataset.id);
      });
    });
    thumbObserver = observer;
    pending.forEach(function (entry) {
      observer.observe(entry.img);
    });
  }

  async function loadImages() {
    try {
      var response = await api("/api/images");
      if (!response.ok) throw new Error("HTTP " + response.status);
      var payload = await response.json();
      renderImages(payload && Array.isArray(payload.images) ? payload.images : []);
    } catch (error) {
      if (error.message === "unauthorized") return;
      thumbGeneration += 1;
      if (thumbObserver !== null) {
        thumbObserver.disconnect();
        thumbObserver = null;
      }
      els.photoList.textContent = "";
      els.photoList.appendChild(element("p", "photo-empty", "读不到照片列表"));
    }
  }

  // 归一上传结果：多文件新版 `{results: [...]}`、单文件旧形状 `{id, bytes}`、失败 `{code, message}`。
  // Normalise upload results: the batch `{results: [...]}`, the single-file `{id, bytes}`, or an
  // error `{code, message}`.
  function normalizeUploadResults(response, payload) {
    if (payload !== null && typeof payload === "object" && Array.isArray(payload.results)) {
      return payload.results;
    }
    if (response.ok && payload !== null && typeof payload === "object" && typeof payload.id === "string") {
      return [{ ok: true, id: payload.id, bytes: payload.bytes }];
    }
    var message =
      payload !== null && typeof payload === "object" && typeof payload.message === "string"
        ? payload.message
        : "HTTP " + response.status;
    return [{ ok: false, status: response.status, message: message }];
  }

  // 批量上传：一次 POST 带多个 file 字段；失败原因用后端口径写进状态行，不弹窗、不猜。
  // Batch upload: one POST carrying several `file` parts; a failure is written into the status line
  // in the backend's own words — no dialog, no guessing.
  async function uploadFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (files.length === 0) return;
    if (files.length > 20) {
      setUploadResult("一次最多 20 张", "warn");
      return;
    }
    var body = new FormData();
    files.forEach(function (file) {
      body.append("file", file, file.name);
    });
    els.photoUpload.disabled = true;
    setUploadResult("上传中…", "");
    try {
      var response = await api("/api/image", { method: "POST", body: body });
      var payload = await readJson(response);
      var results = normalizeUploadResults(response, payload);
      var okCount = 0;
      var failCount = 0;
      var firstFailure = null;
      results.forEach(function (item) {
        if (item !== null && typeof item === "object" && item.ok === true) {
          okCount += 1;
          return;
        }
        failCount += 1;
        if (firstFailure !== null) return;
        if (item !== null && typeof item === "object") {
          if (typeof item.message === "string" && item.message !== "") firstFailure = item.message;
          else if (typeof item.code === "string" && item.code !== "") firstFailure = item.code;
          else firstFailure = "HTTP " + item.status;
        } else {
          firstFailure = String(item);
        }
      });
      if (failCount === 0) {
        setUploadResult("已上传 " + okCount + " 张", "good");
      } else {
        setUploadResult(
          "上传完成：成功 " + okCount + "，失败 " + failCount + "：" + firstFailure,
          okCount > 0 ? "warn" : "bad",
        );
      }
      if (okCount > 0) {
        els.photoFile.value = "";
        await loadImages();
        if (currentSource === "image") await loadPreview();
      }
    } catch (error) {
      if (error.message === "unauthorized") setUploadResult("需要口令", "warn");
      else setUploadResult("上传请求失败: " + error.message, "bad");
    } finally {
      els.photoUpload.disabled = !(els.photoFile.files && els.photoFile.files.length > 0);
    }
    await loadDevice({ soft: true });
  }

  function onPhotoFileChange() {
    var count = els.photoFile.files ? els.photoFile.files.length : 0;
    els.photoUpload.disabled = count === 0;
    if (count > 0) setUploadResult("已选 " + count + " 张", "");
    else setUploadResult("", "");
  }

  // 大图：口令为空直接 URL，口令非空 fetch 成 blob + object URL；换图或关闭前 revoke 旧的。
  // The view image: a plain URL without a password, a blob + object URL with one; the previous URL is
  // revoked before replacing or closing.
  async function loadViewerImage(id) {
    viewerGeneration += 1;
    var generation = viewerGeneration;
    revokeViewerUrl();
    var path = photoImagePath(id) + "/view";
    if (password === "") {
      els.photoViewImg.src = path;
      return;
    }
    try {
      var response = await api(path);
      if (!response.ok) throw new Error("view " + response.status);
      var blob = await response.blob();
      var url = URL.createObjectURL(blob);
      if (generation !== viewerGeneration) {
        URL.revokeObjectURL(url);
        return;
      }
      viewerUrl = url;
      els.photoViewImg.src = url;
    } catch (error) {
      if (error.message === "unauthorized") return;
    }
  }

  function openViewer(image) {
    viewerId = image.id;
    els.photoViewMeta.textContent =
      image.id + " · " + formatKiB(image.bytes) + " · " + formatTime(image.modified);
    els.photoViewer.hidden = false;
    loadViewerImage(image.id);
  }

  function closeViewer() {
    viewerId = null;
    viewerGeneration += 1;
    revokeViewerUrl();
    els.photoViewImg.removeAttribute("src");
    els.photoViewer.hidden = true;
  }

  // 立即显示照片：先读盘上那份完整配置，把 push 里 source 与 image 两格改成当前大图，
  // 写成功后紧接着推一拍；查看器保持打开，源与预览一起刷新。
  // Show the photo now: read the whole config off the disk, set the two cells `source` and `image`
  // in `push` to the photo open in the viewer, then push once after the write succeeds; the viewer
  // stays open and the source and preview are refreshed together.
  async function showViewedPhotoNow() {
    if (viewerId === null) return;
    els.photoViewSet.disabled = true;
    try {
      var read = await api("/api/config");
      if (!read.ok) throw new Error("HTTP " + read.status);
      var config = await read.json();
      var push = Object.assign({}, config.push, { source: "image", image: viewerId });
      var response = await api("/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.assign({}, config, { push: push })),
      });
      var payload = await readJson(response);
      if (!response.ok) {
        setResult("设置失败: " + failureText(payload, response), "bad");
        return;
      }
      var pushed = await api("/api/push", { method: "POST" });
      if (!pushed.ok) throw new Error("HTTP " + pushed.status);
      setResult("已显示照片并推送", "good");
      await loadSource();
      await loadPreview();
    } catch (error) {
      if (error.message === "unauthorized") setResult("需要口令", "warn");
      else setResult("设置请求失败: " + error.message, "bad");
    } finally {
      els.photoViewSet.disabled = false;
    }
  }

  // 删除当前大图：确认后 DELETE；后端会把当前源换到最新剩余，所以源与预览一起刷新。
  // Delete the viewed photo: a DELETE after confirmation; the backend moves the source to the newest
  // remaining one, so the source and the preview are refreshed together.
  async function deleteViewedPhoto() {
    if (viewerId === null) return;
    if (!window.confirm("删除这张照片？")) return;
    els.photoViewDelete.disabled = true;
    try {
      var response = await api(photoImagePath(viewerId), { method: "DELETE" });
      var payload = await readJson(response);
      if (!response.ok) {
        setResult("删除失败: " + failureText(payload, response), "bad");
        return;
      }
      setResult("已删除", "good");
      closeViewer();
      await loadImages();
      await loadSource();
      await loadPreview();
    } catch (error) {
      if (error.message === "unauthorized") setResult("需要口令", "warn");
      else setResult("删除请求失败: " + error.message, "bad");
    } finally {
      els.photoViewDelete.disabled = false;
    }
    await loadDevice({ soft: true });
  }

  function removeDynamicSecondsOptions() {
    var options = Array.prototype.slice.call(els.photoSlideshowSeconds.options);
    options.forEach(function (option) {
      if (option.dataset && option.dataset.dynamic !== undefined) option.remove();
    });
  }

  // 配置里的间隔不在固定选项里时补一个「N 秒」，否则下拉会显示不出来。
  // When the configured cadence is not among the fixed options, add an `N 秒` option so the select
  // can show it.
  function ensureSecondsOption(seconds) {
    var value = String(seconds);
    var options = Array.prototype.slice.call(els.photoSlideshowSeconds.options);
    for (var index = 0; index < options.length; index += 1) {
      if (options[index].value === value) return value;
    }
    var option = document.createElement("option");
    option.value = value;
    option.textContent = seconds + " 秒";
    option.dataset.dynamic = "";
    els.photoSlideshowSeconds.appendChild(option);
    return value;
  }

  async function loadPhotoSettings() {
    try {
      var response = await api("/api/config");
      var config = await response.json();
      var push = config !== null && typeof config === "object" && config.push ? config.push : {};
      els.photoOrder.value = push.order === "shuffle" ? "shuffle" : "sequential";
      var seconds = typeof push.slideshowSeconds === "number" ? push.slideshowSeconds : 300;
      removeDynamicSecondsOptions();
      els.photoSlideshowSeconds.value = ensureSecondsOption(seconds);
      // 照片适配：只认 contain，其余（缺省、未知值）归 cover。
      // Photo fit: only contain counts; anything else (missing or unknown) maps to cover.
      els.photoFit.value = push.photoFit === "contain" ? "contain" : "cover";
      els.photoRotatePortrait.value = push.rotatePortrait === true ? "on" : "off";
    } catch (error) {
      if (error.message === "unauthorized") return;
    }
  }

  async function savePhotoSettings() {
    els.photoSettingsSave.disabled = true;
    setSettingsResult("保存中…", "");
    try {
      var read = await api("/api/config");
      if (!read.ok) throw new Error("HTTP " + read.status);
      var config = await read.json();
      var push = Object.assign({}, config.push, {
        order: els.photoOrder.value,
        slideshowSeconds: Number(els.photoSlideshowSeconds.value),
        photoFit: els.photoFit.value === "contain" ? "contain" : "cover",
        rotatePortrait: els.photoRotatePortrait.value === "on",
      });
      var response = await api("/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.assign({}, config, { push: push })),
      });
      var payload = await readJson(response);
      if (!response.ok) {
        setSettingsResult("保存失败: " + failureText(payload, response), "bad");
        return;
      }
      setSettingsResult("设置已保存", "good");
      await loadPreview();
    } catch (error) {
      if (error.message === "unauthorized") setSettingsResult("需要口令", "warn");
      else setSettingsResult("保存请求失败: " + error.message, "bad");
    } finally {
      els.photoSettingsSave.disabled = false;
    }
    await loadDevice({ soft: true });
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
    if (device === null || typeof device !== "object") return "读不到设备";
    if (device.ok === true) {
      if (typeof device.freeBytes !== "number" || !isFinite(device.freeBytes)) return "设备就绪";
      var free = Math.max(0, Math.round(device.freeBytes / 1024));
      return "设备就绪，" + free + " KB 可用";
    }
    if (device.reason === "not_transfer") return "设备不在传书页，切到传书页后再同步";
    if (device.reason === "unreachable") return "读不到设备，是否同一网络？";
    return "设备暂时不可用：" + String(device.reason);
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
    same: ["设备已有", "online"],
    size: ["大小不同", "elsewhere"],
    only: ["只在服务器", "elsewhere"],
    unknown: ["设备状态未知", "offline"],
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
      els.bookList.appendChild(element("p", "photo-empty", "服务器上还没有书"));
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
      els.booksDevice.textContent = "读不到书库";
      els.bookList.textContent = "";
      els.bookList.appendChild(element("p", "photo-empty", "读不到书库列表"));
    }
  }

  // 上传：成功后刷新列表并报一本的名字与大小；失败原因直接用后端口径。
  // Upload: a success refreshes the list and reports the one book's name and size; a failure is
  // written in the backend's own words.
  async function uploadBook() {
    var file = els.bookFile.files && els.bookFile.files[0];
    if (!file) {
      setBooksResult("先选一本书", "warn");
      return;
    }
    els.bookUpload.disabled = true;
    setBooksResult("上传中…", "");
    try {
      var body = new FormData();
      body.append("file", file, file.name);
      var response = await api("/api/book", { method: "POST", body: body });
      var payload = await readJson(response);
      if (!response.ok) {
        setBooksResult("上传失败: " + failureText(payload, response), "bad");
        return;
      }
      setBooksResult("已上传 " + payload.name + " " + formatKiB(payload.bytes), "good");
      els.bookFile.value = "";
      await loadBooks();
    } catch (error) {
      if (error.message === "unauthorized") setBooksResult("需要口令", "warn");
      else setBooksResult("上传请求失败: " + error.message, "bad");
    } finally {
      els.bookUpload.disabled = false;
    }
  }

  // 同步：设备不在传书页时把后端那句 `hint` 原样贴在提示行，推了哪几本、还剩几本都在同一行说完。
  // Sync: when the device is elsewhere the backend's own `hint` goes into the status line, and what
  // was pushed and what is left are said in that same line.
  async function syncBooks() {
    els.bookSync.disabled = true;
    setBooksResult("同步中…", "");
    try {
      var response = await api("/api/books/sync", { method: "POST" });
      var payload = await readJson(response);
      if (!response.ok) {
        setBooksResult("同步失败: " + failureText(payload, response), "bad");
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
          ? "设备上已经是最新的"
          : "已推送 " + pushed.length + " 本: " + pushed.join("、");
      if (typeof payload.remaining === "number" && payload.remaining > 0) {
        text += "；还有 " + payload.remaining + " 本留给下一次";
      }
      if (failed.length > 0) {
        text +=
          "；失败 " +
          failed.length +
          " 本: " +
          failed
            .map(function (row) {
              return row !== null && typeof row === "object" ? row.name + "（" + row.reason + "）" : String(row);
            })
            .join("、");
      }
      setBooksResult(text, failed.length > 0 ? "bad" : "good");
      await loadBooks();
    } catch (error) {
      if (error.message === "unauthorized") setBooksResult("需要口令", "warn");
      else setBooksResult("同步请求失败: " + error.message, "bad");
    } finally {
      els.bookSync.disabled = false;
    }
  }

  /* ---- 共享小工具 / Shared helpers ---- */

  // 建一个带类名与文本的节点，照片列表与书库列表共用。
  // Builds a node with a class and text, shared by the photo and book lists.
  function element(tag, className, content) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }

  /* ---- 状态刷新 / Status refresh ---- */

  // 页面回到前台就补取一次设备状态；藏起来时什么都不做，手机上不后台空转。
  // Coming back to the foreground takes one device-state sample; going hidden does nothing, so a
  // phone does not keep waking up in the background.
  function onVisibilityChange() {
    if (!document.hidden) loadDevice({ soft: true });
  }

  function refreshAll() {
    loadDevice();
    loadInterval();
    loadSource();
    loadPreview();
    loadImages();
    loadPhotoSettings();
    loadBooks();
  }

  /* ---- 顶部三栏 / The three top sections ---- */

  var PANES = ["photo", "books", "device"];
  var DEFAULT_PANE = "device";

  // 地址栏 # 里的栏名，认不出就回设备：刷新后与分享出去的链接都停在同一栏。
  // The section name in the URL hash, falling back to the device section: a reload or a shared link
  // lands on the same section.
  function paneFromHash() {
    var name = location.hash.replace(/^#/, "");
    return PANES.indexOf(name) >= 0 ? name : DEFAULT_PANE;
  }

  // 只切显示与选中态，不动数据；切到设备栏时补取一次设备状态。
  // Only visibility and the selected state change here, never the data; switching to the device
  // section takes one device-state refresh.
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
    if (name === "device") loadDevice({ soft: true });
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
    els.devicePage = document.getElementById("device-page");
    els.hint = document.getElementById("device-hint");
    els.power = document.getElementById("device-power");
    els.frames = document.getElementById("device-frames");
    els.lastPush = document.getElementById("last-push");
    els.preview = document.getElementById("preview");
    els.previewNote = document.getElementById("preview-note");
    els.previewScaleRange = document.getElementById("preview-scale-range");
    els.previewScaleValue = document.getElementById("preview-scale-value");
    els.push = document.getElementById("push");
    els.refresh = document.getElementById("refresh");
    els.result = document.getElementById("result");
    els.interval = document.getElementById("interval");
    els.source = document.getElementById("push-source");
    els.sourceNote = document.getElementById("source-note");
    els.sourceChips = Array.prototype.slice.call(document.querySelectorAll("[data-source-chip]"));
    els.photoFile = document.getElementById("photo-file");
    els.photoDrop = document.getElementById("photo-drop");
    els.photoUpload = document.getElementById("photo-upload");
    els.photoUploadResult = document.getElementById("photo-upload-result");
    els.photoSlideshow = document.getElementById("photo-slideshow");
    els.photoOrder = document.getElementById("photo-order");
    els.photoSlideshowSeconds = document.getElementById("photo-slideshow-seconds");
    els.photoFit = document.getElementById("photo-fit");
    els.photoRotatePortrait = document.getElementById("photo-rotate-portrait");
    els.photoSettingsSave = document.getElementById("photo-settings-save");
    els.photoSettingsResult = document.getElementById("photo-settings-result");
    els.photoList = document.getElementById("photo-list");
    els.photoViewer = document.getElementById("photo-viewer");
    els.photoViewImg = document.getElementById("photo-view-img");
    els.photoViewMeta = document.getElementById("photo-view-meta");
    els.photoViewSet = document.getElementById("photo-view-set");
    els.photoViewDelete = document.getElementById("photo-view-delete");
    els.photoViewClose = document.getElementById("photo-view-close");
    els.booksDevice = document.getElementById("books-device");
    els.bookFile = document.getElementById("book-file");
    els.bookUpload = document.getElementById("book-upload");
    els.bookSync = document.getElementById("book-sync");
    els.bookList = document.getElementById("book-list");
    els.booksResult = document.getElementById("books-result");
    els.auth = document.getElementById("auth");
    els.authForm = document.getElementById("auth-form");
    els.password = document.getElementById("password");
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
    els.sourceChips.forEach(function (chip) {
      chip.addEventListener("click", function () {
        switchSource(chip.dataset.sourceChip);
      });
    });
    els.refresh.addEventListener("click", loadPreview);
    els.screenRefresh.addEventListener("click", loadDeviceScreen);
    els.previewScaleRange.addEventListener("input", function () {
      previewScale = Number(els.previewScaleRange.value) / 100;
      applyViewScale();
    });
    window.addEventListener("resize", applyViewScale);
    els.gearButtons.forEach(function (button) {
      button.addEventListener("click", function () {
        setGear(button.dataset.gear);
      });
    });
    els.photoFile.addEventListener("change", onPhotoFileChange);
    els.photoUpload.addEventListener("click", function () {
      uploadFiles(els.photoFile.files);
    });
    ["dragover", "dragenter"].forEach(function (type) {
      els.photoDrop.addEventListener(type, function (event) {
        event.preventDefault();
        els.photoDrop.classList.add("drag");
      });
    });
    els.photoDrop.addEventListener("dragleave", function (event) {
      event.preventDefault();
      els.photoDrop.classList.remove("drag");
    });
    els.photoDrop.addEventListener("drop", function (event) {
      event.preventDefault();
      els.photoDrop.classList.remove("drag");
      if (event.dataTransfer && event.dataTransfer.files) uploadFiles(event.dataTransfer.files);
    });
    els.photoSlideshow.addEventListener("submit", function (event) {
      event.preventDefault();
      savePhotoSettings();
    });
    els.photoViewSet.addEventListener("click", showViewedPhotoNow);
    els.photoViewDelete.addEventListener("click", deleteViewedPhoto);
    els.photoViewClose.addEventListener("click", closeViewer);
    els.bookUpload.addEventListener("click", uploadBook);
    els.bookSync.addEventListener("click", syncBooks);
    // 图片取不到（401 之外的原因：路由缺失、渲染 500）也要说出来，不让空格子沉默。
    // A preview that fails for any reason other than 401 (route missing, render 500) is reported
    // rather than left as a silent empty box.
    els.preview.addEventListener("error", function () {
      els.previewNote.hidden = false;
    });
    // 图片载入后按真实宽高定朝向，不靠内容源推断。
    // Once the image loads, set the orientation from its real pixel size instead of the source.
    els.preview.addEventListener("load", syncPreviewOrientation);
    // 预览 blob 载入后立即释放 object URL，不留在标签页里。
    // Release the preview blob's object URL as soon as it loads instead of keeping it in the tab.
    els.preview.addEventListener("load", function () {
      if (previewUrl !== null) {
        URL.revokeObjectURL(previewUrl);
        previewUrl = null;
      }
    });
    // 大图 blob 载入后立即释放 object URL；关闭或换图前的释放保留。
    // Release the view blob's object URL as soon as it loads; the release before closing or
    // replacing stays.
    els.photoViewImg.addEventListener("load", revokeViewerUrl);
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

    document.addEventListener("visibilitychange", onVisibilityChange);
    // 页面离开时放掉照片的 object URL，不在标签页里留到下次刷新。
    // Release the photos' object URLs when the page goes away instead of keeping them until a reload.
    window.addEventListener("pagehide", function () {
      revokeViewerUrl();
    });

    applyViewScale();
    refreshAll();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
