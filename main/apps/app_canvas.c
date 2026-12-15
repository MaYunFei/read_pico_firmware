/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：无线屏幕页。一个入口同时承载画布与听书：进页按已保存凭据接入 WiFi，
 * 没有凭据时回退设备热点；HTTP 同时接收图片帧与听书章节，收到图片自动切到
 * 画布/看板模式，收到并排好版的章节自动切到听书全屏沉浸模式。画布侧解码、
 * 抖动、写 framebuffer 并整屏 GC16，多页组缓存在 PSRAM 并支持本地翻页；听书
 * 侧整句反白、自动翻页、点句回跳、浮层工具条与调字号/倍速。离页先停服务再释放
 * 画布与正文内存。页内可扫描选网、输入密码并保存。画布页还能直收字体：
 * 字体落盘后清一次解析标记，设备端时钟在当分钟内换上新字形。
 *
 * English: Wireless screen page. One entry carries both canvas and listen: it joins
 * the saved WiFi, or falls back to the device hotspot when unprovisioned. HTTP takes
 * image frames and listen chapters at the same time; an image switches to canvas /
 * board mode, a laid-out chapter switches to the full-height listen mode. The canvas
 * side decodes, dithers, writes the framebuffer and presents with a full GC16, keeps
 * multi-page sets in PSRAM and pages locally; the listen side reverses the current
 * sentence, follows playback, seeks on tap and offers an overlay toolbar with font
 * size and rate. Exit stops the service before freeing canvas and text memory. The page scans,
 * enters a password and saves it in place. The canvas page also takes fonts directly: a font
 * landing on the card clears one resolve flag, and the device clock switches glyphs within
 * the same minute.
 *
 * 冻结：解码只发生在 HTTP 任务；render 只搬运已完成的帧，不再解码。
 * 冻结：无线屏幕是唯一可横屏的页；朝向只在 page 自己绘制与推屏期间生效，
 * 离开 render/回调就回到竖屏，菜单、锁屏、其他页永远按竖屏绘制。
 * Frozen: Decoding happens only in the HTTP task; render only copies a finished frame.
 * Frozen: The wireless screen is the only page that may go landscape; the orientation is
 * live only while this page paints and presents, so menus, the lock face and other pages
 * always draw in portrait.
 */

#include "app.h"

#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "book_layout.h"
#include "canvas_convert.h"
#include "canvas_decode.h"
#include "canvas_persist.h"
#include "charge_policy.h"
#include "clock_board_layout.h"
#include "clock_board_render.h"
#include "display.h"
#include "e0470_epaper_waveform.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "read_pico_canvas.h"
#include "read_pico_clock.h"
#include "read_pico_init.h"
#include "read_pico_listen.h"
#include "read_pico_net.h"
#include "read_pico_pmu.h"
#include "settings.h"
#include "ttf_font.h"
#include "ui_gesture.h"
#include "ui_kit.h"
#include "ui_menu.h"

static const char* TAG = "canvas_page";
static const char* TAG_LISTEN = "listen_page";

#define CANVAS_POLL_MS 1000
// 充电态只给 /state 用，5 秒一次 8 字节免帧读即可。
// The charge state only feeds /state; one 8-byte frame-free read every 5 s is enough.
#define CANVAS_POWER_POLL_MS 5000
// 未拿到地址时缩短状态轮询，让“已连接”和 IP 更快上屏。
// Poll status faster until an address arrives so "connected" and the IP reach the screen sooner.
#define CANVAS_CONNECT_POLL_MS 250
// 自动重连间隔 / Auto-retry interval.
#define CANVAS_NET_RETRY_MS 60000
#define NETWORK_ROWS 6
#define NETWORK_ROWS_LAND 4
#define PASSWORD_MAX 64
#define KEY_COUNT 40

#define LISTEN_PX_MIN 36
#define LISTEN_PX_MAX 72
#define LISTEN_LINE_MIN 120
#define LISTEN_LINE_MAX 220
#define LISTEN_LINE_DEFAULT 150
#define LISTEN_STATUS_H 52
#define LISTEN_POLL_MS 1000
#define LISTEN_TIMEOUT_MS 15000
#define PSRAM_CAPS (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)

// 跟读布局从顶边 24 起步，让正文占满标题与底栏之间的整块高度。
// 横版的菜单把手在右上角（竖版把手矩形的物理对应位置），正文改从它下面起步。
// The reading layout starts 24px from the top so the text fills the whole band between title and bar.
// The landscape menu handle sits in the top-right corner (the physical image of the portrait
// handle rect), so landscape reading text starts below it.
#define LISTEN_READING_TOP 24
#define LISTEN_READING_TOP_LAND 132
// 浮层工具条：2×3 按钮网格（横版转成 3×2），面板顶到状态栏上方。
// Overlay toolbar: a 2x3 button grid (3x2 in landscape); the panel ends just above the status bar.
#define LISTEN_TOOL_COLS 2
#define LISTEN_TOOL_ROWS 3
// 面板顶部三条提示文字占的高度：分隔线留白 + 3 行小字。
// Head height of the panel: rule spacing plus three small-text lines.
#define LISTEN_TOOL_HEAD_H 112

typedef enum { CANVAS_STATUS, CANVAS_NETWORKS, CANVAS_PASSWORD } canvas_view_t;
typedef enum { SCREEN_MODE_CANVAS, SCREEN_MODE_LISTEN } screen_mode_t;

// 一条已复制到页面的章节；text 由 book_layout 借用，释放前必须先清布局。
// A chapter copied into the page; book_layout borrows text, so clear the layout before freeing.
typedef struct {
    char* text;
    size_t text_len;
    uint32_t* starts;
    size_t count;
    unsigned seq;
    unsigned index;
    unsigned total;
    char id[LISTEN_MAX_CHAPTER_ID + 1];
    char title[LISTEN_MAX_TITLE + 1];
    char book_title[LISTEN_MAX_BOOK_TITLE + 1];
} listen_chapter_t;

/* ---- 页面状态 / Page state ---- */

static screen_mode_t s_screen = SCREEN_MODE_CANVAS;
// 图片在 HTTP 任务里到达；由主循环下一轮切回画布，避免在 HTTP 任务里碰显示。
// An image lands in the HTTP task; the next tick switches back to canvas so display work stays out of HTTP.
static volatile bool s_image_pending;
// 时钟快照已到达，等主循环本轮重画整板。/ A clock snapshot arrived; the main loop repaints the whole board this tick.
static volatile bool s_clock_payload_pending;
// 当前显示的是设备自绘时钟板。/ The screen currently shows the device-drawn clock board.
static bool s_board_active;
// 设备自绘时钟板当前日期序号，-1 表示未设。/ Current day index of the device-drawn clock board, -1 when unset.
static int s_board_day = -1;

/* ---- 画布状态 / Canvas state ---- */

static uint8_t* s_pages[READ_PICO_CANVAS_MAX_PAGES]; // 每页物理 4bpp 帧 / One physical 4bpp frame per page
static uint8_t* s_scratch; // 竖版 4bpp 量化结果 / Portrait 4bpp quantized output
static size_t s_frame_bytes;
static SemaphoreHandle_t s_frame_lock;
static volatile unsigned s_frame_seq;
static unsigned s_seen_seq;
static volatile int64_t s_last_ms;
static volatile unsigned s_page_count = 1;
static volatile unsigned s_current_page;
// 多页组自动翻页间隔秒；0 为不自动翻页。/ Auto-paging interval seconds for a multi-page set; 0 for none.
static unsigned s_slideshow_s;
// 自动翻页计时起点；0 表示下一轮重新计时。/ Auto-paging start stamp; 0 means the next tick restarts it.
static int64_t s_slideshow_last_ms;
static bool s_show_status = true;
static bool s_configured;
static bool s_service_started;
static bool s_boot_restore_done;
// 分区里是否有可恢复的保存帧，决定状态页是否显示「显示上次图片」。
// Whether the partition holds a restorable frame, deciding if the status view offers "show last image".
static bool s_has_saved_frame;
static read_pico_net_mode_t s_mode = READ_PICO_NET_MODE_STA;
static esp_err_t s_start_error;
static read_pico_canvas_status_t s_status;
// 画布页拿到的 framebuffer 指针，供 GET /screen 读；进页第一次 render 时记下。
// The framebuffer the page was handed, read by GET /screen; recorded on the first render.
static uint8_t* s_screen_fb;
static int64_t s_poll_ms;
// 上次自动重连时刻；0 表示未计时。/ Stamp of the last auto retry; 0 means not timing.
static int64_t s_retry_ms;
// 充电态的独立低频轮询时刻，与状态轮询分开。
// Own low-rate poll stamp for the charge state, kept apart from the status poll.
static int64_t s_power_poll_ms;
// 上一次整屏推送的时刻；插电限频只认它。
// Stamp of the last whole-page present; the mains rate limit keys off it.
static int64_t s_last_present_ms;
// 最近一次因插电被推迟的帧号，只为让 hold 日志每帧一条而不是每 tick 一条。
// Sequence of the frame last deferred on mains, so the hold log is one line per frame, not per tick.
static unsigned s_held_seq;
// 省电档：主循环侧最后一次输入、HTTP 任务侧最后一次请求（秒），以及当前是否在省电档。
// 秒值必须是 32 位：HTTP 任务与主循环并发，64 位写会撕裂。
// Power save: the last loop-side input, the last request in seconds from the HTTP task, and whether
// the max-modem gear is on. The seconds are 32-bit because the HTTP task and the loop race, and a
// 64-bit store would tear.
static int64_t s_last_activity_ms;
static volatile uint32_t s_http_activity_s;
static bool s_eco_on;

// 睡眠页设定的省电阈值；关档（APP_ECO_OFF）返回 0，调用方据此永不降档。
// The power-save threshold from the sleep page; the off gear (APP_ECO_OFF) returns 0 and never drops.
static int64_t eco_threshold_ms(void) {
    switch (app_settings_eco()) {
        case APP_ECO_3MIN: return 3 * 60 * 1000;
        case APP_ECO_10MIN: return 10 * 60 * 1000;
        case APP_ECO_30MIN: return 30 * 60 * 1000;
        default: return 0; // APP_ECO_OFF
    }
}

/* ---- 设备端时钟 / Device-side clock ---- */

// 定稿节奏：每 30 分钟与跳天各做一次页模式定稿，其余分钟只走 DU。
// Settle rhythm: one page-mode settle every 30 minutes and at midnight; other minutes are DU.
#define CLOCK_SETTLE_MINUTES 30
// PMU RTC 存 UTC，屏幕按装置所在地（东八区）显示。
// The PMU RTC stores UTC; the screen shows the device's own zone, UTC+8.
#define CLOCK_TZ_OFFSET_SECONDS 28800
// 与客户端时间相差超过它才写 RTC；每分钟一写没有意义。
// Only write the RTC when the client's time is off by more than this; a per-minute write is noise.
#define CLOCK_SYNC_TOLERANCE_SEC 5
// 预览（Skia）按 700 渲染的时钟比设备 stb 700 更粗，设备用 800 贴近预览，仍在可变字体 wght 轴内。
// Skia at wght 700 renders a heavier clock than stb at 700; the device uses 800 to match, still within the variable wght axis.
#define CLOCK_TEXT_WEIGHT 800
// 日期行的灰度：服务器用 shade(0.38)，换算到 4bpp 是 6（0 黑 / 15 白）。
// The date row's grey: the server paints shade(0.38), which is 6 in 4bpp (0 black, 15 white).
#define CLOCK_DATE_SHADE 6

// 一帧带下来的时钟几何：矩形与字号都由配套端给出，这里不推导。
// The clock geometry a frame brings down: the rectangle and sizes all come from the companion.
typedef struct {
    bool present;
    EpdRect rect;
    int time_px;
    int date_px;
    int date_gap;
    uint32_t utc;
    char font[READ_PICO_CANVAS_FONT_MAX];
} clock_geometry_t;

// HTTP 任务只拷几何；走时基准与绘制留在主循环。
// The HTTP task only copies the geometry; the time base and painting stay in the main loop.
static clock_geometry_t s_clock_rx;
static volatile bool s_clock_adopt;

static struct {
    bool ready;      // 已经有基准 / a base is in place
    bool present;    // 当前帧带了时钟头 / the current frame carried the header
    bool synced;     // RTC 已对时 / the RTC reports a synced time
    bool pending;    // 有待推的矩形 / a rectangle is waiting to be pushed
    bool settle;     // 本次矩形推送要定稿 / this rectangle push settles
    EpdRect rect;
    int time_px;
    int date_px;
    int date_gap;
    uint32_t utc;
    uint32_t base_unix;
    int64_t base_ms;
    int last_minute;
    int last_day;
    char font[READ_PICO_CANVAS_FONT_MAX];
    // 实际用于画时钟的字体名与「是否命中请求」：/state 报这两个值，发送端据此发现缺失。
    // The font actually painting the clock and whether the request was met: /state reports both
    // so the sender can catch a missing font.
    char font_used[TTF_FONT_NAME_MAX];
    bool font_ok;
    // HTTP 任务写入字体后会清掉它，让主循环重新扫卡；跨任务读写，故意是 volatile。
    // The HTTP task clears it after a font write so the main loop rescans the card; it is
    // written across tasks, hence volatile.
    volatile bool font_resolved;
    char previous_font[TTF_FONT_PATH_MAX];
    bool font_swapped;
} s_clock;

// 时钟快照回调：HTTP 任务内只置标志，不绘制、不睡眠。
// Clock snapshot callback: in the HTTP task set the flag only; no drawing or sleeping.
static void clock_payload_updated(void* ctx) {
    (void)ctx;
    s_clock_payload_pending = true;
}

/* ---- 配网状态 / Provisioning state ---- */
static canvas_view_t s_view = CANVAS_STATUS;
static read_pico_net_network_t s_networks[READ_PICO_NET_SCAN_MAX], s_selected;
static size_t s_network_count, s_network_page;
static bool s_scan_pending, s_password_visible;
static char s_saved_ssid[33], s_password[PASSWORD_MAX + 1], s_message[96];
static int s_keyboard_mode;

/* ---- 听书状态 / Listen state ---- */

static listen_chapter_t s_chapter;
static listen_chapter_t s_pending;
static bool s_pending_ready;
static SemaphoreHandle_t s_listen_lock;

static bool s_listen_started;
static esp_err_t s_listen_error;
static read_pico_listen_status_t s_listen_status;
static int s_listen_px;
static int s_listen_line_spacing = LISTEN_LINE_DEFAULT;
// 播放倍速按百分之一寄存，档位与配套端一致。/ Playback rate in hundredths, matching the companion levels.
static uint16_t s_listen_rate_x100 = LISTEN_RATE_X100_DEFAULT;
static const uint16_t kListenRates[] = {75, 100, 125, 150, 175, 200};
static uint32_t s_seen_layout_seq;
static size_t s_listen_page;
static size_t s_sentence;
static bool s_playing;
static bool s_follow;
static bool s_text_ready;
static bool s_connected;
static bool s_timeout;
static bool s_layout_failed;
static bool s_toolbar;
static volatile unsigned s_listen_page_cache;
static volatile unsigned s_listen_pages_cache = 1;
static char s_font_path[192];
static EpdRect s_listen_area;
static int64_t s_listen_poll_ms;

static void render(app_ctx_t* ctx, uint8_t* fb);
static void update_layout_state(unsigned* page_index, unsigned* page_count, void* ctx);
static void copy_str(char* dst, size_t cap, const char* src);
static app_redraw_t cycle_orientation(app_ctx_t* ctx);
// 设备端时钟的入口；实现在绘制段之前，主循环与推屏都用这几个。
// Device-clock entry points; the bodies sit just before the painting section and serve both
// the loop and the presenter.
static void adopt_clock_locked(const read_pico_canvas_clock_t* clock, bool land);
static void clock_paint(uint8_t* fb);
static void clock_restore_font(void);
static app_redraw_t clock_tick(app_ctx_t* ctx);
static void canvas_clock_font_state(const char** name, bool* matched, void* ctx);
static bool render_clock_board_page(void);
static void clock_read_base(bool allow_sync);
static uint32_t clock_now_unix(void);

/* ---- 朝向 / Orientation ---- */

// 自动档去抖：同一个判定连续保持这么久才真正换向。
// Auto-gear debounce: one verdict must hold this long before the page turns.
#define AUTO_ORIENT_HOLD_MS 2000
// 自动档读朝向的间隔；6D 不需要更快。
// Auto-gear orientation poll interval; 6D needs nothing faster.
#define AUTO_ORIENT_POLL_MS 200
// 6D 阈值与连续样本数，与 IMU 诊断页默认值一致。
// 6D threshold and sample count, matching the IMU lab page defaults.
#define AUTO_ORIENT_THS_MG 512
#define AUTO_ORIENT_DURATION 2

// 横版就是面板原生朝向，竖版是固件的倒置竖屏。
// Landscape is the panel's native frame; portrait is the firmware's inverted portrait.
static bool s_land;
// 屏上缓存帧自己的朝向；换档后它与 s_land 不一致的那一帧不显示。
// The cached frame's own orientation; after a gear change a frame that disagrees is not shown.
static bool s_frame_land;
// 页内三档：竖 / 横 / 自动，掉电保留。
// The page's three gears: portrait, landscape, auto; kept across power loss.
static app_canvas_orient_t s_gear = APP_CANVAS_ORIENT_PORTRAIT;
// 远程切朝向导流：HTTP 任务只登记目标档（-1 为无请求），主循环下一轮 tick 应用。
// Remote gear requests: the HTTP task only records the target (-1 for none); the next tick applies it.
static volatile int s_gear_request = -1;
static bool s_sensor_armed;
static sc7a20h_orient_t s_auto_seen = SC7A20H_ORIENT_UNKNOWN;
static int64_t s_auto_since_ms;
static int64_t s_auto_poll_ms;
// HTTP 任务正在解码时不让自动档换向，等本次呈现完成。
// The HTTP task is decoding: auto must not turn until this frame has been presented.
static volatile bool s_ingest;

static int page_width(void) {
    return s_land ? READ_PICO_CANVAS_LANDSCAPE_WIDTH : READ_PICO_CANVAS_WIDTH;
}

static int page_height(void) {
    return s_land ? READ_PICO_CANVAS_LANDSCAPE_HEIGHT : READ_PICO_CANVAS_HEIGHT;
}

// 本页内容宽度只看朝向，不依赖调用时全局旋转是不是已经切过去。
// The page content width follows the orientation, not whether the global rotation has already switched.
static int content_width(void) {
    return page_width() - 2 * UI_MARGIN;
}

// 底栏贴着当前页高；竖版就等于 ui_kit 的 UI_BAR_TOP。
// The bar hugs the current page height; in portrait this equals ui_kit's UI_BAR_TOP.
static int bar_top(void) {
    return s_land ? page_height() - UI_BAR_MARGIN - UI_BAR_H : UI_BAR_TOP;
}

// 与 ui_bar_rect 同一套横向算法，只把 y 换成当前朝向的底栏顶。
// Same horizontal math as ui_bar_rect; only y follows the current orientation's bar top.
static EpdRect bar_rect(int col, int cols) {
    const int right = page_width() - UI_BAR_MARGIN - UI_MENU_BTN_SIZE - UI_GAP;
    const int avail = right - UI_MARGIN;
    const int w = (avail - (cols - 1) * UI_GAP) / cols;
    return (EpdRect){UI_MARGIN + col * (w + UI_GAP), bar_top(), w, UI_BAR_H};
}

// 横版把手放在右上角：它正好是竖版把手矩形在物理上的位置，
// 所以主循环按竖屏坐标做的全局把手命中不用改一行代码。
// The landscape handle sits in the top-right corner: that is exactly the physical image of the
// portrait handle rect, so the loop's global handle hit test needs no change at all.
static EpdRect menu_handle_rect(void) {
    return (EpdRect){page_width() - UI_BAR_MARGIN - UI_MENU_BTN_SIZE,
                     s_land ? UI_BAR_MARGIN : UI_BAR_TOP,
                     UI_MENU_BTN_SIZE, UI_MENU_BTN_SIZE};
}

// 竖版直接用公共把手；横版画同样的选中框加一个朝上的箭头。
// Portrait uses the shared handle; landscape paints the same ring plus an upward arrow.
static void draw_menu_handle(uint8_t* fb) {
    if (!s_land) {
        ui_draw_menu_handle(fb, false);
        return;
    }
    EpdRect btn = menu_handle_rect();
    ui_draw_selected_round_rect(fb, btn, UI_BTN_RADIUS);
    const int cx = btn.x + btn.width / 2;
    const int cy = btn.y + btn.height / 2;
    epd_fill_triangle(cx, cy - 11, cx - 14, cy + 10, cx + 14, cy + 10, UI_GRAY_BLACK, fb);
}

// 绘制与命中共用一套逻辑坐标：进入时切到本页朝向，离开时恢复原旋转。
// Drawing and hit testing share one logical space: switch on entry, restore the previous rotation on exit.
static enum EpdRotation enter_page_rotation(void) {
    const enum EpdRotation prev = epd_get_rotation();
    epd_set_rotation(s_land ? EPD_ROT_LANDSCAPE : EPD_ROT_INVERTED_PORTRAIT);
    return prev;
}

static void leave_page_rotation(enum EpdRotation prev) {
    epd_set_rotation(prev);
}

// 触摸报点仍在竖屏逻辑坐标；横版画布就是物理坐标系，所以 (x, y) → (y, ph-1-x)。
// Touch reports stay in portrait logical coordinates; the landscape canvas is the physical
// frame, so (x, y) maps to (y, ph-1-x).
static void land_point(int* x, int* y) {
    if (!s_land) return;
    const int px = *x, py = *y;
    *x = py;
    *y = READ_PICO_CANVAS_LANDSCAPE_HEIGHT - 1 - px;
}

// 横版的 x 轴来自竖版的 y 轴，所以上下滑与左右滑互换。
// The landscape x axis comes from the portrait y axis, so vertical and horizontal swipes swap.
static ui_gesture_type_t land_gesture(ui_gesture_type_t type) {
    switch (type) {
        case UI_GESTURE_SWIPE_U: return UI_GESTURE_SWIPE_L;
        case UI_GESTURE_SWIPE_D: return UI_GESTURE_SWIPE_R;
        case UI_GESTURE_SWIPE_L: return UI_GESTURE_SWIPE_U;
        case UI_GESTURE_SWIPE_R: return UI_GESTURE_SWIPE_D;
        default: return type;
    }
}

static ui_gesture_event_t orient_gesture(const ui_gesture_event_t* ev) {
    ui_gesture_event_t out = *ev;
    if (!s_land) return out;
    out.type = land_gesture(ev->type);
    int x = ev->x0, y = ev->y0;
    land_point(&x, &y);
    out.x0 = (uint16_t)x;
    out.y0 = (uint16_t)y;
    x = ev->x;
    y = ev->y;
    land_point(&x, &y);
    out.x = (uint16_t)x;
    out.y = (uint16_t)y;
    return out;
}

// 自动档占用加速度计；关掉时把 AOI1 配置清回 0 再下电，与 IMU 页的收尾一致。
// Auto gear owns the accelerometer; turning it off clears AOI1 and powers down like the IMU page does.
static void orient_arm(app_ctx_t* ctx, bool on) {
    if (on == s_sensor_armed) return;
    s_sensor_armed = on;
    if (!ctx->acc) return;
    if (on) {
        read_pico_sensor_wake(ctx->acc);
        sc7a20h_orientation_arm(ctx->acc, false, AUTO_ORIENT_THS_MG, AUTO_ORIENT_DURATION);
        s_auto_seen = SC7A20H_ORIENT_UNKNOWN;
        s_auto_since_ms = ctx->now_ms;
        s_auto_poll_ms = ctx->now_ms;
    } else {
        sc7a20h_aoi_cfg_t off = {0};
        sc7a20h_aoi_config(ctx->acc, SC7A20H_AOI1, &off);
        read_pico_sensor_sleep(ctx->acc);
    }
}

// 6D 判定到朝向（真机地面真值）：PX/NX 是竖握，PY/NY 是横放，PZ/NZ（平躺）不参与。
// 6D verdict to orientation (hardware ground truth): PX/NX are upright, PY/NY are on the side,
// and PZ/NZ (flat) never turn the page.
static bool auto_wants_landscape(sc7a20h_orient_t orient, bool* known) {
    switch (orient) {
        case SC7A20H_ORIENT_PX:
        case SC7A20H_ORIENT_NX:
            *known = true;
            return false;
        case SC7A20H_ORIENT_PY:
        case SC7A20H_ORIENT_NY:
            *known = true;
            return true;
        default:
            *known = false;
            return s_land;
    }
}

/* ---- 画布 / Canvas ---- */

// 持久化在 HTTP 任务里同步完成；失败只记录，已经上屏的帧仍算成功。
// Persist synchronously in the HTTP task; failures are logged and never fail a presented frame.
static void persist_frame(unsigned page, const read_pico_canvas_clock_t* clock) {
    if (!canvas_persist_available()) {
        ESP_LOGW(TAG, "canvas partition missing; frame not saved");
        return;
    }
    if (page >= READ_PICO_CANVAS_MAX_PAGES || !s_pages[page]) return;
    // 帧头存逻辑宽高，恢复时才能从帧尺寸刀出朝向（两种朝向的字节数相同）。
    // The header stores the logical size so restore can pick the orientation from it
    // (both orientations have the same byte count).
    const int width = s_land ? READ_PICO_CANVAS_LANDSCAPE_WIDTH : READ_PICO_CANVAS_WIDTH;
    const int height = s_land ? READ_PICO_CANVAS_LANDSCAPE_HEIGHT : READ_PICO_CANVAS_HEIGHT;
    // 时钟几何一起存下去：重启后持久看板要接着走时，而不是留一块空白。
    // The clock geometry is stored too, so a persisted board keeps ticking after a reboot
    // instead of leaving a blank block.
    esp_err_t err = canvas_persist_save(s_pages[page], s_frame_bytes, width, height, clock);
    if (err != ESP_OK) ESP_LOGW(TAG, "persist failed: %s", esp_err_to_name(err));
}

// 内容优先：帧尺寸换了朝向就是一次新内容，旧页集作废。调用方已持锁。
// Content first: a frame of the other orientation starts a new content session, so the old
// page set is dropped. The caller already holds the lock.
static void adopt_orientation_locked(bool land) {
    s_frame_land = land;
    if (s_land == land) return;
    s_land = land;
    for (unsigned i = 1; i < READ_PICO_CANVAS_MAX_PAGES; ++i) {
        free(s_pages[i]);
        s_pages[i] = NULL;
    }
    s_page_count = 1;
    s_current_page = 0;
    s_slideshow_s = 0;
    s_slideshow_last_ms = 0;
    ESP_LOGI(TAG, "content orientation -> %s", land ? "landscape" : "portrait");
}

// 在锁内准备页槽；页数变化时清空当前页并释放多余槽。分配失败保持旧状态。
// Prepare page slots under the lock; a changed count resets the current page and frees extras.
// On allocation failure the previous state stays intact.
static bool page_slots_ready(unsigned count) {
    if (count < 1 || count > READ_PICO_CANVAS_MAX_PAGES) return false;
    uint8_t* fresh[READ_PICO_CANVAS_MAX_PAGES] = {0};
    for (unsigned i = 0; i < count; ++i) {
        if (s_pages[i]) continue;
        fresh[i] = heap_caps_malloc(s_frame_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!fresh[i]) {
            for (unsigned j = 0; j < i; ++j) free(fresh[j]);
            return false;
        }
    }
    for (unsigned i = 0; i < count; ++i) {
        if (fresh[i]) s_pages[i] = fresh[i];
    }
    for (unsigned i = count; i < READ_PICO_CANVAS_MAX_PAGES; ++i) {
        free(s_pages[i]);
        s_pages[i] = NULL;
    }
    if (s_page_count != count) {
        s_page_count = count;
        s_current_page = 0;
        s_slideshow_s = 0;
        s_slideshow_last_ms = 0;
    }
    return true;
}

// 收下一页后决定是否立刻上屏：单页总是刷新；多页只刷新当前显示的页，避免整组传输时反复刷屏。
// Decide whether to present after a page arrives: single pages always refresh; multi-page sets
// refresh only the currently shown page so a whole-set transfer does not flash repeatedly.
static void note_page_locked(unsigned count, unsigned index) {
    if (count == 1) {
        s_page_count = 1;
        s_current_page = 0;
        s_slideshow_s = 0;
        s_slideshow_last_ms = 0;
        ++s_frame_seq;
        return;
    }
    if (index == s_current_page) ++s_frame_seq;
}

// 本地翻页；到边界或只有一页时返回 false。/ Turn a page locally; false at an edge or with one page.
static bool canvas_turn_page(int delta) {
    if (s_page_count <= 1) return false;
    int next = (int)s_current_page + delta;
    if (next < 0 || next >= (int)s_page_count) return false;
    s_current_page = (unsigned)next;
    // 手动翻页重置计时。/ A manual page turn resets the timer.
    s_slideshow_last_ms = 0;
    s_board_active = false;
    s_board_day = -1;
    return true;
}

static read_pico_canvas_sink_result_t canvas_sink(const read_pico_canvas_frame_t* frame, void* ctx) {
    (void)ctx;
    // 任意请求都是活动：在主循环下一轮判定省电档之前先打戳。
    // Any request is activity: stamp it before the next loop-side power-save verdict.
    s_http_activity_s = (uint32_t)(esp_timer_get_time() / 1000000);
    if (!frame || !s_frame_lock) return READ_PICO_CANVAS_SINK_BUSY;

    unsigned page_count = frame->page_count ? frame->page_count : 1;
    unsigned page_index = page_count > 1 ? frame->page_index : 0;
    if (page_count > READ_PICO_CANVAS_MAX_PAGES || page_index >= page_count) {
        return READ_PICO_CANVAS_SINK_BAD_IMAGE;
    }

    int64_t started = esp_timer_get_time();
    // 帧尺寸已经决定了目标画布；手刀档的尺寸校验在 HTTP 层做完。
    // The frame size already picked the target canvas; the HTTP layer did the fixed-gear size check.
    const bool land = frame->landscape;
    const int want_w = land ? READ_PICO_CANVAS_LANDSCAPE_WIDTH : READ_PICO_CANVAS_WIDTH;
    const int want_h = land ? READ_PICO_CANVAS_LANDSCAPE_HEIGHT : READ_PICO_CANVAS_HEIGHT;

    if (frame->format == READ_PICO_CANVAS_FORMAT_1BPP) {
        const size_t stride = land ? READ_PICO_CANVAS_LANDSCAPE_BITMAP_STRIDE
                                   : READ_PICO_CANVAS_BITMAP_STRIDE;
        const size_t bytes = land ? READ_PICO_CANVAS_LANDSCAPE_BITMAP_BYTES
                                  : READ_PICO_CANVAS_BITMAP_BYTES;
        if (frame->len != bytes) return READ_PICO_CANVAS_SINK_BAD_IMAGE;
        if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) != pdTRUE) {
            return READ_PICO_CANVAS_SINK_BUSY;
        }
        adopt_orientation_locked(land);
        if (!page_slots_ready(page_count)) {
            xSemaphoreGive(s_frame_lock);
            return READ_PICO_CANVAS_SINK_BUSY;
        }
        if (land) {
            canvas_blit_landscape_1bpp(frame->data, (int)stride, want_w, want_h,
                                       s_pages[page_index], epd_width(), epd_height());
        } else {
            canvas_blit_portrait_1bpp(frame->data, (int)stride, want_w, want_h,
                                      s_pages[page_index], epd_width(), epd_height());
        }
        s_last_ms = (esp_timer_get_time() - started + 500) / 1000;
        adopt_clock_locked(frame->clock, land);
        note_page_locked(page_count, page_index);
        // 单页忽略间隔；收帧一律重置计时。
        // A single page ignores the interval; any frame arrival resets the timer.
        s_slideshow_s = page_count > 1 ? frame->slideshow_s : 0;
        s_slideshow_last_ms = 0;
        if (frame->persist) persist_frame(page_index, land ? frame->clock : NULL);
        s_board_active = false;
        s_board_day = -1;
        s_image_pending = true;
        xSemaphoreGive(s_frame_lock);
        return READ_PICO_CANVAS_SINK_OK;
    }

    // 解码期间不允许自动档换向。/ Auto must not turn the page while this decode is running.
    s_ingest = true;
    uint8_t* gray = NULL;
    int w = 0, h = 0;
    bool exact = canvas_decode_png_ex(frame->data, frame->len, want_w, want_h, &gray, &w, &h);
    if (!exact) {
        // 非画布尺寸：交给有界解码器，再等比放进当前朝向的画布。
        // Off-size input: bounded decode, then aspect-fit into the canvas of the current orientation.
        if (!canvas_decode_fit_ex(frame->data, frame->len, want_w, want_h, &gray)) {
            s_ingest = false;
            return READ_PICO_CANVAS_SINK_BAD_IMAGE;
        }
        w = want_w;
        h = want_h;
    }

    if (!s_scratch) {
        if (exact) canvas_decode_free(gray); else free(gray);
        s_ingest = false;
        return READ_PICO_CANVAS_SINK_BUSY;
    }
    canvas_dither_4bpp(gray, w, h, s_scratch);
    if (exact) canvas_decode_free(gray); else free(gray);
    s_ingest = false;

    if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) != pdTRUE) {
        return READ_PICO_CANVAS_SINK_BUSY;
    }
    adopt_orientation_locked(land);
    if (!page_slots_ready(page_count)) {
        xSemaphoreGive(s_frame_lock);
        return READ_PICO_CANVAS_SINK_BUSY;
    }
    if (land) {
        canvas_blit_landscape_4bpp(s_scratch, w, h, s_pages[page_index], epd_width(), epd_height());
    } else {
        canvas_blit_portrait_4bpp(s_scratch, w, h, s_pages[page_index], epd_width(), epd_height());
    }
    s_last_ms = (esp_timer_get_time() - started + 500) / 1000;
    adopt_clock_locked(frame->clock, land);
    note_page_locked(page_count, page_index);
    // 单页忽略间隔；收帧一律重置计时。
    // A single page ignores the interval; any frame arrival resets the timer.
    s_slideshow_s = page_count > 1 ? frame->slideshow_s : 0;
    s_slideshow_last_ms = 0;
    if (frame->persist) persist_frame(page_index, land ? frame->clock : NULL);
    s_board_active = false;
    s_board_day = -1;
    s_image_pending = true;
    xSemaphoreGive(s_frame_lock);
    return READ_PICO_CANVAS_SINK_OK;
}

/* ---- 听书章节接收 / Listen chapter receive ---- */

// 在 HTTP 任务内复制正文与句表；不绘制、不碰 book_layout。
// Copy text and offsets in the HTTP task; never draw or touch book_layout here.
static read_pico_listen_sink_result_t listen_sink(const read_pico_listen_chapter_t* chapter, void* ctx) {
    (void)ctx;
    if (!chapter || !chapter->text || !chapter->text_len || !chapter->sentence_starts ||
        !chapter->sentence_count) return READ_PICO_LISTEN_SINK_BAD;
    if (!s_listen_lock) return READ_PICO_LISTEN_SINK_BUSY;

    char* text = heap_caps_malloc(chapter->text_len + 1, PSRAM_CAPS);
    uint32_t* starts = heap_caps_malloc(chapter->sentence_count * sizeof(uint32_t), PSRAM_CAPS);
    if (!text || !starts) {
        free(text);
        free(starts);
        return READ_PICO_LISTEN_SINK_BUSY;
    }
    memcpy(text, chapter->text, chapter->text_len);
    text[chapter->text_len] = 0;
    memcpy(starts, chapter->sentence_starts, chapter->sentence_count * sizeof(uint32_t));

    listen_chapter_t candidate = {
        .text = text,
        .text_len = chapter->text_len,
        .starts = starts,
        .count = chapter->sentence_count,
        .seq = chapter->chapter_seq,
        .index = chapter->chapter_index,
        .total = chapter->chapter_total,
    };
    copy_str(candidate.id, sizeof(candidate.id), chapter->chapter_id);
    copy_str(candidate.title, sizeof(candidate.title), chapter->title);
    copy_str(candidate.book_title, sizeof(candidate.book_title), chapter->book_title);

    xSemaphoreTake(s_listen_lock, portMAX_DELAY);
    bool busy = s_pending_ready;
    if (!busy) {
        s_pending = candidate;
        s_pending_ready = true;
    }
    xSemaphoreGive(s_listen_lock);

    if (busy) {
        free(text);
        free(starts);
        return READ_PICO_LISTEN_SINK_BUSY;
    }
    return READ_PICO_LISTEN_SINK_OK;
}

static listen_chapter_t take_pending(void) {
    listen_chapter_t out = {0};
    if (!s_listen_lock) return out;
    xSemaphoreTake(s_listen_lock, portMAX_DELAY);
    if (s_pending_ready) {
        out = s_pending;
        memset(&s_pending, 0, sizeof(s_pending));
        s_pending_ready = false;
    }
    xSemaphoreGive(s_listen_lock);
    return out;
}

/* ---- 服务生命周期 / Service lifecycle ---- */

// GET /state 的页信息来自这里：听书模式报排版页，其余报画布页。
// GET /state reads page state here: listen mode reports layout pages, otherwise canvas pages.
static void canvas_page_state(unsigned* page_index, unsigned* page_count, void* ctx) {
    (void)ctx;
    if (s_screen == SCREEN_MODE_LISTEN) {
        if (page_index) *page_index = s_listen_page_cache;
        if (page_count) *page_count = s_listen_pages_cache ? s_listen_pages_cache : 1;
        return;
    }
    if (page_index) *page_index = s_current_page;
    if (page_count) *page_count = s_page_count;
}

// 统一 GET /state 的 page 字段按当前显示子模式取值。
// The unified GET /state page field follows the active sub-mode.
static const char* canvas_state_page(void* ctx) {
    (void)ctx;
    return s_screen == SCREEN_MODE_LISTEN ? "listen" : "canvas";
}

// GET /state 的朝向字段与收图校验共用这里：手动档为固定朝向，自动档不固定。
// GET /state's orientation field and the upload size check share this: a manual gear pins it, auto does not.
static const char* canvas_orientation(bool* fixed, void* ctx) {
    (void)ctx;
    if (fixed) *fixed = s_gear != APP_CANVAS_ORIENT_AUTO;
    return s_land ? "landscape" : "portrait";
}

// GET /screen 的取帧回调：不复制、不加锁，只把指针与面板尺寸交出去。
// The frame callback for GET /screen: no copy and no lock, just the pointer and the panel size.
static const uint8_t* canvas_screen_buffer(int* width, int* height, void* ctx) {
    (void)ctx;
    if (width) *width = epd_width();
    if (height) *height = epd_height();
    return s_screen_fb;
}

// 充电态用配套端可读的英文 token；与 docs/PROTOCOL.md 的 /state 表一致。
// Charge states get tokens the companion can read; they match the /state table in docs/PROTOCOL.md.
static const char* canvas_charge_token(uint8_t state) {
    switch (state) {
        case PMU_CHARGE_NOT_CHARGING: return "idle";
        case PMU_CHARGE_CHARGING: return "charging";
        case PMU_CHARGE_FULL_INFERRED: return "full";
        case PMU_CHARGE_FAULT: return "fault";
        default: return "unknown";
    }
}

// 只读 PMU 快照，不发 I2C 命令：这个回调在 HTTP 任务里跑，命令配对没有互斥保护。
// Reads the PMU snapshot only and issues no I2C command: this callback runs in the HTTP
// task, where command/response pairing has no mutex.
static void canvas_power_state(const char** charge, bool* on_usb, void* ctx) {
    (void)ctx;
    const pmu_snapshot_t* s = read_pico_pmu_get();
    uint8_t state = s != NULL ? s->charge_state : PMU_CHARGE_UNKNOWN;
    // QUICK 的 VALID 位为 1 时它的充电态更新，优先用它。
    // The QUICK copy is fresher once its VALID bit is set, so prefer it.
    if (s != NULL && (s->qb_flags & 0x01) != 0) state = s->qb_charge;
    if (charge != NULL) *charge = canvas_charge_token(state);
    if (on_usb != NULL) {
        *on_usb = s != NULL && (s->flags & PMU_STATUS_CHARGE_PIN_HIGH) != 0;
    }
}

// HTTP 任务里字体刚落盘：只清“字体已解析”标记，下一次 tick 重新扫卡并换字体。
// 这里不碰字形缓存也不画屏；绘制仍由主循环做。
// A font just landed in the HTTP task: clear the "font resolved" flag only, so the next tick
// rescans the card and switches the font. No glyph cache and no painting happen here; the
// main loop still owns both.
static void canvas_font_stored(const char* name) {
    s_clock.font_resolved = false;
    ESP_LOGI(TAG, "font stored %s", name != NULL ? name : "");
}

// HTTP 任务里只登记档位：不碰显示、不写 NVS、不重排。应用留给 canvas_tick_impl。
// The HTTP task only records the gear: no display, no NVS, no re-layout. canvas_tick_impl applies it.
static void canvas_set_orientation(const char* gear, void* ctx) {
    (void)ctx;
    if (gear == NULL) return;
    if (strcmp(gear, "portrait") == 0) s_gear_request = APP_CANVAS_ORIENT_PORTRAIT;
    else if (strcmp(gear, "landscape") == 0) s_gear_request = APP_CANVAS_ORIENT_LANDSCAPE;
    else if (strcmp(gear, "auto") == 0) s_gear_request = APP_CANVAS_ORIENT_AUTO;
}

static esp_err_t start_service(read_pico_net_mode_t mode) {
    read_pico_clock_detach_http();
    read_pico_canvas_stop();
    // 任何重启都从此时起重新计自动重连。
    // Any restart resets the auto-retry clock from here.
    s_retry_ms = 0;
    read_pico_canvas_cfg_t cfg = {
        .sink = canvas_sink,
        .sink_ctx = NULL,
        .mode = mode,
        .page_state = canvas_page_state,
        .state_page = canvas_state_page,
        .clock_font = canvas_clock_font_state,
        .power_state = canvas_power_state,
        .orientation = canvas_orientation,
        .screen = canvas_screen_buffer,
        .on_font_stored = canvas_font_stored,
        .set_orientation = canvas_set_orientation,
    };
    esp_err_t err = read_pico_canvas_start(&cfg);
    s_mode = mode;
    s_start_error = err;
    s_service_started = err == ESP_OK;
    s_listen_started = false;
    s_listen_error = ESP_OK;
    if (err == ESP_OK) {
        // 时钟快照路由挂到同一个 HTTP 实例；失败不阻断画布。
        // Clock snapshot route attaches to the same HTTP instance; failure never blocks canvas.
        esp_err_t clock_err = read_pico_clock_attach_http(
            read_pico_canvas_http(), &(read_pico_clock_cfg_t){.on_update = clock_payload_updated});
        if (clock_err != ESP_OK) {
            ESP_LOGW(TAG, "clock attach failed: %s", esp_err_to_name(clock_err));
        }
        // 听书路由挂到画布的同一个 HTTP 实例，不再单独启网络或端口。
        // Listen routes attach to the canvas HTTP instance; no extra network or port.
        read_pico_listen_cfg_t listen_cfg = {
            .chapter_sink = listen_sink,
            .sink_ctx = NULL,
            .mode = mode,
            .layout_state = update_layout_state,
        };
        s_listen_error = read_pico_listen_attach_http(read_pico_canvas_http(), &listen_cfg);
        s_listen_started = s_listen_error == ESP_OK;
        if (!s_listen_started) {
            ESP_LOGW(TAG, "listen attach failed: %s", esp_err_to_name(s_listen_error));
        }
    }
    read_pico_canvas_get_status(&s_status);
    s_configured = s_status.wifi_configured;
    ESP_LOGI(TAG, "service mode=%s result=%s", mode == READ_PICO_NET_MODE_AP ? "ap" : "sta",
             esp_err_to_name(err));
    return err;
}

// 未配置时自动落到热点，保证无线屏幕始终有入口。
// Fall back to the hotspot when unprovisioned so the wireless screen always has an entry point.
static void start_preferred_service(void) {
    read_pico_net_get_saved_wifi(s_saved_ssid, &s_configured);
    s_mode = s_configured ? READ_PICO_NET_MODE_STA : READ_PICO_NET_MODE_AP;
    esp_err_t err = start_service(s_mode);
    if (err == ESP_ERR_NOT_FOUND && s_mode == READ_PICO_NET_MODE_STA) {
        s_mode = READ_PICO_NET_MODE_AP;
        start_service(s_mode);
    }
}

/* ---- 配网 / Provisioning ---- */

static void clear_password(void) {
    volatile char* p = s_password;
    for (size_t i = 0; i < sizeof(s_password); ++i) p[i] = 0;
    s_password_visible = false;
}

static void fit_label(char* text, int px, int width) {
    while (*text && ttf_text_width_px(px, text) > width) {
        size_t n = strlen(text) - 1;
        while (n && ((unsigned char)text[n] & 0xc0) == 0x80) --n;
        text[n] = 0;
    }
}

static char keyboard_char(int id) {
    static const char* const keys[] = {
        "1234567890", "qwertyuiop", "asdfghjkl;", "zxcvbnm,./",
        "1234567890", "QWERTYUIOP", "ASDFGHJKL:", "ZXCVBNM<>?",
        "!@#$%^&*()", "-_=+[]{};:", "\"'\\|<>/?~`", "~`^&*()_+=",
    };
    return keys[s_keyboard_mode * 4 + id / 10][id % 10];
}

static EpdRect network_row_rect(int row) {
    // 横版矮一半以上，一行只放 4 条网络。
    // Landscape is less than half as tall, so a page holds 4 networks.
    if (s_land) return (EpdRect){UI_MARGIN, 240 + row * 82, ui_content_width(), 72};
    return (EpdRect){UI_MARGIN, 330 + row * 100, ui_content_width(), 88};
}

static int network_rows(void) {
    return s_land ? NETWORK_ROWS_LAND : NETWORK_ROWS;
}

// 底栏命中按当前朝向的底栏矩形算。/ Bar hit test follows the current orientation's bar rect.
static int bar_hit(uint16_t x, uint16_t y, int cols) {
    for (int i = 0; i < cols; ++i) if (ui_rect_hit(bar_rect(i, cols), x, y)) return i;
    return -1;
}

static EpdRect keyboard_rect(int id) {
    // 横版把 4 行键位压矮，下面还给特殊键与三个动作键留位置。
    // Landscape compresses the four key rows so the special and action rows still fit.
    if (s_land) return ui_grid_rect(id % 10, 10, id / 10, 272, 60);
    return ui_grid_rect(id % 10, 10, id / 10, 430, 88);
}

static EpdRect special_rect(int col) {
    if (s_land) return ui_grid_rect(col, 4, 0, 544, 56);
    return ui_row_rect(col, 4, 830, 84);
}

static EpdRect password_action_rect(int col) {
    if (s_land) return ui_grid_rect(col, 3, 0, 608, 56);
    return ui_row_rect(col, 3, 930, 84);
}

static void open_networks(void) {
    read_pico_canvas_stop();
    s_service_started = false;
    s_listen_started = false;
    s_show_status = true;
    s_board_active = false;
    s_board_day = -1;
    s_view = CANVAS_NETWORKS;
    s_network_count = s_network_page = 0;
    s_scan_pending = true;
    s_message[0] = 0;
    s_saved_ssid[0] = 0;
    s_configured = false;
    read_pico_net_get_saved_wifi(s_saved_ssid, &s_configured);
    clear_password();
}

static void return_to_status(void) {
    s_view = CANVAS_STATUS;
    s_scan_pending = false;
    s_show_status = true;
    s_board_active = false;
    s_board_day = -1;
    clear_password();
    esp_err_t err = start_service(s_mode);
    if (err == ESP_ERR_NOT_FOUND) start_service(READ_PICO_NET_MODE_AP);
}

static void save_and_connect(void) {
    if (s_selected.requires_password && strlen(s_password) < 8) {
        snprintf(s_message, sizeof(s_message), "加密网络密码至少 8 个字符");
        return;
    }
    esp_err_t err = read_pico_net_save_wifi(s_selected.ssid, s_selected.requires_password ? s_password : "");
    if (err != ESP_OK) {
        snprintf(s_message, sizeof(s_message), "%s", err == ESP_ERR_INVALID_ARG
                     ? "密码须 8–63 字符或 64 位十六进制"
                     : "保存失败，输入已保留，请重试");
        return;
    }
    clear_password();
    s_view = CANVAS_STATUS;
    start_preferred_service();
}

/* ---- 画布绘制 / Canvas painting ---- */

static void draw_row(uint8_t* fb, int y, const char* label, const char* value) {
    ui_text(fb, UI_MARGIN, y, UI_PX_LABEL_SM, label, EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN + 140, y, UI_PX_VALUE_SM, value, EPD_DRAW_ALIGN_LEFT, false);
}

// 三档循环的按钮文案。/ Button label for the three-gear cycle.
static const char* orient_label(void) {
    switch (s_gear) {
        case APP_CANVAS_ORIENT_LANDSCAPE: return "朝向 横屏";
        case APP_CANVAS_ORIENT_AUTO: return "朝向 自动";
        default: return "朝向 竖屏";
    }
}

// 朝向按钮与三个动作按钮的矩形随朝向变化，绘制与命中共用。
// The orientation button and the three action buttons follow the orientation; drawing and hit testing share them.
static EpdRect orient_button_rect(void) {
    return s_land ? bar_rect(3, 4) : bar_rect(0, 2);
}

static EpdRect status_action_rect(int i) {
    return s_land ? bar_rect(i, 4) : ui_row_rect(i, 3, 900, 84);
}

static EpdRect status_image_rect(void) {
    return s_land ? (EpdRect){UI_MARGIN, 478, ui_content_width(), 60}
                  : (EpdRect){UI_MARGIN, 800, ui_content_width(), 76};
}

static void age_text(char* out, size_t cap, int64_t last_ms, int64_t now_ms) {
    if (last_ms <= 0) {
        snprintf(out, cap, "尚未接收");
        return;
    }
    long long age_s = (long long)((now_ms - last_ms) / 1000);
    if (age_s < 60) snprintf(out, cap, "%lld 秒前", age_s);
    else snprintf(out, cap, "%lld 分钟前", age_s / 60);
}

// 横版状态页：左列网络与会话，右列地址与提示，底部一行按钮。
// Landscape status view: network and session on the left, address and hints on the right, one button row below.
static void draw_status_view_landscape(uint8_t* fb) {
    ui_clear_page(fb);
    ui_text(fb, UI_MARGIN, UI_HEADER_TITLE_Y, UI_PX_TITLE, "无线屏幕", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, UI_HEADER_SUB_Y, UI_PX_SUB, "传图 / 看板 / 听书", EPD_DRAW_ALIGN_LEFT, false);
    ui_hairline(fb, UI_HEADER_RULE_Y, UI_MARGIN, ui_content_width(), UI_GRAY_BLACK);

    char line[160];
    const int y = UI_CONTENT_TOP + 8;
    const int right_x = UI_MARGIN + 660;

    if (s_start_error != ESP_OK) {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "无线屏幕服务未启动", EPD_DRAW_ALIGN_LEFT, false);
        snprintf(line, sizeof(line), "%s", esp_err_to_name(s_start_error));
        ui_text(fb, UI_MARGIN, y + 56, UI_PX_VALUE_SM, line, EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 104, UI_PX_CAPTION, "轻点「配网」选择 WiFi，或切到设备热点。",
                EPD_DRAW_ALIGN_LEFT, false);
    } else {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL,
                s_mode == READ_PICO_NET_MODE_AP ? "设备热点" : "已保存的 WiFi", EPD_DRAW_ALIGN_LEFT, false);
        int ry = y + 56;
        snprintf(line, sizeof(line), "%s", s_mode == READ_PICO_NET_MODE_AP
                     ? (s_status.ssid[0] ? s_status.ssid : "ReadPico")
                     : (s_status.wifi_ssid[0] ? s_status.wifi_ssid : "—"));
        fit_label(line, UI_PX_VALUE_SM, 380);
        draw_row(fb, ry, "网络", line);
        snprintf(line, sizeof(line), "%s", s_status.network_ready
                     ? (s_status.ip[0] ? s_status.ip : "已连接")
                     : (s_status.net_failed ? "连接超时" : "连接中…"));
        fit_label(line, UI_PX_VALUE_SM, 380);
        draw_row(fb, ry + 48, "地址", line);
        if (s_page_count > 1) {
            snprintf(line, sizeof(line), "%u 帧 · 失败 %u · %u 页", s_status.frames,
                     s_status.failures, s_page_count);
        } else {
            snprintf(line, sizeof(line), "%u 帧 · 失败 %u", s_status.frames, s_status.failures);
        }
        fit_label(line, UI_PX_VALUE_SM, 380);
        draw_row(fb, ry + 96, "接收", line);
        age_text(line, sizeof(line), s_status.last_upload_ms, esp_timer_get_time() / 1000);
        fit_label(line, UI_PX_VALUE_SM, 380);
        draw_row(fb, ry + 144, "上次画面", line);
        if (s_mode == READ_PICO_NET_MODE_STA) {
            draw_row(fb, ry + 192, "设备名", s_status.mdns_started ? "readpico.local" : "—");
        }

        // 右列：地址与用法提示。/ Right column: address and usage hints.
        if (s_status.network_ready && s_status.url[0]) {
            copy_str(line, sizeof(line), s_status.url);
            fit_label(line, UI_PX_BODY, page_width() - UI_MARGIN - right_x);
            ui_text(fb, right_x, y, UI_PX_BODY, line, EPD_DRAW_ALIGN_LEFT, false);
            snprintf(line, sizeof(line), "%s/image", s_status.url);
            ui_text(fb, right_x, y + 48, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
        }
        if (s_mode == READ_PICO_NET_MODE_AP) {
            ui_text(fb, right_x, y + 104, UI_PX_CAPTION,
                    "连接此热点后打开上面的地址。", EPD_DRAW_ALIGN_LEFT, false);
            ui_text(fb, right_x, y + 140, UI_PX_CAPTION,
                    "口令 " READ_PICO_NET_AP_PASSWORD, EPD_DRAW_ALIGN_LEFT, false);
            // 口令行占一格，投屏提示再下一行，两行不再叠在一起。
            // The password occupies its own row; the casting hint moves one row down so they no longer overlap.
            ui_text(fb, right_x, y + 176, UI_PX_CAPTION,
                    "可传图或看板，也可从 Mac/iOS 投屏听书。", EPD_DRAW_ALIGN_LEFT, false);
        } else {
            ui_text(fb, right_x, y + 104, UI_PX_CAPTION,
                    "用配套端传图或看板，也可从 Mac/iOS 投屏听书。", EPD_DRAW_ALIGN_LEFT, false);
        }
        if (s_frame_seq || s_has_saved_frame) {
            snprintf(line, sizeof(line), "第 %u/%u 页 · 左右滑动或 KEY1/KEY3 翻页。",
                     s_current_page + 1, s_page_count > s_current_page + 1 ? s_page_count : s_current_page + 1);
            // 右列按 36px 行距排：104/140/176/212/248，末行底边到图片按钮仍余 18px。
            // The right column follows a 36px rhythm: 104/140/176/212/248, leaving 18px above the image button.
            ui_text(fb, right_x, y + 212, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
            ui_text(fb, right_x, y + 248, UI_PX_CAPTION,
                    "轻点空白处或按 KEY2 在画面与状态间切换。", EPD_DRAW_ALIGN_LEFT, false);
        }
    }

    if (s_frame_seq) {
        ui_draw_button(fb, status_image_rect(), "整屏重绘当前页", false);
    } else if (s_has_saved_frame) {
        ui_draw_button(fb, status_image_rect(), "显示上次图片", false);
    }
    const char* labels[3] = {
        "配网",
        s_mode == READ_PICO_NET_MODE_AP
            ? (s_configured ? "用已有 WiFi" : "无已保存网络")
            : "切换热点",
        s_mode == READ_PICO_NET_MODE_STA ? "重试连接" : "刷新状态",
    };
    for (int i = 0; i < 3; ++i) ui_draw_button(fb, status_action_rect(i), labels[i], false);
    ui_draw_button(fb, orient_button_rect(), orient_label(), false);
    draw_menu_handle(fb);
}

static void draw_status_view(uint8_t* fb) {
    if (s_land) {
        draw_status_view_landscape(fb);
        return;
    }
    ui_clear_page(fb);
    ui_text(fb, UI_MARGIN, UI_HEADER_TITLE_Y, UI_PX_TITLE, "无线屏幕", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, UI_HEADER_SUB_Y, UI_PX_SUB, "传图 / 看板 / 听书", EPD_DRAW_ALIGN_LEFT, false);
    ui_hairline(fb, UI_HEADER_RULE_Y, UI_MARGIN, ui_content_width(), UI_GRAY_BLACK);

    int y = UI_CONTENT_TOP + 8;
    char line[160];

    if (s_start_error != ESP_OK) {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "无线屏幕服务未启动", EPD_DRAW_ALIGN_LEFT, false);
        snprintf(line, sizeof(line), "%s", esp_err_to_name(s_start_error));
        ui_text(fb, UI_MARGIN, y + 70, UI_PX_VALUE_SM, line, EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 130, UI_PX_CAPTION, "轻点「配网」选择 WiFi，或切到设备热点。",
                EPD_DRAW_ALIGN_LEFT, false);
    } else {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL,
                s_mode == READ_PICO_NET_MODE_AP ? "设备热点" : "已保存的 WiFi", EPD_DRAW_ALIGN_LEFT, false);
        y += 64;
        snprintf(line, sizeof(line), "%s", s_mode == READ_PICO_NET_MODE_AP
                     ? (s_status.ssid[0] ? s_status.ssid : "ReadPico")
                     : (s_status.wifi_ssid[0] ? s_status.wifi_ssid : "—"));
        draw_row(fb, y, "网络", line);
        snprintf(line, sizeof(line), "%s", s_status.network_ready
                     ? (s_status.ip[0] ? s_status.ip : "已连接")
                     : (s_status.net_failed ? "连接超时" : "连接中…"));
        draw_row(fb, y + 56, "地址", line);
        if (s_page_count > 1) {
            snprintf(line, sizeof(line), "%u 帧 · 失败 %u · %u 页", s_status.frames,
                     s_status.failures, s_page_count);
        } else {
            snprintf(line, sizeof(line), "%u 帧 · 失败 %u", s_status.frames, s_status.failures);
        }
        draw_row(fb, y + 112, "接收", line);
        age_text(line, sizeof(line), s_status.last_upload_ms, esp_timer_get_time() / 1000);
        draw_row(fb, y + 168, "上次画面", line);
        if (s_mode == READ_PICO_NET_MODE_STA) {
            draw_row(fb, y + 224, "设备名", s_status.mdns_started ? "readpico.local" : "—");
        }

        if (s_status.network_ready && s_status.url[0]) {
            ui_text(fb, UI_MARGIN, y + 310, UI_PX_BODY, s_status.url, EPD_DRAW_ALIGN_LEFT, false);
            snprintf(line, sizeof(line), "%s/image", s_status.url);
            ui_text(fb, UI_MARGIN, y + 356, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
        }

        if (s_mode == READ_PICO_NET_MODE_AP) {
            ui_text(fb, UI_MARGIN, y + 430, UI_PX_CAPTION,
                    "连接此热点后打开上面的地址；口令 " READ_PICO_NET_AP_PASSWORD, EPD_DRAW_ALIGN_LEFT, false);
            ui_text(fb, UI_MARGIN, y + 470, UI_PX_CAPTION,
                    "可传图或看板，也可从 Mac/iOS 投屏听书。", EPD_DRAW_ALIGN_LEFT, false);
        } else {
            ui_text(fb, UI_MARGIN, y + 430, UI_PX_CAPTION,
                    "用配套端传图或看板，也可从 Mac/iOS 投屏听书。", EPD_DRAW_ALIGN_LEFT, false);
        }
    }

    const char* labels[3] = {
        "配网",
        s_mode == READ_PICO_NET_MODE_AP
            ? (s_configured ? "用已有 WiFi" : "无已保存网络")
            : "切换热点",
        s_mode == READ_PICO_NET_MODE_STA ? "重试连接" : "刷新状态",
    };
    for (int i = 0; i < 3; ++i) ui_draw_button(fb, status_action_rect(i), labels[i], false);
    // 接管三键后由本页提供整屏强刷入口。/ Owning the keys means this page offers its own full refresh.
    if (s_frame_seq) {
        ui_draw_button(fb, status_image_rect(), "整屏重绘当前页", false);
        if (s_page_count > 1) {
            snprintf(line, sizeof(line), "第 %u/%u 页 · 左右滑动或 KEY1/KEY3 翻页。",
                     s_current_page + 1, s_page_count);
            ui_text(fb, UI_MARGIN, 1010, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
        } else {
            ui_text(fb, UI_MARGIN, 1010, UI_PX_CAPTION, "轻点空白处或按 KEY2 在画面与状态间切换。",
                    EPD_DRAW_ALIGN_LEFT, false);
        }
    } else if (s_has_saved_frame) {
        // 内存中暂无帧：提供一条从分区恢复上次画面当屏保的入口。
        // No frame in memory: offer restoring the last saved frame from the partition as a screen saver.
        ui_draw_button(fb, status_image_rect(), "显示上次图片", false);
        ui_text(fb, UI_MARGIN, 1010, UI_PX_CAPTION, "点按钮把上次保存的画面全屏显示。",
                EPD_DRAW_ALIGN_LEFT, false);
    }
    ui_draw_button(fb, orient_button_rect(), orient_label(), false);
    draw_menu_handle(fb);
}

static void draw_networks(uint8_t* fb) {
    ui_clear_page(fb);
    ui_draw_header(fb, "选择 WiFi", "选择 2.4 GHz 网络，保存后回到无线屏幕");
    const int hint_y = s_land ? 166 : 196;
    const int status_y = s_land ? 198 : 250;
    const int detail_dy = s_land ? 38 : 50;
    if (s_configured) {
        char saved[64];
        snprintf(saved, sizeof(saved), "已保存网络：%s", s_saved_ssid);
        fit_label(saved, UI_PX_CAPTION, ui_content_width());
        ui_text(fb, UI_MARGIN, hint_y, UI_PX_CAPTION, saved, EPD_DRAW_ALIGN_LEFT, false);
    } else {
        ui_text(fb, UI_MARGIN, hint_y, UI_PX_CAPTION, "尚未保存 WiFi，点下方网络配网", EPD_DRAW_ALIGN_LEFT, false);
    }
    char count[64];
    const int rows = network_rows();
    snprintf(count, sizeof(count), "%u 个网络 · 第 %u/%u 页", (unsigned)s_network_count,
             (unsigned)s_network_page + 1, (unsigned)(s_network_count ? (s_network_count + rows - 1) / rows : 1));
    ui_text(fb, UI_MARGIN, status_y, UI_PX_CAPTION,
            s_scan_pending ? "正在扫描，请稍候…" : s_message[0] ? s_message : count,
            EPD_DRAW_ALIGN_LEFT, false);
    for (int row = 0; row < rows; ++row) {
        size_t index = s_network_page * (size_t)rows + row;
        if (index >= s_network_count) break;
        const read_pico_net_network_t* network = &s_networks[index];
        EpdRect rect = network_row_rect(row);
        ui_draw_round_rect(fb, rect, UI_BTN_RADIUS, UI_GRAY_BLACK);
        char name[33], detail[64];
        snprintf(name, sizeof(name), "%s", network->ssid);
        fit_label(name, UI_PX_BTN, rect.width - 2 * UI_PAD);
        ui_text(fb, rect.x + UI_PAD, rect.y + 8, UI_PX_BTN, name, EPD_DRAW_ALIGN_LEFT, false);
        snprintf(detail, sizeof(detail), "%d dBm · %s", network->rssi,
                 !network->supported ? "暂不支持" : network->requires_password ? "需要密码" : "开放网络");
        ui_text(fb, rect.x + UI_PAD, rect.y + detail_dy, UI_PX_CAPTION, detail, EPD_DRAW_ALIGN_LEFT, false);
    }
    const char* bar[4] = {"上一页", "重新扫描", "下一页", "返回画布"};
    for (int i = 0; i < 4; ++i) ui_draw_button(fb, bar_rect(i, 4), bar[i], false);
    draw_menu_handle(fb);
}

static void draw_password(uint8_t* fb) {
    ui_clear_page(fb);
    ui_draw_header(fb, "WiFi 密码", "输入完成后点连接，密码将保存在设备");
    char name[33];
    snprintf(name, sizeof(name), "%s", s_selected.ssid);
    fit_label(name, UI_PX_BODY, s_land ? ui_content_width() / 2 : ui_content_width());
    ui_text(fb, UI_MARGIN, s_land ? 162 : 176, UI_PX_BODY, name, EPD_DRAW_ALIGN_LEFT, false);
    char caption[80];
    size_t len = strlen(s_password);
    snprintf(caption, sizeof(caption), "%s · %u/%u", s_selected.requires_password ? "密码" : "开放网络，无需密码",
             (unsigned)len, PASSWORD_MAX);
    if (s_land) {
        char note[96];
        snprintf(note, sizeof(note), "%s", s_message[0] ? s_message : caption);
        const int note_x = UI_MARGIN + ui_content_width() / 2;
        fit_label(note, UI_PX_CAPTION, page_width() - UI_MARGIN - note_x);
        ui_text(fb, note_x, 172, UI_PX_CAPTION, note, EPD_DRAW_ALIGN_LEFT, false);
    } else {
        ui_text(fb, UI_MARGIN, 240, UI_PX_CAPTION, caption, EPD_DRAW_ALIGN_LEFT, false);
    }
    EpdRect field = s_land ? (EpdRect){UI_MARGIN, 206, ui_content_width(), 56}
                           : (EpdRect){UI_MARGIN, 288, ui_content_width(), 86};
    ui_draw_round_rect(fb, field, UI_BTN_RADIUS, UI_GRAY_BLACK);
    char shown[PASSWORD_MAX + 1];
    if (s_password_visible) memcpy(shown, s_password, len + 1);
    else {
        memset(shown, '*', len);
        shown[len] = 0;
    }
    const char* tail = shown;
    while (*tail && ttf_text_width_px(UI_PX_BODY, tail) > field.width - 2 * UI_PAD) ++tail;
    ui_text_vc(fb, field.x + UI_PAD, field.y + field.height / 2, UI_PX_BODY, tail, EPD_DRAW_ALIGN_LEFT, false);
    for (int i = 0; i < KEY_COUNT; ++i) {
        char label[2] = {keyboard_char(i), 0};
        ui_draw_button(fb, keyboard_rect(i), label, false);
    }
    const char* special[4] = {
        s_keyboard_mode == 0 ? "ABC" : s_keyboard_mode == 1 ? "#+=" : "abc",
        "空格", "退格", "取消",
    };
    for (int i = 0; i < 4; ++i) ui_draw_button(fb, special_rect(i), special[i], false);
    const char* actions[3] = {s_password_visible ? "隐藏" : "显示", "连接", "返回"};
    for (int i = 0; i < 3; ++i) ui_draw_button(fb, password_action_rect(i), actions[i], false);
    if (!s_land) {
        ui_text(fb, UI_MARGIN, 1030, UI_PX_CAPTION,
                s_message[0] ? s_message : "支持字母、数字、符号和空格", EPD_DRAW_ALIGN_LEFT, false);
    }
    draw_menu_handle(fb);
}

static void canvas_render(app_ctx_t* ctx, uint8_t* fb) {
    (void)ctx;
    s_screen_fb = fb;
    if (s_view == CANVAS_NETWORKS) {
        draw_networks(fb);
        return;
    }
    if (s_view == CANVAS_PASSWORD) {
        draw_password(fb);
        return;
    }
    if (!s_show_status && s_frame_seq && s_frame_lock && s_frame_land == s_land) {
        if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) == pdTRUE) {
            unsigned page = s_current_page;
            const uint8_t* source = page < READ_PICO_CANVAS_MAX_PAGES ? s_pages[page] : NULL;
            if (source) memcpy(fb, source, s_frame_bytes);
            xSemaphoreGive(s_frame_lock);
            if (source) {
                // 设备端时钟画在配套端留白的矩形里。
                // The device clock paints inside the rectangle the companion left blank.
                clock_paint(fb);
                return;
            }
        }
    }
    draw_status_view(fb);
}

/* ---- 画布命中与动作 / Canvas hit testing and actions ---- */

static int status_hit(uint16_t x, uint16_t y) {
    for (int i = 0; i < 3; ++i) if (ui_rect_hit(status_action_rect(i), x, y)) return i;
    if (ui_rect_hit(status_image_rect(), x, y)) {
        if (s_frame_seq) return 3;
        if (s_has_saved_frame) return 4;
    }
    if (ui_rect_hit(orient_button_rect(), x, y)) return 5;
    return -1;
}

static int network_hit(uint16_t x, uint16_t y) {
    const int rows = network_rows();
    for (int row = 0; row < rows; ++row) {
        if (s_network_page * (size_t)rows + (size_t)row >= s_network_count) break;
        if (ui_rect_hit(network_row_rect(row), x, y)) return row;
    }
    int bar = bar_hit(x, y, 4);
    return bar >= 0 ? 10 + bar : -1;
}

static int password_hit(uint16_t x, uint16_t y) {
    for (int i = 0; i < KEY_COUNT; ++i) if (ui_rect_hit(keyboard_rect(i), x, y)) return i;
    for (int i = 0; i < 4; ++i) if (ui_rect_hit(special_rect(i), x, y)) return 40 + i;
    for (int i = 0; i < 3; ++i) if (ui_rect_hit(password_action_rect(i), x, y)) return 50 + i;
    return -1;
}

static app_redraw_t status_action(app_ctx_t* ctx, int id, uint16_t x, uint16_t y) {
    (void)x;
    (void)y;
    if (id == 5) return cycle_orientation(ctx);
    if (id == 3) {
        s_show_status = false;
        return APP_REDRAW_FULL;
    }
    if (id == 4) {
        // 内存中没有帧：把分区里上次保存的画面装回第一页，直接全屏当作屏保。
        // No frame in memory: load the last saved frame into page 0 and show it full screen as a screen saver.
        if (!s_frame_lock || !s_pages[0]) return APP_REDRAW_PAGE;
        if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) != pdTRUE) return APP_REDRAW_PAGE;
        // 入口已经按当前朝向筛过，这里直接用当前朝向的宽高校验。
        // The entry is already filtered by the current orientation, so validate against it directly.
        const int width = s_land ? READ_PICO_CANVAS_LANDSCAPE_WIDTH : READ_PICO_CANVAS_WIDTH;
        const int height = s_land ? READ_PICO_CANVAS_LANDSCAPE_HEIGHT : READ_PICO_CANVAS_HEIGHT;
        esp_err_t err = canvas_persist_load(s_pages[0], s_frame_bytes, width, height);
        xSemaphoreGive(s_frame_lock);
        if (err != ESP_OK) {
            // 分区内容已失效：收起入口，避免留下点了没反应的按钮。
            // The saved frame is unusable: drop the entry instead of leaving a dead button.
            s_has_saved_frame = false;
            ESP_LOGW(TAG, "restore saved frame failed: %s", esp_err_to_name(err));
            return APP_REDRAW_PAGE;
        }
        s_page_count = 1;
        s_current_page = 0;
        s_slideshow_s = 0;
        s_slideshow_last_ms = 0;
        s_frame_seq = s_seen_seq = 1;
        s_frame_land = s_land;
        s_last_ms = 0;
        s_show_status = false;
        s_board_active = false;
        s_board_day = -1;
        return APP_REDRAW_FULL;
    }
    if (id == 0) { open_networks(); return APP_REDRAW_PAGE; }
    if (id == 1) {
        if (s_mode == READ_PICO_NET_MODE_STA) {
            start_service(READ_PICO_NET_MODE_AP);
        } else if (s_configured) {
            start_service(READ_PICO_NET_MODE_STA);
        } else {
            open_networks();
        }
        return APP_REDRAW_PAGE;
    }
    if (id == 2) {
        if (s_mode == READ_PICO_NET_MODE_STA) start_service(READ_PICO_NET_MODE_STA);
        read_pico_canvas_get_status(&s_status);
        return APP_REDRAW_PAGE;
    }
    // 空白处轻点切换画面与状态；按钮与菜单把手已经排除。
    // A tap on blank space toggles image and status; buttons and the menu handle are excluded.
    if (id < 0 && s_frame_seq) {
        s_show_status = !s_show_status;
        if (s_show_status) { s_board_active = false; s_board_day = -1; }
        return s_show_status ? APP_REDRAW_PAGE : APP_REDRAW_FULL;
    }
    return APP_REDRAW_NONE;
}

static app_redraw_t network_action(int id) {
    const int rows = network_rows();
    if (id >= 0 && id < rows) {
        size_t index = s_network_page * (size_t)rows + (size_t)id;
        if (index >= s_network_count) return APP_REDRAW_NONE;
        s_selected = s_networks[index];
        if (!s_selected.supported) {
            snprintf(s_message, sizeof(s_message), "此网络认证暂不支持，请选择其他网络");
            return APP_REDRAW_PAGE;
        }
        clear_password();
        s_message[0] = 0;
        s_keyboard_mode = 0;
        s_view = CANVAS_PASSWORD;
        return APP_REDRAW_PAGE;
    }
    if (id == 10 && s_network_page) --s_network_page;
    else if (id == 11) { s_scan_pending = true; s_message[0] = 0; }
    else if (id == 12 && (s_network_page + 1) * (size_t)rows < s_network_count) ++s_network_page;
    else if (id == 13) { return_to_status(); }
    return (s_view == CANVAS_NETWORKS) ? APP_REDRAW_PAGE : APP_REDRAW_FULL;
}

static app_redraw_t password_action(app_ctx_t* ctx, int id) {
    (void)ctx;
    size_t len = strlen(s_password);
    if (id >= 0 && id < KEY_COUNT) {
        if (len < PASSWORD_MAX) {
            s_password[len] = keyboard_char(id);
            s_password[len + 1] = 0;
            s_message[0] = 0;
        } else {
            snprintf(s_message, sizeof(s_message), "密码最多 64 个字符");
        }
    } else if (id == 40) {
        s_keyboard_mode = (s_keyboard_mode + 1) % 3;
    } else if (id == 41) {
        if (len < PASSWORD_MAX) { s_password[len] = ' '; s_password[len + 1] = 0; s_message[0] = 0; }
    } else if (id == 42) {
        if (len) s_password[len - 1] = 0;
        s_message[0] = 0;
    } else if (id == 43) {
        clear_password();
        s_view = CANVAS_NETWORKS;
        s_message[0] = 0;
    } else if (id == 50) {
        s_password_visible = !s_password_visible;
    } else if (id == 51) {
        save_and_connect();
    } else if (id == 52) {
        s_view = CANVAS_NETWORKS;
        clear_password();
        s_message[0] = 0;
    }
    return APP_REDRAW_PAGE;
}

/* ---- 听书 / Listen ---- */

/* ---- 布局尺寸 / Layout ---- */

// 有正文且可排版时进入全屏跟读布局，否则保留标题与引导页。
// Full-height reading layout once text is laid out; otherwise keep the header and guidance page.
static bool reading_mode(void) {
    return s_chapter.text && !s_layout_failed && book_layout_page_count() > 0;
}

// 跟读正文的固定矩形；排版与绘制共用，避免两种状态算成不同高度。
// Fixed reading rect shared by layout and drawing, so both states cannot disagree on height.
static EpdRect reading_rect(void) {
    const int top = s_land ? LISTEN_READING_TOP_LAND : LISTEN_READING_TOP;
    return (EpdRect){UI_MARGIN, top, content_width(), bar_top() - 8 - top};
}

static EpdRect body_rect(void) {
    if (reading_mode()) return reading_rect();
    int bottom = bar_top() - 8 - LISTEN_STATUS_H;
    return (EpdRect){UI_MARGIN, UI_CONTENT_TOP, content_width(), bottom - UI_CONTENT_TOP};
}

static EpdRect status_rect(void) {
    if (reading_mode()) return bar_rect(0, 1);
    return (EpdRect){UI_MARGIN, bar_top() - 8 - LISTEN_STATUS_H, content_width(), LISTEN_STATUS_H};
}

// 等待页保留底部两格大按钮；跟读页把它们收进浮层工具条。
// The waiting page keeps the two bottom cells; the reading page moves them into the overlay toolbar.
static EpdRect play_rect(void) { return bar_rect(0, 2); }
static EpdRect full_rect(void) { return bar_rect(1, 2); }

// 横版把 2×3 的按钮网格转成 3×2，面板高度跟着减半。
// Landscape turns the 2x3 button grid into 3x2, which halves the panel height.
static int tool_cols(void) { return s_land ? 3 : LISTEN_TOOL_COLS; }
static int tool_rows(void) { return s_land ? 2 : LISTEN_TOOL_ROWS; }
static int tool_count(void) { return tool_cols() * tool_rows(); }

static EpdRect toolbar_panel(void) {
    int height = LISTEN_TOOL_HEAD_H + tool_rows() * UI_BTN_H +
                 (tool_rows() - 1) * UI_GAP + UI_PAD;
    return (EpdRect){UI_MARGIN - 8, bar_top() - 8 - height, content_width() + 16, height};
}

static EpdRect tool_rect(int i) {
    return ui_grid_rect(i % tool_cols(), tool_cols(), i / tool_cols(),
                        toolbar_panel().y + LISTEN_TOOL_HEAD_H, UI_BTN_H);
}

static int tool_hit(uint16_t x, uint16_t y) {
    for (int i = 0; i < tool_count(); ++i)
        if (ui_rect_hit(tool_rect(i), x, y)) return i;
    return -1;
}

static void update_page_cache(void) {
    size_t pages = s_chapter.text ? book_layout_page_count() : 0;
    s_listen_pages_cache = pages ? (unsigned)pages : 1;
    s_listen_page_cache = (unsigned)(s_chapter.text && s_listen_page < s_listen_pages_cache ? s_listen_page : 0);
}

static void copy_str(char* dst, size_t cap, const char* src) {
    if (!cap) return;
    if (!src) { dst[0] = 0; return; }
    size_t n = strlen(src);
    if (n >= cap) {
        n = cap - 1;
        while (n && ((unsigned char)src[n] & 0xc0) == 0x80) --n;
    }
    memcpy(dst, src, n);
    dst[n] = 0;
}

static void fit_text(char* text, int px, int width) {
    while (*text && ttf_text_width_px(px, text) > width) {
        size_t n = strlen(text) - 1;
        while (n && ((unsigned char)text[n] & 0xc0) == 0x80) --n;
        text[n] = 0;
    }
}

static void chapter_free(listen_chapter_t* chapter) {
    free(chapter->text);
    free(chapter->starts);
    memset(chapter, 0, sizeof(*chapter));
}

// 挂到统一 /state 的排版页信息来自这里。/ The unified /state layout pages come from here.
static void update_layout_state(unsigned* page_index, unsigned* page_count, void* ctx) {
    (void)ctx;
    if (page_index) *page_index = s_listen_page_cache;
    if (page_count) *page_count = s_listen_pages_cache ? s_listen_pages_cache : 1;
}

/* ---- 章节采用 / Chapter adoption ---- */

static app_redraw_t listen_adopt_chapter(void) {
    listen_chapter_t next = take_pending();
    if (!next.text) return APP_REDRAW_NONE;

    unsigned seq = next.seq;
    size_t count = next.count;
    listen_chapter_t old = s_chapter;
    bool had_layout = old.text && book_layout_page_count() > 0;
    // 新章一律按跟读矩形排版；此处 s_chapter 还是旧值，不能用 body_rect()。
    // Always lay out a new chapter with the reading rect; s_chapter is still the old value here, so body_rect() would be wrong.
    bool ok = book_layout_build(next.text, next.text_len, reading_rect(), s_listen_px);
    if (!ok) {
        bool restored = had_layout && book_layout_build(old.text, old.text_len, reading_rect(), s_listen_px);
        chapter_free(&next);
        if (!restored) {
            chapter_free(&old);
            s_chapter = (listen_chapter_t){0};
            s_listen_page = 0;
        }
        s_layout_failed = true;
        s_toolbar = false;
        update_page_cache();
        read_pico_listen_notify_error(seq, "layout", restored ? "内存不足，保留上一章" : "排版失败，请重新上传本章");
        ESP_LOGW(TAG_LISTEN, "layout failed seq=%u restored=%d", seq, restored);
        return APP_REDRAW_PAGE;
    }

    chapter_free(&old);
    s_chapter = next;
    s_listen_page = 0;
    s_sentence = 0;
    s_playing = false;
    s_follow = true;
    s_toolbar = false;
    s_text_ready = true;
    s_layout_failed = false;
    copy_str(s_font_path, sizeof(s_font_path), ttf_font_path());
    update_page_cache();
    read_pico_listen_notify_ready(seq, count);

    // 新章排好版即切到听书全屏；退出配网子视图，清掉画布状态浮层标记。
    // A laid-out chapter switches to the full-height listen view; leave provisioning and drop the canvas status overlay.
    s_screen = SCREEN_MODE_LISTEN;
    s_view = CANVAS_STATUS;
    s_show_status = false;

    ESP_LOGI(TAG_LISTEN, "chapter id=%s seq=%u sentences=%u pages=%u", s_chapter.id, seq,
             (unsigned)s_chapter.count, (unsigned)s_listen_pages_cache);
    return APP_REDRAW_PAGE;
}

/* ---- 跟随与翻页 / Follow and pagination ---- */

static bool sentence_range(size_t* start, size_t* end) {
    if (!s_chapter.text || !s_chapter.count || s_sentence >= s_chapter.count) return false;
    *start = s_chapter.starts[s_sentence];
    *end = s_sentence + 1 < s_chapter.count ? s_chapter.starts[s_sentence + 1] : s_chapter.text_len;
    return *start < *end;
}

static size_t sentence_at(size_t offset) {
    if (!s_chapter.count) return SIZE_MAX;
    size_t lo = 0, hi = s_chapter.count;
    while (lo + 1 < hi) {
        size_t mid = lo + (hi - lo) / 2;
        if (s_chapter.starts[mid] <= offset) lo = mid;
        else hi = mid;
    }
    return s_chapter.starts[lo] <= offset ? lo : SIZE_MAX;
}

// 客户端调整字号或行距：持久化后按朗读句（或当前页首）重排，并整页重绘。
// A client font/spacing change: persist it, relayout from the spoken sentence (or page start) and repaint fully.
static app_redraw_t apply_client_layout(const read_pico_listen_status_t* next) {
    bool changed = false;
    if (next->font_px) {
        int px = next->font_px < LISTEN_PX_MIN ? LISTEN_PX_MIN
               : next->font_px > LISTEN_PX_MAX ? LISTEN_PX_MAX : next->font_px;
        // 字号档位是 36..72、步长 4；客户端可能发来其他值。
        // Font sizes step by 4 from 36 to 72; a client may send anything else.
        px = LISTEN_PX_MIN + (px - LISTEN_PX_MIN + 2) / 4 * 4;
        if (px != s_listen_px) {
            s_listen_px = px;
            app_settings_set_book_px((uint8_t)px);
            changed = true;
        }
    }
    if (next->line_spacing) {
        int spacing = next->line_spacing < LISTEN_LINE_MIN ? LISTEN_LINE_MIN
                    : next->line_spacing > LISTEN_LINE_MAX ? LISTEN_LINE_MAX : next->line_spacing;
        if (spacing != s_listen_line_spacing) {
            s_listen_line_spacing = spacing;
            app_settings_set_book_line_spacing((uint8_t)spacing);
            changed = true;
        }
    }
    if (!changed) return APP_REDRAW_NONE;

    book_layout_set_line_spacing(s_listen_line_spacing);
    if (!s_chapter.text) return APP_REDRAW_NONE;

    size_t offset = book_layout_page_count() ? book_layout_page_start_offset(s_listen_page) : 0;
    size_t start = 0, end = 0;
    if (sentence_range(&start, &end)) offset = start;
    if (book_layout_build(s_chapter.text, s_chapter.text_len, reading_rect(), s_listen_px)) {
        s_listen_page = book_layout_page_for_offset(offset);
        s_layout_failed = false;
    } else {
        s_layout_failed = true;
        s_toolbar = false;
    }
    update_page_cache();
    return APP_REDRAW_FULL;
}

static app_redraw_t paint_area(app_ctx_t* ctx, EpdRect area) {
    // 先按最新状态重画整帧，再只推 area，其余像素保持不变。
    // Repaint the whole frame with the latest state, then push area only and leave other pixels alone.
    render(ctx, ctx->fb);
    s_listen_area = area;
    return APP_REDRAW_AREA;
}

static app_redraw_t apply_state(app_ctx_t* ctx, unsigned sentence, bool playing, bool can_area) {
    size_t old_start = 0, old_end = 0;
    EpdRect old_area = {0};
    bool has_old = sentence_range(&old_start, &old_end) &&
                   book_layout_range_area(s_listen_page, body_rect(), s_listen_px, old_start, old_end, &old_area);

    s_sentence = sentence;
    s_playing = playing;

    size_t new_start = 0, new_end = 0;
    EpdRect new_area = {0};
    bool has_range = sentence_range(&new_start, &new_end);
    if (has_range && book_layout_page_count()) {
        size_t target = book_layout_page_for_offset(new_start);
        if (target != s_listen_page) {
            // 只有跟随模式才自动翻页；手动翻页浏览时留在原页。
            // Auto page only while following; manual browsing stays on its page.
            if (s_follow) {
                s_listen_page = target;
                update_page_cache();
                return s_toolbar ? APP_REDRAW_NONE : APP_REDRAW_PAGE;
            }
        } else if (!s_follow) {
            // 朗读句回到当前页时恢复跟随；随后的局部刷新会去掉“点此回去”并高亮该句。
            // The reading sentence is back on this page: resume following; the area refresh below clears the hint and highlights it.
            s_follow = true;
        }
    }
    // 工具条打开时不局部刷新，收起时整页重绘最新状态。
    // While the toolbar is open, defer repainting; closing it redraws the latest state.
    if (s_toolbar) return APP_REDRAW_NONE;
    if (!can_area) return APP_REDRAW_PAGE;

    bool has_new = has_range &&
                   book_layout_range_area(s_listen_page, body_rect(), s_listen_px, new_start, new_end, &new_area);

    EpdRect area = reading_mode() ? status_rect() : ui_rect_union(status_rect(), play_rect());
    if (has_old) area = ui_rect_union(area, old_area);
    if (has_new) area = ui_rect_union(area, new_area);
    return paint_area(ctx, area);
}

static app_redraw_t listen_turn_page(int dir) {
    size_t pages = book_layout_page_count();
    if (!pages) return APP_REDRAW_NONE;
    size_t target = s_listen_page;
    if (dir > 0 && s_listen_page + 1 < pages) target = s_listen_page + 1;
    else if (dir < 0 && s_listen_page) target = s_listen_page - 1;
    if (target == s_listen_page) return APP_REDRAW_NONE;
    s_listen_page = target;
    s_toolbar = false;
    // 手动翻到朗读句所在页时恢复跟随，否则停在手动浏览状态。
    // Turning onto the page holding the reading sentence resumes following; otherwise stay in manual browsing.
    s_follow = s_chapter.text && s_chapter.count && s_sentence < s_chapter.count &&
               book_layout_page_count() &&
               book_layout_page_for_offset(s_chapter.starts[s_sentence]) == target;
    update_page_cache();
    return APP_REDRAW_PAGE;
}

// 字号步进：持久化后按同一页起点重排；失败回到异常页。
// Step the font size, persist it and relayout from the same page start; failure falls back to the error page.
static app_redraw_t change_px(int delta) {
    if (!s_chapter.text) return APP_REDRAW_NONE;
    int next = s_listen_px + delta;
    if (next < LISTEN_PX_MIN) next = LISTEN_PX_MIN;
    if (next > LISTEN_PX_MAX) next = LISTEN_PX_MAX;
    if (next == s_listen_px) return APP_REDRAW_NONE;
    size_t offset = book_layout_page_count() ? book_layout_page_start_offset(s_listen_page) : 0;
    s_listen_px = next;
    app_settings_set_book_px((uint8_t)s_listen_px);
    read_pico_listen_note_layout((uint8_t)s_listen_px, (uint8_t)s_listen_line_spacing);
    if (book_layout_build(s_chapter.text, s_chapter.text_len, reading_rect(), s_listen_px)) {
        s_listen_page = book_layout_page_for_offset(offset);
        s_layout_failed = false;
    } else {
        s_layout_failed = true;
        s_toolbar = false;
    }
    update_page_cache();
    return APP_REDRAW_PAGE;
}

// 当前倍速在档位表中的最近位置。/ Nearest slot for the current rate in the level table.
static int rate_index(uint16_t rate) {
    int best = 0;
    int best_diff = INT_MAX;
    for (int i = 0; i < (int)(sizeof(kListenRates) / sizeof(kListenRates[0])); ++i) {
        int diff = (int)kListenRates[i] - (int)rate;
        if (diff < 0) diff = -diff;
        if (diff < best_diff) {
            best = i;
            best_diff = diff;
            if (!diff) break;
        }
    }
    return best;
}

// 倍速步进：本地先采用，通知播放端后再局部刷新浮层面板。
// Step the rate: adopt it locally, tell the player, then refresh only the overlay panel.
static app_redraw_t change_rate(app_ctx_t* ctx, int delta) {
    if (!s_connected) return APP_REDRAW_NONE;
    int index = rate_index(s_listen_rate_x100) + delta;
    if (index < 0 || index >= (int)(sizeof(kListenRates) / sizeof(kListenRates[0])))
        return APP_REDRAW_NONE;
    uint16_t rate = kListenRates[index];
    if (rate == s_listen_rate_x100) return APP_REDRAW_NONE;
    if (!read_pico_listen_send_rate(rate)) return APP_REDRAW_NONE;
    s_listen_rate_x100 = rate;
    return paint_area(ctx, toolbar_panel());
}

static app_redraw_t resume_follow(app_ctx_t* ctx) {
    s_follow = true;
    size_t target = s_listen_page;
    if (s_chapter.text && s_chapter.count && s_sentence < s_chapter.count && book_layout_page_count())
        target = book_layout_page_for_offset(s_chapter.starts[s_sentence]);
    if (target != s_listen_page) {
        s_listen_page = target;
        update_page_cache();
        return APP_REDRAW_PAGE;
    }
    return paint_area(ctx, status_rect());
}

// 点正文：命中句子只发 tap，高亮等播放端下一次 state。
// Tap the body: send tap for the hit sentence and wait for the next player state to move the highlight.
static app_redraw_t tap_body(app_ctx_t* ctx, uint16_t x, uint16_t y) {
    if (!s_chapter.text || !book_layout_page_count()) return APP_REDRAW_NONE;
    size_t offset = book_layout_offset_at(s_listen_page, body_rect(), x, y);
    if (offset == SIZE_MAX) return APP_REDRAW_NONE;
    size_t index = sentence_at(offset);
    if (index == SIZE_MAX || index >= s_chapter.count) return APP_REDRAW_NONE;
    if (!read_pico_listen_send_tap((unsigned)index)) return APP_REDRAW_NONE;
    bool was_follow = s_follow;
    s_follow = true;
    return was_follow ? APP_REDRAW_NONE : paint_area(ctx, status_rect());
}

/* ---- 听书绘制 / Listen painting ---- */

static const char* subtitle_text(void) {
    static char text[200];
    if (s_chapter.text) {
        if (s_chapter.book_title[0] && s_chapter.title[0])
            snprintf(text, sizeof(text), "%s · %s", s_chapter.book_title, s_chapter.title);
        else if (s_chapter.title[0]) copy_str(text, sizeof(text), s_chapter.title);
        else if (s_chapter.book_title[0]) copy_str(text, sizeof(text), s_chapter.book_title);
        else snprintf(text, sizeof(text), "第 %u 节", s_chapter.index);
        fit_text(text, UI_PX_SUB, ui_content_width());
        return text;
    }
    if (!s_listen_started) return "听书服务未启用";
    return "Mac 播放，屏幕跟读";
}

static void draw_guidance(uint8_t* fb) {
    int y = UI_CONTENT_TOP + 60;
    if (!s_listen_started) {
        char line[64];
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "听书服务未启动", EPD_DRAW_ALIGN_LEFT, false);
        snprintf(line, sizeof(line), "%s", esp_err_to_name(s_listen_error));
        ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    if (!s_listen_status.network_ready) {
        char line[96];
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "正在连接 WiFi…", EPD_DRAW_ALIGN_LEFT, false);
        snprintf(line, sizeof(line), "%s", s_listen_status.wifi_ssid[0] ? s_listen_status.wifi_ssid : "已保存网络");
        ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    if (!s_listen_status.connected) {
        ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "等待 Mac 连接", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, "设备地址", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, y + 116, UI_PX_VALUE, s_listen_status.url[0] ? s_listen_status.url : s_listen_status.ip,
                EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    ui_text(fb, UI_MARGIN, y, UI_PX_LABEL, "已连接，等待选择书籍", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, y + 70, UI_PX_CAPTION, "设备地址", EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, y + 116, UI_PX_VALUE, s_listen_status.url[0] ? s_listen_status.url : s_listen_status.ip,
            EPD_DRAW_ALIGN_LEFT, false);
}

static void draw_body(uint8_t* fb) {
    if (!s_chapter.text) {
        draw_guidance(fb);
        return;
    }
    if (s_layout_failed || !book_layout_page_count()) {
        ui_text(fb, UI_MARGIN, UI_CONTENT_TOP + 60, UI_PX_LABEL, "排版失败", EPD_DRAW_ALIGN_LEFT, false);
        ui_text(fb, UI_MARGIN, UI_CONTENT_TOP + 130, UI_PX_CAPTION,
                "请等待播放端重新上传本章。", EPD_DRAW_ALIGN_LEFT, false);
        return;
    }
    size_t mark_start = 0, mark_end = 0;
    if (sentence_range(&mark_start, &mark_end))
        book_layout_draw_page_marked(fb, s_listen_page, body_rect(), s_listen_px, mark_start, mark_end);
    else
        book_layout_draw_page_marked(fb, s_listen_page, body_rect(), s_listen_px, 0, 0);
}

static void status_line(char* out, size_t cap) {
    const char* prefix = "";
    if (s_timeout) prefix = "连接超时 · ";
    else if (!s_connected) prefix = "已断开 · ";
    if (!s_listen_started) {
        snprintf(out, cap, "听书服务未启动");
        return;
    }
    if (s_layout_failed) {
        snprintf(out, cap, "%s排版失败，请重新上传本章", prefix);
        return;
    }
    if (!s_chapter.text) {
        if (!s_listen_status.network_ready) snprintf(out, cap, "正在连接 WiFi…");
        else if (!s_connected) snprintf(out, cap, "等待 Mac 连接");
        else snprintf(out, cap, "已连接，等待选择书籍");
        return;
    }
    if (!s_text_ready) {
        snprintf(out, cap, "%s正在排版…", prefix);
        return;
    }
    if (!s_follow) {
        snprintf(out, cap, "%s正在读第 %u 页 · 点此回去", prefix, (unsigned)s_listen_page + 1);
        return;
    }
    snprintf(out, cap, "%s第 %u/%u 页 · %s %u/%u", prefix, (unsigned)s_listen_page + 1,
             (unsigned)s_listen_pages_cache, s_playing ? "正在朗读" : "已暂停",
             (unsigned)s_sentence + 1, (unsigned)s_chapter.count);
}

static void draw_status(uint8_t* fb) {
    char text[192];
    status_line(text, sizeof(text));
    bool tappable = reading_mode() && !s_follow;
    int px = tappable ? UI_PX_BTN : UI_PX_CAPTION;
    int width = reading_mode() ? status_rect().width : ui_content_width();
    fit_text(text, px, width - 2 * UI_PAD);
    if (tappable) {
        ui_draw_button(fb, status_rect(), text, false);
    } else {
        ui_text_vc(fb, UI_MARGIN, status_rect().y + status_rect().height / 2,
                   px, text, EPD_DRAW_ALIGN_LEFT, false);
    }
}

static const char* tool_label(int i) {
    switch (i) {
        case 0: return s_playing ? "暂停" : "播放";
        case 1: return "重绘";
        case 2: return "字号 −";
        case 3: return "字号 +";
        case 4: return "倍速 −";
        default: return "倍速 +";
    }
}

// 面板说明行只显示数字部分，乘号单独拼，和配套端的档位文案一致。
// The panel line shows only the number; the multiplier sign is appended to match companion labels.
static const char* rate_label(void) {
    static char text[8];
    if (!listen_payload_rate_text(s_listen_rate_x100, text, sizeof(text)))
        snprintf(text, sizeof(text), "1.0");
    return text;
}

// 浮层面板画在状态栏上方；整块先刷白，避免正文透色。
// The overlay panel sits above the status bar; wipe it first so body text cannot show through.
static void draw_toolbar(uint8_t* fb) {
    EpdRect panel = toolbar_panel();
    ui_clear_rect_fast(fb, (EpdRect){panel.x, panel.y - 16, panel.width, panel.height + 16});
    epd_fill_rect((EpdRect){panel.x, panel.y - 16, panel.width, 8}, UI_GRAY_LIGHT, fb);
    ui_hairline(fb, panel.y - 8, panel.x, panel.width, UI_GRAY_BLACK);

    char line[200];
    copy_str(line, sizeof(line), subtitle_text());
    fit_text(line, UI_PX_CAPTION, panel.width - 2 * UI_PAD);
    ui_text(fb, UI_MARGIN, panel.y + 8, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
    ui_text(fb, UI_MARGIN, panel.y + 42, UI_PX_CAPTION,
            "KEY1 上页 / KEY2 播放暂停 / KEY3 下页", EPD_DRAW_ALIGN_LEFT, false);
    snprintf(line, sizeof(line), "长按正文或点状态栏收起 · 字号 %d px · %s×", s_listen_px, rate_label());
    ui_text(fb, UI_MARGIN, panel.y + 76, UI_PX_CAPTION, line, EPD_DRAW_ALIGN_LEFT, false);
    for (int i = 0; i < tool_count(); ++i)
        ui_draw_button(fb, tool_rect(i), tool_label(i), false);
}

static void listen_render(app_ctx_t* ctx, uint8_t* fb) {
    (void)ctx;
    ui_clear_page(fb);
    if (reading_mode()) {
        draw_body(fb);
        draw_status(fb);
        if (s_toolbar) draw_toolbar(fb);
        draw_menu_handle(fb);
        return;
    }
    ui_draw_header(fb, "听书", subtitle_text());
    draw_body(fb);
    draw_status(fb);
    ui_draw_button(fb, play_rect(), s_playing ? "暂停" : "播放", false);
    ui_draw_button(fb, full_rect(), "重绘", false);
    draw_menu_handle(fb);
}

/* ---- 听书输入 / Listen input ---- */

static app_redraw_t tool_action(app_ctx_t* ctx, int id) {
    switch (id) {
        case 0:
            (void)read_pico_listen_send_control("toggle");
            return APP_REDRAW_NONE;
        case 1:
            // 收起工具条后整屏 GC16，清掉正文残影。
            // Close the toolbar and force a full GC16 to clear text ghosting.
            s_toolbar = false;
            return APP_REDRAW_FULL;
        case 2:
            return change_px(-4);
        case 3:
            return change_px(4);
        case 4:
            return change_rate(ctx, -1);
        default:
            return change_rate(ctx, 1);
    }
}

static app_redraw_t listen_gesture(app_ctx_t* ctx, const ui_gesture_event_t* ev) {
    if (ev->type == UI_GESTURE_LONG_PRESS) {
        if (reading_mode() && ui_rect_hit(body_rect(), ev->x0, ev->y0)) {
            s_toolbar = !s_toolbar;
            return APP_REDRAW_PAGE;
        }
        return APP_REDRAW_NONE;
    }
    if (ev->type == UI_GESTURE_TAP) {
        if (s_toolbar) {
            int id = tool_hit(ev->x, ev->y);
            if (id >= 0) return tool_action(ctx, id);
            // 点面板空白保持打开，点面板外收起并整页重绘。
            // Taps on blank panel space keep it open; taps outside close it and repaint the page.
            if (ui_rect_hit(toolbar_panel(), ev->x, ev->y)) return APP_REDRAW_NONE;
            s_toolbar = false;
            return APP_REDRAW_PAGE;
        }
        if (!reading_mode()) {
            if (ui_rect_hit(play_rect(), ev->x, ev->y)) {
                (void)read_pico_listen_send_control("toggle");
                return APP_REDRAW_NONE;
            }
            if (ui_rect_hit(full_rect(), ev->x, ev->y)) return APP_REDRAW_FULL;
        }
        if (reading_mode() && ui_rect_hit(status_rect(), ev->x, ev->y)) {
            if (!s_follow) return resume_follow(ctx);
            s_toolbar = true;
            return APP_REDRAW_PAGE;
        }
        if (reading_mode() && ui_rect_hit(body_rect(), ev->x, ev->y))
            return tap_body(ctx, ev->x, ev->y);
        return APP_REDRAW_NONE;
    }
    if (s_toolbar) return APP_REDRAW_NONE;
    if (ev->type == UI_GESTURE_SWIPE_L) return listen_turn_page(1);
    if (ev->type == UI_GESTURE_SWIPE_R) return listen_turn_page(-1);
    return APP_REDRAW_NONE;
}

/* ---- 生命周期与调度 / Lifecycle and dispatch ---- */

static void listen_reset(void) {
    book_layout_free();
    chapter_free(&s_chapter);
    chapter_free(&s_pending);
    s_pending_ready = false;
    s_listen_started = false;
    s_listen_error = ESP_OK;
    memset(&s_listen_status, 0, sizeof(s_listen_status));
    s_listen_page = s_sentence = 0;
    s_seen_layout_seq = 0;
    s_listen_rate_x100 = LISTEN_RATE_X100_DEFAULT;
    s_playing = s_follow = s_text_ready = s_connected = s_timeout = false;
    s_layout_failed = false;
    s_toolbar = false;
    s_listen_page_cache = 0;
    s_listen_pages_cache = 1;
    s_font_path[0] = 0;
    s_listen_area = (EpdRect){0};
    s_listen_poll_ms = 0;
}

static void canvas_enter(app_ctx_t* ctx) {
    if (!s_frame_lock) s_frame_lock = xSemaphoreCreateMutex();
    if (!s_listen_lock) s_listen_lock = xSemaphoreCreateMutex();
    s_frame_bytes = (size_t)epd_width() * (size_t)epd_height() / 2;
    if (!s_pages[0]) s_pages[0] = heap_caps_malloc(s_frame_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_scratch) s_scratch = heap_caps_malloc(s_frame_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);

    s_page_count = 1;
    s_current_page = 0;
    s_slideshow_s = 0;
    s_slideshow_last_ms = 0;
    s_frame_seq = s_seen_seq = 0;
    s_last_ms = 0;
    s_show_status = true;
    s_poll_ms = 0;
    s_retry_ms = 0;
    s_power_poll_ms = 0;
    s_last_present_ms = 0;
    s_held_seq = 0;
    // 省电档每次进页重新计时并落回默认档；进页本身算一次输入，所以起点是当前时刻。
    // Power save restarts its timer on every entry and falls back to the default gear; entering the
    // page is itself an input, so the clock starts now. ctx->now_ms is not yet refreshed here.
    s_last_activity_ms = esp_timer_get_time() / 1000;
    s_eco_on = false;
    ESP_LOGI(TAG, "canvas eco %llds", (long long)(eco_threshold_ms() / 1000));
    // 档位决定起始朝向；自动档先把传感器打开，等 6D 判定自己去换。
    // The gear picks the starting orientation; auto powers the sensor up and lets the 6D verdict turn it.
    s_gear = app_settings_canvas_orient();
    s_land = s_gear == APP_CANVAS_ORIENT_LANDSCAPE;
    orient_arm(ctx, s_gear == APP_CANVAS_ORIENT_AUTO);
    int saved_w = 0, saved_h = 0;
    const bool saved_ok = canvas_persist_frame_size(&saved_w, &saved_h);
    // 保存的帧只在朝向不矛盾时可恢复，否则按钮点了也显示不出来。
    // A saved frame is offered only when its orientation agrees, otherwise the button could not show it.
    s_has_saved_frame = saved_ok &&
        ((saved_w == READ_PICO_CANVAS_LANDSCAPE_WIDTH) == s_land);
    memset(&s_status, 0, sizeof(s_status));
    s_view = CANVAS_STATUS;
    s_scan_pending = false;
    clear_password();

    s_screen = SCREEN_MODE_CANVAS;
    s_image_pending = false;
    s_clock_payload_pending = false;
    s_board_active = false;
    s_board_day = -1;
    listen_reset();
    s_listen_px = app_settings_book_px();
    if (s_listen_px < LISTEN_PX_MIN || s_listen_px > LISTEN_PX_MAX) s_listen_px = 48;
    s_listen_line_spacing = app_settings_book_line_spacing();
    if (s_listen_line_spacing < LISTEN_LINE_MIN || s_listen_line_spacing > LISTEN_LINE_MAX)
        s_listen_line_spacing = LISTEN_LINE_DEFAULT;
    book_layout_set_line_spacing(s_listen_line_spacing);
    s_follow = true;

    // 只在开机后的首次进页恢复；之后从菜单进出仍先显示状态页。多页只恢复收到时带保留的那一页。
    // Restore only on the first entry after boot; later menu entries still start on the status view.
    // A multi-page set restores only the page that carried the retain header when received.
    if (!s_boot_restore_done) {
        s_boot_restore_done = true;
        const int width = s_land ? READ_PICO_CANVAS_LANDSCAPE_WIDTH : READ_PICO_CANVAS_WIDTH;
        const int height = s_land ? READ_PICO_CANVAS_LANDSCAPE_HEIGHT : READ_PICO_CANVAS_HEIGHT;
        if (s_pages[0] && s_has_saved_frame &&
            canvas_persist_load(s_pages[0], s_frame_bytes, width, height) == ESP_OK) {
            s_frame_land = s_land;
            s_frame_seq = s_seen_seq = 1;
            s_show_status = false;
            // 持久帧带着时钟几何时接着走时；旧帧没有几何就照旧不画时钟。
            // A persisted frame with clock geometry keeps ticking; an older frame without it
            // simply paints no clock, as before.
            read_pico_canvas_clock_t clock;
            if (s_land && canvas_persist_clock(&clock)) {
                adopt_clock_locked(&clock, true);
            }
            ESP_LOGI(TAG, "restored persisted frame");
        } else {
            s_has_saved_frame = false;
        }
    }

    start_preferred_service();
}

static void canvas_exit(app_ctx_t* ctx) {
    // 离页必回竖屏：本页是唯一横屏页，菜单、锁屏和其他页都按竖屏画。
    // Leaving means portrait: this is the only landscape page, and menus, the lock face and other pages draw portrait.
    orient_arm(ctx, false);
    s_gear = app_settings_canvas_orient();
    s_land = false;
    epd_set_rotation(EPD_ROT_INVERTED_PORTRAIT);
    // 离页必回落默认档：省电标志留在 read_pico_net 里，不复位下次进页会莫名又进省电。
    // Leaving always returns to the default gear: the flag lives in read_pico_net, and not resetting
    // it would put the next entry back into power save unasked.
    if (s_eco_on) {
        s_eco_on = false;
        (void)read_pico_net_set_power_save(false);
    }
    // 先停服务：画布停止会先停 HTTP、解绑听书路由，之后才能释放正文与版面。
    // Stop first: canvas stop tears down HTTP and detaches listen routes before text and layout are freed.
    read_pico_clock_detach_http();
    read_pico_canvas_stop();
    book_layout_free();
    // 其他页面沿用默认行距，不继承听书页的选择。
    // Other pages keep the default spacing and never inherit the listen page choice.
    book_layout_set_line_spacing(LISTEN_LINE_DEFAULT);
    chapter_free(&s_chapter);
    chapter_free(&s_pending);
    s_pending_ready = false;
    if (s_listen_lock) {
        vSemaphoreDelete(s_listen_lock);
        s_listen_lock = NULL;
    }
    if (s_frame_lock) {
        xSemaphoreTake(s_frame_lock, portMAX_DELAY);
        for (size_t i = 0; i < READ_PICO_CANVAS_MAX_PAGES; ++i) {
            free(s_pages[i]);
            s_pages[i] = NULL;
        }
        xSemaphoreGive(s_frame_lock);
        vSemaphoreDelete(s_frame_lock);
        s_frame_lock = NULL;
    } else {
        for (size_t i = 0; i < READ_PICO_CANVAS_MAX_PAGES; ++i) {
            free(s_pages[i]);
            s_pages[i] = NULL;
        }
    }
    free(s_scratch);
    s_scratch = NULL;
    s_page_count = 1;
    s_current_page = 0;
    s_slideshow_s = 0;
    s_slideshow_last_ms = 0;
    s_frame_seq = s_seen_seq = 0;
    s_show_status = true;
    s_has_saved_frame = false;
    s_configured = false;
    s_service_started = false;
    s_start_error = ESP_OK;
    s_view = CANVAS_STATUS;
    s_screen = SCREEN_MODE_CANVAS;
    s_image_pending = false;
    s_clock_payload_pending = false;
    s_board_active = false;
    s_board_day = -1;
    // 时钟随页离开：停走、丢掉几何、换回进页前的字体。
    // The clock leaves with the page: stop ticking, drop the geometry, restore the font.
    s_clock.pending = false;
    s_clock.settle = false;
    s_clock.ready = false;
    s_clock.present = false;
    s_clock.last_minute = -1;
    s_clock.last_day = -1;
    s_clock.font_resolved = false;
    clock_restore_font();
    listen_reset();
    clear_password();
    guard_draw_result(ctx->hl, update_display_white(ctx->hl));
}

// 卡失效后主循环马上回退字体并重绘；先清布局，下一轮按新字体重建。
// After media loss the loop falls back fonts and redraws; clear the layout and rebuild on the next tick.
static void canvas_media_lost(app_ctx_t* ctx) {
    (void)ctx;
    read_pico_clock_detach_http();
    book_layout_free();
    s_font_path[0] = 0;
    s_listen_page = 0;
    s_layout_failed = false;
    s_toolbar = false;
    update_page_cache();
}

/* ---- 轮询 / Polling ---- */

static bool status_changed(const read_pico_canvas_status_t* a, const read_pico_canvas_status_t* b) {
    return a->mode != b->mode || a->wifi_configured != b->wifi_configured ||
           a->network_ready != b->network_ready || a->mdns_started != b->mdns_started ||
           a->net_failed != b->net_failed ||
           a->frames != b->frames || a->failures != b->failures ||
           a->last_upload_ms != b->last_upload_ms || a->last_error != b->last_error ||
           strcmp(a->ssid, b->ssid) || strcmp(a->wifi_ssid, b->wifi_ssid) ||
           strcmp(a->ip, b->ip) || strcmp(a->url, b->url);
}

// 扫描放在独立一轮，先让“正在扫描”的提示上屏。
// Scan in a separate tick so the scanning notice is presented first.
static app_redraw_t provisioning_tick(app_ctx_t* ctx) {
    if (s_view != CANVAS_NETWORKS || !s_scan_pending || ctx->consumed) {
        return APP_REDRAW_NONE;
    }
    s_scan_pending = false;
    s_network_count = s_network_page = 0;
    esp_err_t err = read_pico_net_scan_wifi(s_networks, &s_network_count);
    if (err != ESP_OK) {
        s_network_count = 0;
        snprintf(s_message, sizeof(s_message), "扫描失败，请点重新扫描");
    } else if (!s_network_count) {
        snprintf(s_message, sizeof(s_message), "未发现网络，请靠近路由器后重扫");
    } else {
        s_message[0] = 0;
    }
    return APP_REDRAW_PAGE;
}

// 听书侧的周期刷新：跟进 state、重建字体、更新页脚。
// Periodic listen refresh: follow state, rebuild fonts, update the footer.
static app_redraw_t listen_tick_ui(app_ctx_t* ctx, app_redraw_t redraw) {
    if (!s_listen_started) return redraw;

    read_pico_listen_status_t next;
    read_pico_listen_get_status(&next);
    bool rate_changed = next.rate_x100 && next.rate_x100 != s_listen_rate_x100;
    if (rate_changed) s_listen_rate_x100 = next.rate_x100;
    bool network_changed = next.network_ready != s_listen_status.network_ready ||
                           strcmp(next.ip, s_listen_status.ip) != 0 ||
                           strcmp(next.url, s_listen_status.url) != 0 ||
                           strcmp(next.wifi_ssid, s_listen_status.wifi_ssid) != 0;
    s_listen_status = next;

    // 客户端布局消息：先应用到正文与设置，再把夹紧后的值回写组件记录。
    // Client layout message: apply to text and settings, then report the clamped values back to the component.
    if (next.layout_seq != s_seen_layout_seq) {
        s_seen_layout_seq = next.layout_seq;
        app_redraw_t applied = apply_client_layout(&next);
        if (applied != APP_REDRAW_NONE) redraw = applied;
        read_pico_listen_note_layout((uint8_t)s_listen_px, (uint8_t)s_listen_line_spacing);
    }

    // 字体路径变化或卡失效后重建；保留当前页起点。跟读页按全屏矩形重排。
    // Rebuild after a font path change or media loss, keeping the current page start; the reading layout uses the full-height rect.
    if (s_chapter.text && (!s_font_path[0] || strcmp(s_font_path, ttf_font_path()) != 0)) {
        size_t offset = book_layout_page_count() ? book_layout_page_start_offset(s_listen_page) : 0;
        bool ok = book_layout_build(s_chapter.text, s_chapter.text_len, reading_rect(), s_listen_px);
        copy_str(s_font_path, sizeof(s_font_path), ttf_font_path());
        if (ok) {
            s_listen_page = book_layout_page_for_offset(offset);
            s_layout_failed = false;
        } else {
            s_layout_failed = true;
        }
        update_page_cache();
        if (redraw == APP_REDRAW_NONE) redraw = APP_REDRAW_PAGE;
    }

    bool footer_changed = network_changed;
    if (s_listen_status.connected != s_connected) {
        s_connected = s_listen_status.connected;
        footer_changed = true;
    }
    if (s_listen_status.text_ready != s_text_ready) {
        s_text_ready = s_listen_status.text_ready;
        footer_changed = true;
    }
    bool timed_out = s_connected && s_listen_status.last_rx_ms > 0 &&
                     ctx->now_ms - s_listen_status.last_rx_ms > LISTEN_TIMEOUT_MS;
    if (timed_out != s_timeout) {
        s_timeout = timed_out;
        footer_changed = true;
    }

    if (s_text_ready && s_listen_status.sentences && s_listen_status.sentence < s_listen_status.sentences &&
        (s_listen_status.sentence != s_sentence || s_listen_status.playing != s_playing)) {
        app_redraw_t result = apply_state(ctx, s_listen_status.sentence, s_listen_status.playing,
                                          redraw == APP_REDRAW_NONE);
        if (result != APP_REDRAW_NONE) redraw = result;
    }

    // 外部倍速变化而工具条正开着时，只推浮层面板，避免整页闪屏。
    // When the rate changes externally while the toolbar is open, push only the panel instead of flashing the page.
    if (rate_changed && s_toolbar && redraw == APP_REDRAW_NONE)
        redraw = paint_area(ctx, toolbar_panel());

    if (redraw == APP_REDRAW_NONE && footer_changed && !s_toolbar) {
        if (!reading_mode()) return APP_REDRAW_PAGE;
        redraw = paint_area(ctx, status_rect());
    }
    return redraw;
}

// 朝向变化必须整屏 GC16 定稿，不走 DU：本页自己画好并推屏，再告诉主循环已刷。
// An orientation change must settle with a full GC16, never DU: paint and present here, then report done.
static app_redraw_t present_orientation_change(app_ctx_t* ctx) {
    const enum EpdRotation prev = enter_page_rotation();
    render(ctx, ctx->fb);
    leave_page_rotation(prev);
    guard_draw_result(ctx->hl, update_display_full(ctx->hl));
    return APP_REDRAW_DONE;
}

// 换向后按新的跟读矩形重排，保留当前朗读句（没有则用当前页首）。
// After a turn, re-lay out for the new reading rect, keeping the current sentence (or the page start).
static void relayout_after_orientation(void) {
    if (!s_chapter.text) return;
    size_t offset = book_layout_page_count() ? book_layout_page_start_offset(s_listen_page) : 0;
    size_t start = 0, end = 0;
    if (sentence_range(&start, &end)) offset = start;
    if (book_layout_build(s_chapter.text, s_chapter.text_len, reading_rect(), s_listen_px)) {
        s_listen_page = book_layout_page_for_offset(offset);
        s_layout_failed = false;
    } else {
        s_layout_failed = true;
        s_toolbar = false;
    }
    update_page_cache();
}

// 自动档：6D 判定稳定满 2 秒才换向，平躺（PZ/NZ）不参与。
// Auto gear: turn only after the 6D verdict holds for 2 s; flat faces (PZ/NZ) never take part.
static app_redraw_t orientation_tick(app_ctx_t* ctx) {
    if (s_gear != APP_CANVAS_ORIENT_AUTO || !s_sensor_armed || !ctx->acc) return APP_REDRAW_NONE;
    // 收帧与听书重排进行中不转，等本次呈现完成。
    // Do not turn while a frame is landing or listen text is being laid out; wait for that present.
    if (s_ingest || s_image_pending || s_pending_ready) {
        s_auto_seen = SC7A20H_ORIENT_UNKNOWN;
        return APP_REDRAW_NONE;
    }
    if (ctx->now_ms - s_auto_poll_ms < AUTO_ORIENT_POLL_MS) return APP_REDRAW_NONE;
    s_auto_poll_ms = ctx->now_ms;

    sc7a20h_aoi_src_t src;
    if (sc7a20h_aoi_read(ctx->acc, SC7A20H_AOI1, &src) != ESP_OK) return APP_REDRAW_NONE;
    sc7a20h_aoi_decode(read_pico_accel_map_aoi(src.src), &src);
    const sc7a20h_orient_t now = sc7a20h_orientation(&src);
    // SRC 读完即清，6D 又只在姿势切换瞬间锁存一次，所以 ia=0（UNKNOWN）是「没有新事件」，
    // 不是「放弃候选」：保留 s_auto_seen 与计时，等下一个真事件。
    // SRC clears on read and 6D latches only at a posture change, so ia=0 (UNKNOWN) means
    // "no new event" rather than "drop the candidate": keep s_auto_seen and its timer running.
    if (now == SC7A20H_ORIENT_UNKNOWN) return APP_REDRAW_NONE;
    bool known = false;
    const bool want_land = auto_wants_landscape(now, &known);
    if (!known || want_land == s_land) {
        // 平躺（PZ/NZ）或已经是对向：清掉候选，重新计时。
        // Flat faces (PZ/NZ) or already at the wanted orientation: clear the candidate and restart the timer.
        s_auto_seen = SC7A20H_ORIENT_UNKNOWN;
        s_auto_since_ms = ctx->now_ms;
        return APP_REDRAW_NONE;
    }
    if (now != s_auto_seen) {
        s_auto_seen = now;
        s_auto_since_ms = ctx->now_ms;
        return APP_REDRAW_NONE;
    }
    if (ctx->now_ms - s_auto_since_ms < AUTO_ORIENT_HOLD_MS) return APP_REDRAW_NONE;

    s_land = want_land;
    s_auto_seen = now;
    s_auto_since_ms = ctx->now_ms;
    // 屏上那张帧属于另一种朝向，换向后不能继续显示，退回状态页或重新排版。
    // The frame on screen belongs to the other orientation and cannot be shown after the turn.
    if (s_screen == SCREEN_MODE_CANVAS) {
        s_show_status = true;
        s_board_active = false;
        s_board_day = -1;
    }
    relayout_after_orientation();
    ESP_LOGI(TAG, "auto orientation -> %s", want_land ? "landscape" : "portrait");
    return present_orientation_change(ctx);
}

// 把档位写下去并整屏 GC16 重画；页内按钮与远程请求走同一条路。
// Commit the gear and repaint with a full GC16; the in-page button and a remote request share it.
static app_redraw_t apply_orientation(app_ctx_t* ctx, app_canvas_orient_t next) {
    s_gear = next;
    app_settings_set_canvas_orient(next);
    orient_arm(ctx, next == APP_CANVAS_ORIENT_AUTO);
    if (next != APP_CANVAS_ORIENT_AUTO) {
        const bool land = next == APP_CANVAS_ORIENT_LANDSCAPE;
        if (land != s_land) {
            s_land = land;
            // 屏上那张帧是另一种朝向的物理位图，换向后不能再显示，退回状态页。
            // The frame on screen is a physical bitmap of the other orientation, so the page falls back to the status view.
            s_show_status = true;
            s_board_active = false;
            s_board_day = -1;
        }
        relayout_after_orientation();
    }
    ESP_LOGI(TAG, "orientation gear -> %s", next == APP_CANVAS_ORIENT_AUTO ? "auto"
             : next == APP_CANVAS_ORIENT_LANDSCAPE ? "landscape" : "portrait");
    return present_orientation_change(ctx);
}

// 页内朝向三档循环：竖 → 横 → 自动，持久化后整屏 GC16 重画。
// Cycle the three in-page gears: portrait, landscape, auto; persist, then repaint with a full GC16.
static app_redraw_t cycle_orientation(app_ctx_t* ctx) {
    return apply_orientation(ctx, (app_canvas_orient_t)(((int)s_gear + 1) % 3));
}

// 省电档判定：插电、超阈值、且停在画布模式时才降档；其它一切情况立即回落。
// Power-save verdict: drop to max modem only when on mains, past the threshold and still on canvas;
// everything else falls back at once.
static void eco_tick(app_ctx_t* ctx) {
    const int64_t threshold = eco_threshold_ms();
    const pmu_snapshot_t* pmu = read_pico_pmu_get();
    const bool on_mains = pmu != NULL && (pmu->flags & PMU_STATUS_CHARGE_PIN_HIGH) != 0;
    const int64_t http_ms = (int64_t)s_http_activity_s * 1000;
    const int64_t last = s_last_activity_ms > http_ms ? s_last_activity_ms : http_ms;
    const bool want = on_mains && threshold > 0 && s_screen == SCREEN_MODE_CANVAS &&
        (ctx->now_ms < last || ctx->now_ms - last >= threshold);
    if (want == s_eco_on) return;
    s_eco_on = want;
    const esp_err_t err = read_pico_net_set_power_save(want);
    ESP_LOGI(TAG, "wifi ps %s (%s)", want ? "max_modem" : "min_modem", esp_err_to_name(err));
}

static app_redraw_t canvas_tick_impl(app_ctx_t* ctx) {
    // 远程请求的档位先应用；与页内按钮同档时什么都不做，避免白刷一次整屏。
    // Apply a remotely requested gear first; the same gear as now does nothing, sparing a full repaint.
    const int requested = s_gear_request;
    if (requested >= 0) {
        s_gear_request = -1;
        if ((app_canvas_orient_t)requested == s_gear) return APP_REDRAW_NONE;
        return apply_orientation(ctx, (app_canvas_orient_t)requested);
    }

    // 自动档先看朝向；换向时它自己刷完并结束本轮。
    // Auto gear checks the orientation first; a turn presents itself and ends this tick.
    const app_redraw_t turned = orientation_tick(ctx);
    if (turned != APP_REDRAW_NONE) return turned;

    // 触摸与按键都算用户活动；本轮的手势先把省电计时拉满，再判要不要降档。
    // Touch and keys count as user activity: a gesture refreshes the timer before the verdict.
    if (ctx->pressed || ctx->released || ctx->consumed) s_last_activity_ms = ctx->now_ms;
    eco_tick(ctx);

    // 充电态：低频、免帧、只读快照，页面自己的轮询不算用户活动。
    // Charge state: low rate, frame-free, snapshot only; a page poll is not user activity.
    if (s_power_poll_ms == 0 || ctx->now_ms - s_power_poll_ms >= CANVAS_POWER_POLL_MS) {
        s_power_poll_ms = ctx->now_ms;
        (void)read_pico_pmu_quick_refresh();
    }

    // 配网子视图先扫描；其余轮询让路。
    // The provisioning sub-view scans first; other polling yields.
    if (s_screen == SCREEN_MODE_CANVAS && s_view != CANVAS_STATUS) return provisioning_tick(ctx);

    if (s_service_started) read_pico_canvas_service_poll();
    if (s_listen_started && (s_listen_poll_ms == 0 || ctx->now_ms - s_listen_poll_ms >= LISTEN_POLL_MS)) {
        s_listen_poll_ms = ctx->now_ms;
        read_pico_listen_service_poll();
    }

    app_redraw_t redraw = APP_REDRAW_NONE;

    // 图片到达：自动切回画布并上屏；听书浮层收起，章节缓冲保留。
    // Image arrival: switch back to canvas and present; close the listen overlay but keep the chapter buffer.
    if (s_image_pending) {
        s_image_pending = false;
        if (s_screen != SCREEN_MODE_CANVAS) {
            s_screen = SCREEN_MODE_CANVAS;
            s_view = CANVAS_STATUS;
            s_toolbar = false;
            s_show_status = false;
        }
    }

    // 时钟快照到达：在横版画布下重画整板并整页刷新，其余状态只丢弃标志。
    // Clock snapshot arrival: repaint the whole board and full-refresh in landscape canvas;
    // otherwise drop the flag only.
    // 跨日：用最新快照重排整板，顶部日期与周几跟着换。
    // Day rollover: repaint the whole board from the latest snapshot so date and weekday follow.
    if (s_board_active && s_land && s_screen == SCREEN_MODE_CANVAS) {
        const int today = (int)((clock_now_unix() + CLOCK_TZ_OFFSET_SECONDS) / 86400);
        if (s_board_day >= 0 && today != s_board_day) s_clock_payload_pending = true;
    }
    if (s_clock_payload_pending) {
        s_clock_payload_pending = false;
        if (s_land && s_screen == SCREEN_MODE_CANVAS && render_clock_board_page()) {
            return APP_REDRAW_FULL;
        }
    }

    // 时钟先走：新帧的几何要在整页刷新之前采纳，这一帧才会带上正确的分钟。
    // The clock goes first: a new frame's geometry must be adopted before the page refresh so
    // that frame already carries the right minute.
    const app_redraw_t clock = clock_tick(ctx);
    if (clock != APP_REDRAW_NONE) return clock;

    unsigned seq = s_frame_seq;
    if (seq != s_seen_seq) {
        // 插电时限频，绝不丢帧：不推进 s_seen_seq，缓冲里永远是最新一帧。
        // On mains the push is rate-limited, never dropped: s_seen_seq stays put, so the buffer
        // still holds the newest frame.
        const pmu_snapshot_t* pmu = read_pico_pmu_get();
        const bool on_mains = pmu != NULL && (pmu->flags & PMU_STATUS_CHARGE_PIN_HIGH) != 0;
        if (charge_present_due(on_mains, ctx->now_ms, s_last_present_ms)) {
            s_seen_seq = seq;
            s_show_status = false;
            s_last_present_ms = ctx->now_ms;
            s_held_seq = 0;
            ESP_LOGI(TAG, "present frame %u decode=%lldms", seq, (long long)s_last_ms);
            return APP_REDRAW_FULL;
        }
        // 推迟上屏不结束本轮：状态页轮询与听书回切照走；日志每帧一条，避免每 tick 刷爆串口。
        // A deferred present must not end this tick: status polling and the listen hand-back still
        // run; one log line per held frame keeps the UART from flooding every tick.
        if (seq != s_held_seq) {
            s_held_seq = seq;
            ESP_LOGI(TAG, "hold frame %u (mains)", seq);
        }
    }

    // 自动翻页：画面可见且非状态视图、非听书模式下按间隔循环翻页。
    // Auto paging: rotate pages at the interval while the image is visible and neither status nor listen is on.
    const bool slideshow_visible = s_screen == SCREEN_MODE_CANVAS && s_view == CANVAS_STATUS &&
        !s_show_status && s_frame_seq && s_page_count > 1 && s_slideshow_s > 0 && s_frame_land == s_land;
    if (!slideshow_visible) {
        // 状态视图 / 听书 / 离页：暂停并重新计时。
        // Status view / listen / page exit: pause and restart the timer.
        s_slideshow_last_ms = 0;
    } else if (s_slideshow_last_ms == 0) {
        s_slideshow_last_ms = ctx->now_ms;
    } else if (ctx->now_ms - s_slideshow_last_ms >= (int64_t)s_slideshow_s * 1000) {
        // 与上屏分支同一套插电限频判定，不绕过。
        // Same mains rate limit as the present branch; never bypassed.
        const pmu_snapshot_t* pmu = read_pico_pmu_get();
        const bool on_mains = pmu != NULL && (pmu->flags & PMU_STATUS_CHARGE_PIN_HIGH) != 0;
        if (charge_present_due(on_mains, ctx->now_ms, s_last_present_ms)) {
            s_slideshow_last_ms = ctx->now_ms;
            s_last_present_ms = ctx->now_ms;
            s_current_page = (s_current_page + 1) % s_page_count;
            s_board_active = false;
            s_board_day = -1;
            ESP_LOGI(TAG, "slideshow page %u/%u", s_current_page + 1, s_page_count);
            return APP_REDRAW_FULL;
        }
        // 插电限频未到：不动计时，下一轮再试。
        // Mains rate limit not reached: keep the timer and retry next tick.
    }

    // 新章节排好版后自动切到听书；失败时保留上一章继续显示当前模式。
    // A laid-out chapter switches to listen; on failure the previous chapter stays on the current mode.
    if (s_pending_ready) {
        app_redraw_t adopted = listen_adopt_chapter();
        if (adopted != APP_REDRAW_NONE) redraw = adopted;
    }

    if (s_screen == SCREEN_MODE_CANVAS) {
        // 画布模式下播放端仍在推进已缓冲的章节时切回听书。
        // While showing canvas, a player that keeps advancing the buffered chapter brings listening back.
        read_pico_listen_status_t ls;
        read_pico_listen_get_status(&ls);
        if (s_chapter.text && ls.playing && ls.sentences &&
            (ls.sentence != s_sentence || !s_playing)) {
            s_screen = SCREEN_MODE_LISTEN;
            s_view = CANVAS_STATUS;
            s_show_status = false;
            if (redraw == APP_REDRAW_NONE) redraw = APP_REDRAW_PAGE;
        }
    }

    if (ctx->consumed) return redraw;

    // STA 本轮重连放弃后每 60 秒自动重跑一次。
    // After an STA retry round gives up, rerun it once every 60 s.
    if (s_service_started && s_mode == READ_PICO_NET_MODE_STA &&
        !s_status.network_ready && s_status.net_failed) {
        if (s_retry_ms == 0) {
            // 本轮只开始计时，不立刻重启。/ This tick only starts the clock; no restart yet.
            s_retry_ms = ctx->now_ms;
        } else if (ctx->now_ms - s_retry_ms >= CANVAS_NET_RETRY_MS) {
            s_retry_ms = 0;
            ESP_LOGI(TAG, "net retry sta");
            start_service(READ_PICO_NET_MODE_STA);
            read_pico_canvas_get_status(&s_status);
            return APP_REDRAW_PAGE;
        }
    } else if (s_status.network_ready) {
        // 联网成功清零。/ Clear the clock once the network is up.
        s_retry_ms = 0;
    }

    if (s_screen == SCREEN_MODE_LISTEN) {
        return listen_tick_ui(ctx, redraw);
    }

    // 联网就绪前按 250 ms 刷新状态，连上后回到 1 s。
    // Refresh status every 250 ms until the network is ready, then back to 1 s.
    int64_t poll_interval = s_status.network_ready ? CANVAS_POLL_MS : CANVAS_CONNECT_POLL_MS;
    if (ctx->now_ms - s_poll_ms < poll_interval) return redraw;
    s_poll_ms = ctx->now_ms;
    read_pico_canvas_status_t next;
    read_pico_canvas_get_status(&next);
    bool changed = status_changed(&s_status, &next);
    s_status = next;
    if (changed && s_show_status) return APP_REDRAW_PAGE;
    return redraw;
}

static app_redraw_t canvas_tick(app_ctx_t* ctx) {
    // 本轮的几何计算与绘制都按本页朝向做，返回前恢复竖屏。
    // This tick's geometry and painting follow the page orientation; portrait is restored before returning.
    const enum EpdRotation prev = enter_page_rotation();
    app_redraw_t redraw = canvas_tick_impl(ctx);
    leave_page_rotation(prev);
    return redraw;
}

/* ---- 设备端时钟 / Device-side clock ---- */

// 收下一帧的时钟几何；没有时钟头或竖版帧就清掉，回到 M16 的整页路径。
// Adopt one frame's clock geometry; a frame without the header, or a portrait frame, clears it
// and leaves the M16 whole-page path.
static void adopt_clock_locked(const read_pico_canvas_clock_t* clock, bool land) {
    if (clock == NULL || !land) {
        memset(&s_clock_rx, 0, sizeof(s_clock_rx));
        s_clock_adopt = true;
        return;
    }
    s_clock_rx.present = true;
    s_clock_rx.rect = (EpdRect){clock->x, clock->y, clock->width, clock->height};
    s_clock_rx.time_px = clock->time_px;
    s_clock_rx.date_px = clock->date_px;
    s_clock_rx.date_gap = clock->date_gap;
    s_clock_rx.utc = clock->utc;
    copy_str(s_clock_rx.font, sizeof(s_clock_rx.font), clock->font);
    s_clock_adopt = true;
}

// 由 1970-01-01 起的天数算公历年月日（Howard Hinnant 的历法换算）。
// Civil date from days since 1970-01-01 (Howard Hinnant's civil_from_days).
static void clock_civil_from_days(int64_t days, int* year, int* month, int* day) {
    const int64_t z = days + 719468;
    const int64_t era = (z >= 0 ? z : z - 146096) / 146097;
    const unsigned doe = (unsigned)(z - era * 146097);
    const unsigned yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    const int64_t base_year = (int64_t)yoe + era * 400;
    const unsigned doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    const unsigned mp = (5 * doy + 2) / 153;
    const unsigned day_of_month = doy - (153 * mp + 2) / 5 + 1;
    const unsigned month_of_year = mp < 10 ? mp + 3 : mp - 9;
    *year = (int)(base_year + (month_of_year <= 2));
    *month = (int)month_of_year;
    *day = (int)day_of_month;
}

// 当前 UTC 秒：基准秒加上从基准起走的毫秒。/ Current UTC second: the base plus elapsed milliseconds.
static uint32_t clock_now_unix(void) {
    const int64_t elapsed_ms = esp_timer_get_time() / 1000 - s_clock.base_ms;
    return s_clock.base_unix + (uint32_t)(elapsed_ms > 0 ? elapsed_ms / 1000 : 0);
}

// 看板字体度量：两种 role 都用当前无衬线字度量，role 只在绘制阶段换字体。
// Board font metrics: both roles measure with the current sans font; role only swaps fonts while painting.
static void board_metrics_measure(void* ctx, clock_font_role_t role, int em_px, const char* text,
                                  int* width, int* above, int* below) {
    (void)ctx;
    (void)role;
    const int px = ttf_pixel_height_for_em(em_px);
    const char* run = text != NULL ? text : "";
    if (width != NULL) *width = ttf_text_width_px(px, run);
    int a = 0, b = 0;
    ttf_measure_line_px(px, run, &a, &b);
    if (above != NULL) *above = a;
    if (below != NULL) *below = b;
}

// 找卡上名称（不含扩展名）含大小写不敏感 serif 的字体路径；没有返回 NULL。
// Find a card font whose name (without extension) contains case-insensitive serif; NULL if none.
static const char* find_serif_font_path(void) {
    const int count = ttf_font_scan();
    for (int i = 0; i < count; ++i) {
        const ttf_font_item_t* item = ttf_font_item(i);
        if (item == NULL) continue;
        char base[TTF_FONT_NAME_MAX];
        copy_str(base, sizeof(base), item->name);
        char* dot = strrchr(base, '.');
        if (dot != NULL) *dot = '\0';
        for (char* p = base; *p; ++p) {
            if (*p >= 'A' && *p <= 'Z') *p = (char)(*p - 'A' + 'a');
        }
        if (strstr(base, "serif") != NULL) return item->path;
    }
    return NULL;
}

// 按名称找卡上字体路径（去掉扩展名后不区分大小写比较）；只读扫描，不打开，没有返回 NULL。
// Find a card font path by name (extension stripped, case-insensitive); scan only, never opens, NULL if none.
static const char* find_font_path_by_name(const char* name) {
    if (name == NULL || name[0] == '\0') return NULL;
    char wanted[CLOCK_PAYLOAD_MAX_FONT];
    copy_str(wanted, sizeof(wanted), name);
    for (char* p = wanted; *p; ++p) {
        if (*p >= 'A' && *p <= 'Z') *p = (char)(*p - 'A' + 'a');
    }
    const int count = ttf_font_scan();
    for (int i = 0; i < count; ++i) {
        const ttf_font_item_t* item = ttf_font_item(i);
        if (item == NULL) continue;
        char base[TTF_FONT_NAME_MAX];
        copy_str(base, sizeof(base), item->name);
        char* dot = strrchr(base, '.');
        if (dot != NULL) *dot = '\0';
        for (char* p = base; *p; ++p) {
            if (*p >= 'A' && *p <= 'Z') *p = (char)(*p - 'A' + 'a');
        }
        if (strcmp(base, wanted) == 0) return item->path;
    }
    return NULL;
}

// 用最新快照把整板画进 s_pages[0]，绑定时钟几何；只做绘制，不做持久化。
// Paint the whole board into s_pages[0] from the latest snapshot and bind the clock geometry;
// paint only, never persist.
static bool render_clock_board_page(void) {
    if (!s_land) return false;
    clock_payload_t payload;
    if (!read_pico_clock_get(&payload)) return false;

    // 快照指定字体时先按名找到并打开，后续排版度量与整板绘制都用它。
    // A snapshot-named font is located and opened first so layout metrics and the whole board use it.
    const char* prev_path = ttf_font_path();
    char restore_path[TTF_FONT_PATH_MAX];
    copy_str(restore_path, sizeof(restore_path), prev_path);
    const char* active_path = restore_path;
    if (payload.font[0] != '\0') {
        const char* wanted = find_font_path_by_name(payload.font);
        if (wanted != NULL && strcmp(wanted, restore_path) != 0) {
            if (ttf_font_open(wanted) == ESP_OK) {
                active_path = wanted;
            } else {
                ESP_LOGW(TAG, "clock font %s open failed", payload.font);
            }
        } else if (wanted != NULL) {
            active_path = wanted;
        }
    }

    // 首份快照到达时基准可能还没校准；先用 payload.utc 对齐 RTC 再排日期。
    // The base may be uncalibrated on the first snapshot; align the RTC from payload.utc first.
    s_clock.utc = payload.utc;
    clock_read_base(payload.utc != 0);
    const uint32_t local = clock_now_unix() + CLOCK_TZ_OFFSET_SECONDS;
    const int64_t days = (int64_t)local / 86400;
    int year = 0, month = 0, day = 0;
    clock_civil_from_days(days, &year, &month, &day);
    int weekday = (int)((days + 4) % 7);
    if (weekday < 0) weekday += 7;

    clock_board_input_t in = {
        .year = (unsigned)year,
        .month = (unsigned)month,
        .day = (unsigned)day,
        .weekday = (unsigned)weekday,
        .hour = (unsigned)((local / 3600) % 24),
        .minute = (unsigned)((local / 60) % 60),
        .payload = &payload,
    };
    clock_metrics_t metrics = { .ctx = NULL, .measure = board_metrics_measure };
    static clock_draw_op_t ops[CLOCK_BOARD_LAYOUT_MAX_OPS];
    static char pool[CLOCK_BOARD_LAYOUT_POOL];
    size_t count = 0;
    clock_board_geom_t geom;
    if (clock_board_layout(&in, &metrics, ops, CLOCK_BOARD_LAYOUT_MAX_OPS, &count,
                           pool, sizeof(pool), &geom) != 0) {
        return false;
    }
    s_board_day = (int)days;

    if (!s_frame_lock) return false;
    if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) != pdTRUE) return false;
    if (!s_pages[0]) s_pages[0] = heap_caps_malloc(s_frame_bytes, PSRAM_CAPS);
    if (!s_pages[0]) {
        xSemaphoreGive(s_frame_lock);
        return false;
    }
    memset(s_pages[0], 0xFF, s_frame_bytes);

    const char* serif_path = find_serif_font_path();
    char sans_path[TTF_FONT_PATH_MAX];
    copy_str(sans_path, sizeof(sans_path), active_path);
    clock_board_fonts_t fonts = {
        .sans_path = sans_path,
        .serif_path = serif_path,
        .restore_path = restore_path,
    };
    // 绘制原语依赖全局旋转：按本页朝向进入，画完恢复。
    // Drawing primitives use the global rotation: enter this page's orientation and restore after.
    const enum EpdRotation prev = enter_page_rotation();
    const esp_err_t rendered = clock_board_render(ops, count, s_pages[0], &fonts);
    leave_page_rotation(prev);
    if (rendered != ESP_OK) {
        ESP_LOGW(TAG, "clock board render failed");
    }

    s_frame_land = true;
    s_page_count = 1;
    s_current_page = 0;
    s_slideshow_s = 0;
    s_slideshow_last_ms = 0;
    s_frame_seq++;
    s_show_status = false;
    s_board_active = true;
    read_pico_canvas_clock_t clock = {
        .x = geom.x,
        .y = geom.y,
        .width = geom.w,
        .height = geom.h,
        .time_px = geom.time_em,
        .date_px = 0,
        .date_gap = 0,
        .utc = payload.utc,
    };
    copy_str(clock.font, sizeof(clock.font), payload.font);
    adopt_clock_locked(&clock, true);
    xSemaphoreGive(s_frame_lock);
    ESP_LOGI(TAG, "clock board %dx%d ops=%u", geom.w, geom.h, (unsigned)count);
    return true;
}

// 把当前走时写回 PMU RTC，供断电后继续走时；写失败只记录，不改走时基准。
// Write the running time back to the PMU RTC so it survives power loss; a write failure
// only logs and never touches the time base.
static void clock_refresh_rtc(void) {
    // 先读一次，让随后写入的漂移日志拿到真实差值；读失败忽略，不影响写入。
    // Read once so the following write's drift log gets the real delta; a read failure is ignored.
    uint32_t rtc = 0;
    bool rtc_synced = false;
    (void)pmu_wall_clock(&rtc, &rtc_synced);
    if (pmu_wall_clock_set(clock_now_unix()) != ESP_OK) {
        ESP_LOGW(TAG, "clock rtc refresh failed");
    }
}

// 读一次 PMU 墙上时间当基准；allow_sync 时用本帧的客户端 UTC 校准 RTC。
// 校准过之后 RTC 自己走，配套端退出也不影响。
// Read the PMU wall clock once as the base; with allow_sync the frame's client UTC calibrates
// the RTC. After that the RTC runs on its own, so quitting the companion changes nothing.
static void clock_read_base(bool allow_sync) {
    uint32_t unix_sec = 0;
    bool synced = false;
    if (pmu_wall_clock(&unix_sec, &synced) != ESP_OK) synced = false;
    if (allow_sync && s_clock.utc != 0) {
        const int32_t drift = (int32_t)(s_clock.utc - unix_sec);
        if (!synced || drift > CLOCK_SYNC_TOLERANCE_SEC || drift < -CLOCK_SYNC_TOLERANCE_SEC) {
            if (pmu_wall_clock_set(s_clock.utc) == ESP_OK) {
                unix_sec = s_clock.utc;
                synced = true;
            }
        }
    }
    if (!synced && s_clock.synced) {
        // 已经在走时却读失败：保留旧基准，不让画面退回占位符。
        // Already ticking but the read failed: keep the old base instead of falling back to the placeholder.
        return;
    }
    s_clock.base_unix = synced ? unix_sec : 0;
    s_clock.base_ms = esp_timer_get_time() / 1000;
    s_clock.synced = synced;
    s_clock.ready = true;
}
// 时钟文字用配套端指定的板载字体；换过就等到离页再换回去。
// The clock text uses the on-board font the companion names; a swap is undone on leaving the page.
static void clock_resolve_font(void) {
    if (s_clock.font_resolved) return;
    s_clock.font_resolved = true;
    // 没请求字体：用当前阅读字体，算命中；报出实际字体名供发送端核对。
    // No font requested: the current reading font counts as a match, and its real name is
    // reported so the sender can compare.
    if (s_clock.font[0] == '\0') {
        copy_str(s_clock.font_used, sizeof(s_clock.font_used), ttf_font_display_name());
        s_clock.font_ok = true;
        return;
    }
    if (strcmp(ttf_font_display_name(), s_clock.font) == 0) {
        copy_str(s_clock.font_used, sizeof(s_clock.font_used), s_clock.font);
        s_clock.font_ok = true;
        return;
    }
    const int count = ttf_font_scan();
    for (int i = 0; i < count; ++i) {
        const ttf_font_item_t* item = ttf_font_item(i);
        if (item == NULL || strcmp(item->name, s_clock.font) != 0) continue;
        if (!s_clock.font_swapped) {
            copy_str(s_clock.previous_font, sizeof(s_clock.previous_font), ttf_font_path());
            s_clock.font_swapped = true;
        }
        if (ttf_font_open(item->path) != ESP_OK) {
            ESP_LOGW(TAG, "clock font %s open failed", s_clock.font);
            break;
        }
        // 换字成功即置借用：主循环的阅读字体在这里让路，直到离页换回。
        // A successful swap marks the borrow so the reading font yields until the page is left.
        ttf_font_borrow(true);
        copy_str(s_clock.font_used, sizeof(s_clock.font_used), s_clock.font);
        s_clock.font_ok = true;
        return;
    }
    // 卡上没有这个字体：回退当前字体，并把实际字体报到 /state，发送端因此能发现不一致。
    // The font is not on the card: fall back to the current font and report the real one through
    // /state, so the sender sees the mismatch.
    copy_str(s_clock.font_used, sizeof(s_clock.font_used), ttf_font_display_name());
    s_clock.font_ok = false;
    ESP_LOGW(TAG, "clock font %s not on card, keeping %s", s_clock.font, ttf_font_display_name());
}

// 换回进页前的字体；时钟字形不该改掉阅读页的选择。
// Restore the font that was open before entry; clock glyphs must not overwrite the reading choice.
static void clock_restore_font(void) {
    if (!s_clock.font_swapped) return;
    s_clock.font_swapped = false;
    if (s_clock.previous_font[0] == '\0' || ttf_font_path_is_builtin(s_clock.previous_font)) {
        (void)ttf_font_open_builtin();
    } else {
        (void)ttf_font_open(s_clock.previous_font);
    }
    // 已经换回原字体，借用到此结束。
    // The original font is back, so the borrow ends here.
    ttf_font_borrow(false);
    // 换回字体后旧的解析结果全部作废：放掉一次性门闩，下一拍重新解析；
    // 名字与命中标记一起清掉，/state 不许再报已经被换走的那款字体。
    // Restoring invalidates every earlier resolve: drop the one-shot latch so the next tick
    // resolves again, and clear the name and the match flag so /state never reports the font
    // that has just been swapped away.
    s_clock.font_resolved = false;
    s_clock.font_ok = false;
    s_clock.font_used[0] = '\0';
}

// 把时间与日期画进 fb 的矩形；未对时画占位符，不启动走时。
// Paint the time and date into the fb rectangle; an unsynced RTC paints placeholders only.
static void clock_paint(uint8_t* fb) {
    if (!s_clock.ready || !s_clock.present || fb == NULL) return;
    // 幂等自愈：记下来的字体已经不是当前真正在用的那个时（换回阅读字体、别的路径换字），
    // 画字前重新解析一次，不拿过期状态继续画。只有「记录与实际不一致」才触发；
    // 已按回退字体报过的情形两者一致，因此不会每拍扫卡。
    // Idempotent self-heal: when the recorded font is no longer the one actually in use (a
    // restored reading font, a swap from another path), resolve once before painting instead of
    // painting on stale state. Only a mismatch between record and reality triggers it, so a font
    // already reported as the fallback does not rescan on every paint.
    if (s_clock.font_used[0] == '\0'
        || strcmp(ttf_font_display_name(), s_clock.font_used) != 0) {
        s_clock.font_resolved = false;
        clock_resolve_font();
    }
    char time_text[16];
    char date_text[64];
    if (!s_clock.synced) {
        snprintf(time_text, sizeof(time_text), "--:--");
        snprintf(date_text, sizeof(date_text), "--");
    } else {
        const uint32_t local = clock_now_unix() + CLOCK_TZ_OFFSET_SECONDS;
        snprintf(time_text, sizeof(time_text), "%02d:%02d",
                 (int)((local / 3600) % 24), (int)((local / 60) % 60));
        const int64_t days = (int64_t)local / 86400;
        int year = 0, month = 0, day = 0;
        clock_civil_from_days(days, &year, &month, &day);
        static const char* const weekdays[] = {"日", "一", "二", "三", "四", "五", "六"};
        int weekday = (int)((days + 4) % 7);
        if (weekday < 0) weekday += 7;
        snprintf(date_text, sizeof(date_text), "%d 年 %d 月 %d 日 · 周%s",
                 year, month, day, weekdays[weekday]);
    }

    // 整块铺白再落字：DU 才会把上一分钟的数字擦干净。
    // Flood the rectangle white before the glyphs so DU erases the previous minute.
    epd_fill_rect(s_clock.rect, 0xff, fb);

    const int weight = ttf_get_weight();
    ttf_set_weight(CLOCK_TEXT_WEIGHT);
    // 协议里的 time_px / date_px 是 em 尺寸，这里换成 stb 的 pixel_height 再排版。
    // The protocol's time_px / date_px are em sizes; convert to stb pixel_height before laying out.
    const int time_stb = ttf_pixel_height_for_em(s_clock.time_px);
    // date_px=0 只画时间，不量日期字号。
    // date_px 0 paints time only, so the date size is never measured.
    const int date_stb = s_clock.date_px == 0 ? 0 : ttf_pixel_height_for_em(s_clock.date_px);
    // 时钟落字的实际字重与行高：设备偏细时先确认这里是不是预期值。
    // The clock's effective weight and row heights; check here first when the device looks thin.
    if (s_clock.date_px == 0) {
        ESP_LOGI(TAG, "clock text weight=%d time_stb=%d", ttf_get_weight(), time_stb);
    } else {
        ESP_LOGI(TAG, "clock text weight=%d time_stb=%d date_stb=%d", ttf_get_weight(), time_stb, date_stb);
    }
    int above = 0, below = 0;
    ttf_measure_line_px(time_stb, time_text, &above, &below);
    const int time_row = above + below;
    // 只画时间时按墨迹垂直居中；旧的两行模式仍按升部定位。
    // Time-only centers on the ink row; the legacy two-row mode still places from the ascender.
    int time_y = s_clock.rect.y + ttf_ascender_px(time_stb);
    if (s_clock.date_px == 0) {
        int offset = (s_clock.rect.height - time_row) / 2;
        if (offset < 0) offset = 0;
        time_y = s_clock.rect.y + offset + above;
    }
    ttf_draw_text_px(fb, s_clock.rect.x, time_y, time_stb, time_text, EPD_DRAW_ALIGN_LEFT, 0, 15);

    // date_px=0 只画时间：画完时间即收尾，不测量也不画日期。
    // date_px 0 paints time only: stop right after the time, with no date measure or row.
    if (s_clock.date_px == 0) {
        ttf_set_weight(weight);
        return;
    }

    ttf_measure_line_px(date_stb, date_text, &above, &below);
    const int date_row = above + below;
    const int bottom = s_clock.rect.y + s_clock.rect.height;
    // 日期行贴着矩形底往上挂：位置完全由配套端给的矩形与 date_gap 决定，
    // 不依赖本机字体升部，两侧字体度量不同也不会错位。
    // 这里的 date_gap 是「日期行底与矩形底的间距」，不是时间与日期之间的间距。
    // The date row hangs off the rectangle's bottom, positioned by the companion's rectangle and
    // date_gap alone; the local font's ascent no longer enters, so a metric mismatch cannot shift it.
    // date_gap here is the space between the date row's bottom and the rectangle's bottom, not the
    // space between the time and the date.
    int date_top = bottom - s_clock.date_gap - date_row;
    // 不许压到时间行：时间基线以下留 4 px。
    // Never ride up onto the time row: keep 4 px below the time baseline.
    const int floor_top = s_clock.rect.y + ttf_ascender_px(time_stb) + 4;
    if (date_top < floor_top) date_top = floor_top;
    // 字形行高与配套端量出的矩形略有差异时，日期行整行上移，不越出矩形。
    // When the glyph row is a few pixels taller than the companion's rectangle, the date row
    // shifts up instead of leaving the rectangle.
    if (date_top + date_row > bottom) date_top = bottom - date_row;
    // 日期行用灰阶而不是纯黑。
    // The date row is painted in grey rather than pure black.
    const int date_y = date_top + ttf_ascender_px(date_stb);
    ttf_draw_text_px(fb, s_clock.rect.x, date_y, date_stb, date_text, EPD_DRAW_ALIGN_LEFT,
                     CLOCK_DATE_SHADE, 15);
    ttf_set_weight(weight);
}

// 采纳一帧的几何：换字体、读基准、清掉上一帧的分钟与日序。
// Adopt one frame's geometry: resolve the font, read the base, forget the previous minute and day.
static void clock_adopt(void) {
    clock_geometry_t geometry;
    memset(&geometry, 0, sizeof(geometry));
    if (s_frame_lock != NULL &&
        xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(2000)) == pdTRUE) {
        geometry = s_clock_rx;
        s_clock_adopt = false;
        xSemaphoreGive(s_frame_lock);
    } else {
        s_clock_adopt = false;
    }

    s_clock.pending = false;
    s_clock.settle = false;
    s_clock.ready = false;
    s_clock.synced = false;
    s_clock.present = geometry.present;
    s_clock.rect = geometry.rect;
    s_clock.time_px = geometry.time_px;
    s_clock.date_px = geometry.date_px;
    s_clock.date_gap = geometry.date_gap;
    s_clock.utc = geometry.utc;
    copy_str(s_clock.font, sizeof(s_clock.font), geometry.font);
    s_clock.font_resolved = false;
    s_clock.font_ok = false;
    s_clock.font_used[0] = '\0';
    s_clock.last_minute = -1;
    s_clock.last_day = -1;
    if (!geometry.present) {
        clock_restore_font();
        return;
    }
    clock_resolve_font();
    clock_read_base(true);
}

// 走时入口：分钟变化只重画并推矩形；每 30 分钟与跳天改成定稿，顺带用 RTC 校正漂移。
// The ticking entry: a minute change repaints and pushes only the rectangle; every 30 minutes
// and at midnight it settles instead, trimming drift from the RTC on the way.
static app_redraw_t clock_tick(app_ctx_t* ctx) {
    if (s_clock_adopt) {
        clock_adopt();
        // 没有新帧在路上时（开机恢复的持久帧）当场补画一次，不等下一个分钟。
        // 有新区帧时交给整页刷新画，clock_paint 用的已经是采纳后的基准。
        // With no new frame in flight (a restored persisted frame) paint once right away instead
        // of waiting for the next minute; a new frame is painted by the full refresh, whose
        // clock_paint already uses the adopted base.
        if (s_frame_seq != s_seen_seq) return APP_REDRAW_NONE;
    }
    // 卡上新落盘的字体不等下一帧：重扫一次，并让本轮当作新的分钟推一次矩形，
    // 使时钟在同一分钟内就换成新字形。
    // A font that just landed does not wait for the next frame: rescan once and treat this
    // tick as a new minute so the rectangle is pushed again, switching the clock's glyphs
    // within the same minute.
    if (!s_clock.font_resolved && s_clock.present) {
        clock_resolve_font();
        s_clock.last_minute = -1;
    }
    if (!s_clock.ready || !s_clock.present) return APP_REDRAW_NONE;
    // 状态页、配网子视图、听书与竖版都不走时钟。
    // The status view, provisioning, listen mode and portrait never tick.
    if (s_screen != SCREEN_MODE_CANVAS || s_view != CANVAS_STATUS || s_show_status) {
        return APP_REDRAW_NONE;
    }
    if (!s_land || s_frame_land != s_land || !s_frame_seq) return APP_REDRAW_NONE;

    if (!s_clock.synced) {
        // 未对时：占位符只画一次，屏上保持静态，等下一次推送带来 UTC 再恢复。
        // Unsynced: paint the placeholder once and stay static until a push brings a UTC again.
        if (s_clock.last_minute >= 0) return APP_REDRAW_NONE;
        s_clock.last_minute = 0;
        s_clock.settle = false;
        render(ctx, ctx->fb);
        s_clock.pending = true;
        return APP_REDRAW_AREA;
    }

    const uint32_t local = clock_now_unix() + CLOCK_TZ_OFFSET_SECONDS;
    const int minute = (int)(local / 60);
    if (minute == s_clock.last_minute) return APP_REDRAW_NONE;
    const int day = (int)(local / 86400);
    const bool day_changed = s_clock.last_day >= 0 && day != s_clock.last_day;
    s_clock.last_minute = minute;
    s_clock.last_day = day;
    s_clock.settle = day_changed || (minute % CLOCK_SETTLE_MINUTES) == 0;
    if (s_clock.settle) clock_refresh_rtc();

    // 先按最新状态重画整帧，只把矩形推上屏；其它像素保持不变。
    // Repaint the whole frame with the latest state and push only the rectangle.
    render(ctx, ctx->fb);
    s_clock.pending = true;
    return APP_REDRAW_AREA;
}

// /state 的时钟字体：实际字体名 + 是否命中请求；未启用时钟时名字为空。
// The /state clock font: the real name plus whether the request was met; empty while no clock runs.
static void canvas_clock_font_state(const char** name, bool* matched, void* ctx) {
    (void)ctx;
    const bool active = s_clock.ready && s_clock.present;
    if (name != NULL) *name = active ? s_clock.font_used : "";
    if (matched != NULL) *matched = active && s_clock.font_ok;
}

// 时钟矩形的物理位置：横版逻辑矩形就是物理矩形，但推屏时已回到竖屏，
// 所以换成它在竖屏坐标里的对应位置（与听书段同一换算）。
// The clock rectangle's physical position: a landscape logical rect is already physical, but
// the push runs under portrait, so return its portrait-coordinate image.
static EpdRect clock_area_physical(void) {
    const EpdRect area = s_clock.rect;
    return (EpdRect){
        READ_PICO_CANVAS_LANDSCAPE_HEIGHT - 1 - (area.y + area.height - 1),
        area.x, area.height, area.width
    };
}

static void update_layout_state(unsigned* page_index, unsigned* page_count, void* ctx);
static void copy_str(char* dst, size_t cap, const char* src);
/* ---- 绘制与输入 / Painting and input ---- */

static void render(app_ctx_t* ctx, uint8_t* fb) {
    // 朝向只在本页绘制和推屏期间生效；画完就恢复，菜单与锁屏仍按竖屏画。
    // The orientation is live only while this page paints; it is restored afterwards so menus and the lock face stay portrait.
    const enum EpdRotation prev = enter_page_rotation();
    if (s_screen == SCREEN_MODE_LISTEN) listen_render(ctx, fb);
    else canvas_render(ctx, fb);
    leave_page_rotation(prev);
}

static app_redraw_t canvas_gesture_impl(app_ctx_t* ctx, const ui_gesture_event_t* ev) {
    if (s_screen == SCREEN_MODE_LISTEN) return listen_gesture(ctx, ev);
    if (s_view == CANVAS_STATUS) {
        if (ev->type == UI_GESTURE_SWIPE_L || ev->type == UI_GESTURE_SWIPE_R) {
            if (!s_frame_seq || s_page_count <= 1) return APP_REDRAW_NONE;
            int delta = ev->type == UI_GESTURE_SWIPE_L ? 1 : -1;
            if (!canvas_turn_page(delta)) return APP_REDRAW_NONE;
            s_show_status = false;
            return APP_REDRAW_FULL;
        }
        if (ev->type != UI_GESTURE_TAP) return APP_REDRAW_NONE;
        return status_action(ctx, status_hit(ev->x0, ev->y0), ev->x0, ev->y0);
    }
    if (ev->type != UI_GESTURE_TAP) return APP_REDRAW_NONE;
    if (s_view == CANVAS_NETWORKS) return network_action(network_hit(ev->x0, ev->y0));
    return password_action(ctx, password_hit(ev->x0, ev->y0));
}

static app_redraw_t canvas_gesture(app_ctx_t* ctx, const ui_gesture_event_t* ev) {
    // 报点是竖屏坐标，先换成本页朝向下的坐标与滑动方向。
    // Reports arrive in portrait coordinates; convert to this page's orientation and swipe direction.
    const enum EpdRotation prev = enter_page_rotation();
    const ui_gesture_event_t local = orient_gesture(ev);
    app_redraw_t redraw = canvas_gesture_impl(ctx, &local);
    leave_page_rotation(prev);
    return redraw;
}

// KEY1/KEY3 翻页；KEY2 在画面与状态间切换，长按交给菜单。听书模式改走听书按键。
// KEY1/KEY3 turn pages; KEY2 toggles image and status, and a hold opens the menu. Listen mode has its own keys.
static app_redraw_t canvas_key(app_ctx_t* ctx, int key) {
    (void)ctx;
    if (s_screen == SCREEN_MODE_LISTEN) {
        if (key == UI_KEY_1) return listen_turn_page(-1);
        if (key == UI_KEY_3) return listen_turn_page(1);
        if (key == UI_KEY_2) {
            (void)read_pico_listen_send_control("toggle");
            return APP_REDRAW_NONE;
        }
        return APP_REDRAW_NONE;
    }
    if (s_view != CANVAS_STATUS) {
        if (key == UI_KEY_1) {
            return_to_status();
            return APP_REDRAW_FULL;
        }
        return APP_REDRAW_NONE;
    }
    if (key == UI_KEY_2) {
        if (!s_frame_seq) return APP_REDRAW_NONE;
        s_show_status = !s_show_status;
        if (s_show_status) { s_board_active = false; s_board_day = -1; }
        return s_show_status ? APP_REDRAW_PAGE : APP_REDRAW_FULL;
    }
    if (key != UI_KEY_1 && key != UI_KEY_3) return APP_REDRAW_NONE;
    if (!s_frame_seq) return APP_REDRAW_NONE;
    int delta = key == UI_KEY_1 ? -1 : 1;
    if (!canvas_turn_page(delta)) {
        // 单页或到边界时把画面露出来即可。/ Single page or an edge just reveals the image.
        if (s_show_status) {
            s_show_status = false;
            return APP_REDRAW_FULL;
        }
        return APP_REDRAW_NONE;
    }
    s_show_status = false;
    return APP_REDRAW_FULL;
}

static app_redraw_t canvas_key_long(app_ctx_t* ctx, int key) {
    if (key != UI_KEY_2) return APP_REDRAW_NONE;
    // 打开系统菜单前先收起听书浮层，返回后整页重绘。
    // Close the listen overlay before opening the system menu; the return redraws the page.
    s_toolbar = false;
    ctx->request_menu = true;
    return APP_REDRAW_NONE;
}

// 时钟矩形的推屏：分钟走 DU，30 分钟与跳天走页模式定稿。
// The clock rectangle's push: DU for minutes, the page mode for the 30-minute and midnight settles.
static bool canvas_present(app_ctx_t* ctx, app_redraw_t redraw) {
    if (redraw != APP_REDRAW_AREA || !s_clock.pending) return false;
    s_clock.pending = false;
    const EpdRect area = clock_area_physical();
    const enum EpdDrawMode mode = s_clock.settle ? APP_PAGE_REFRESH_MODE : APP_DYNAMIC_REFRESH_MODE;
    s_clock.settle = false;
    guard_draw_result(
        ctx->hl, update_display_area_with(ctx->hl, &E0470_WAVEFORM, mode, area)
    );
    // 分钟刷新之后这一分钟不会再有别的刷屏：立刻下电，不占着 8 s 的 keepalive。
    // Nothing else refreshes until the next minute after a minute push, so drop the rails now
    // instead of holding the 8 s keepalive.
    display_rails_off_now();
    return true;
}

static EpdRect area_hint(app_ctx_t* ctx) {
    (void)ctx;
    // 时钟分钟：矩形就是本次要推的那一块（真正的推屏在 present 里按 DU 或定稿模式完成）。
    // The clock minute: the rectangle is the one block this push covers; present() does the
    // push itself with the DU or settle mode.
    if (s_clock.pending) return clock_area_physical();
    if (s_screen != SCREEN_MODE_LISTEN) return (EpdRect){0};
    EpdRect area = s_listen_area;
    if (!s_land) return area;
    // 横版的逻辑矩形就是物理矩形；主循环推屏时旋转已回到竖屏，
    // 所以这里换成它在竖屏坐标里的对应位置，_inverse_rotated_area 会再换回同一块物理区。
    // A landscape logical rect is already physical; the push runs under portrait, so return its
    // portrait-coordinate image; _inverse_rotated_area maps it back to the same physical band.
    return (EpdRect){READ_PICO_CANVAS_LANDSCAPE_HEIGHT - 1 - (area.y + area.height - 1), area.x,
                     area.height, area.width};
}

const app_desc_t app_canvas = {
    .title = "无线屏幕",
    .detail = "传图 / 看板 / 听书",
    .enter_full = true,
    .owns_keys = true,
    .blocks_idle_sleep = true,
    .on_enter = canvas_enter,
    .on_exit = canvas_exit,
    .on_media_lost = canvas_media_lost,
    .render = render,
    .on_tick = canvas_tick,
    .on_key = canvas_key,
    .on_key_long = canvas_key_long,
    .on_gesture = canvas_gesture,
    .present = canvas_present,
    .area_hint = area_hint,
};
