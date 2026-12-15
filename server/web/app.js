/*
 * 中文：网页壳的脚本，原生 JS、无构建。只做六件事：读设备状态、拉服务端预览图、手动推一拍、
 * 上传照片并把它设为定时内容、管书库（上传 / 列表 / 同步到设备传书页）、
 * 只读显示定时间隔与内容源。不再有看板编辑器。
 * 所有请求都走相对路径的 /api；口令存在本标签页的 sessionStorage 里，只以 Basic 头带出，
 * 关掉即失效，不进 URL、不写持久存储。
 *
 * English: The page shell's script: plain JS, no build step. It does six things only — read the
 * device state, fetch the server-rendered preview, push once by hand, upload a photo and make it
 * the timer's source, keep the book library (upload, list, sync to the device's Transfer page),
 * and show the cadence and the content source read-only. There is no dashboard editor any more.
 * Every request goes to a relative /api path;
 * the password lives in this tab's sessionStorage and leaves only as a Basic header — gone when the
 * tab closes, never in a URL, never in a persistent store.
 */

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
  var SOURCE_LABELS = { clock: "时钟看板", image: "照片" };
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
      els.state.textContent = "离线";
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
      els.state.textContent = "离线";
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
      els.state.textContent = "在线（画布页）";
    } else {
      els.state.dataset.state = "elsewhere";
      els.state.textContent = "不在画布页，当前 " + device.page;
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
    els.screenState.textContent = "已取到";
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
      var source = push.source === "image" ? "image" : "clock";
      els.sourceButtons.forEach(function (button) {
        button.setAttribute("aria-pressed", button.dataset.source === source ? "true" : "false");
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
      // 预览框按当前源的朝向取比例：竖版 684:1216，横版 1216:684。
      // The preview frame takes the ratio of the current source: portrait 684:1216, landscape 1216:684.
      els.preview.dataset.orientation = source === "image" ? "portrait" : "landscape";
      els.source.textContent = SOURCE_LABELS[source] ?? source;
    } catch (error) {
      return;
    }
  }
  // 切内容源：先读盘上那份完整配置再只改 push.source 一格，其余字段原样带回去。
  // Switch the source: the whole config is read off the disk and only `push.source` changes, so
  // the other fields ride along untouched.
  async function setSource(next) {
    setResult("切换中…", "");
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
      if (error.message === "unauthorized") setResult("需要口令", "warn");
      else setResult("切换失败: " + error.message, "bad");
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
    setResult("推送中…", "");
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
      if (error.message === "unauthorized") setResult("需要口令", "warn");
      else setResult("推送请求失败: " + error.message, "bad");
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
    els.photoSelected.textContent = id === null ? "" : "选中: " + id;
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
      els.photoList.appendChild(element("p", "photo-empty", "还没有照片"));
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
        setResult("已选中 " + image.id, "");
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
      els.photoList.appendChild(element("p", "photo-empty", "读不到照片列表"));
    }
  }

  // 上传：失败原因直接用后端口径写进状态行，不弹窗、不猜。
  // Upload: a failure is written into the status line in the backend's own words — no dialog, no
  // guessing.
  async function uploadPhoto() {
    var file = els.photoFile.files && els.photoFile.files[0];
    if (!file) {
      setResult("先选一张照片", "warn");
      return;
    }
    els.photoUpload.disabled = true;
    setResult("上传中…", "");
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
        setResult("上传失败: " + reason, "bad");
        return;
      }
      setSelectedImage(payload.id);
      setResult("已上传，" + Math.max(1, Math.round(payload.bytes / 1024)) + " KB", "good");
      els.photoFile.value = "";
      await loadImages();
      await loadPreview();
    } catch (error) {
      if (error.message === "unauthorized") setResult("需要口令", "warn");
      else setResult("上传请求失败: " + error.message, "bad");
    } finally {
      els.photoUpload.disabled = false;
    }
  }

  // 设为定时内容：先读盘上那份完整配置再只改 push 里两格，其余字段原样带回去。
  // Use for the timer: the whole config is read off the disk and only two cells of `push` change, so
  // the other fields ride along untouched.
  async function usePhotoForTimer() {
    if (selectedImage === null) {
      setResult("先选一张照片", "warn");
      return;
    }
    els.photoSet.disabled = true;
    setResult("设置中…", "");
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
        setResult("设置失败: " + reason, "bad");
        return;
      }
      setResult("已设为定时内容", "good");
      await loadInterval();
      await loadPreview();
    } catch (error) {
      if (error.message === "unauthorized") setResult("需要口令", "warn");
      else setResult("设置请求失败: " + error.message, "bad");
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
  }

  /* ---- 顶部四栏 / The four top sections ---- */

  var PANES = ["clock", "photo", "books", "device"];
  var DEFAULT_PANE = "clock";

  // 地址栏 # 里的栏名，认不出就回时钟：刷新后与分享出去的链接都停在同一栏。
  // The section name in the URL hash, falling back to the clock: a reload or a shared link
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

    document.addEventListener("visibilitychange", onVisibilityChange);

    refreshAll();
    startPolling();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
