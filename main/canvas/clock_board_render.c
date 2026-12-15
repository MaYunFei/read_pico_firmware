/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：时钟看板绘制执行器。先画全部非文字操作（圆角矩形、线、空心圆角框、
 * 矢量天气图标），再按字体角色分组画文字；不排布局、不画 CLOCK 时间、不动态分配。
 *
 * English: Paint executor for the clock board. Paints all non-text ops first
 * (rounded rects, rules, outlined boxes, vector weather icons), then draws text
 * grouped by font role; no layout, no CLOCK time, no dynamic allocation.
 *
 * 冻结：CLOCK 操作跳过不画；只有调用方随后用 clock_paint() 画时间。
 * Frozen: CLOCK ops are skipped; only the caller paints time afterwards with clock_paint().
 */

#include "clock_board_render.h"

#include <math.h>
#include <stdio.h>

#include "epdiy.h"
#include "esp_log.h"
#include "ttf_font.h"

static const char* TAG = "clock_render";

/* ---- 取整与裁剪辅助 / Rounding and clipping helpers ---- */

static int round_to_int(float v) {
    return (int)(v < 0.0f ? v - 0.5f : v + 0.5f);
}

// epdiy 的 4bpp 取色：高半字节重复到两个像素，0..15 电平要乘 0x11。
// epdiy 4bpp color: the high nibble serves both pixels, so level 0..15 scales by 0x11.
static uint8_t epd_gray(uint8_t level) {
    return (uint8_t)((level & 0x0Fu) * 0x11u);
}

// 圆角矩形某一行左端的内缩量，半像素判定让胶囊两端收敛。
// Left inset of one row in a rounded rect; half-pixel tests round capsule ends.
static int rounded_inset(int dy, int h, int r) {
    if (r <= 0 || (dy >= r && dy < h - r)) return 0;
    const int ddy = dy < r ? dy : (h - 1 - dy);
    const int diameter = 2 * r;
    for (int x = 0; x < r; x++) {
        const int ax = 2 * (r - x) - 1;
        const int ay = 2 * (r - ddy) - 1;
        if (ax * ax + ay * ay <= diameter * diameter) return x;
    }
    return r;
}

/* ---- 形状 / Shapes ---- */

static void fill_round_rect(int x, int y, int w, int h, int r, uint8_t level, uint8_t* fb) {
    if (w <= 0 || h <= 0) return;
    const uint8_t color = epd_gray(level);
    const int max_r = (w < h ? w : h) / 2;
    if (r > max_r) r = max_r;
    if (r <= 0) {
        const EpdRect rect = { .x = x, .y = y, .width = w, .height = h };
        epd_fill_rect(rect, color, fb);
        return;
    }
    for (int dy = 0; dy < h; dy++) {
        const int inset = rounded_inset(dy, h, r);
        const int len = w - 2 * inset;
        if (len <= 0) continue;
        epd_draw_hline(x + inset, y + dy, len, color, fb);
    }
}

static void draw_round_box(int x, int y, int w, int h, int r, int lw, uint8_t level, uint8_t* fb) {
    if (w <= 0 || h <= 0) return;
    const uint8_t color = epd_gray(level);
    if (lw < 1) lw = 1;
    const int max_r = (w < h ? w : h) / 2;
    if (r > max_r) r = max_r;
    if (w <= 2 * lw || h <= 2 * lw) {
        fill_round_rect(x, y, w, h, r, level, fb);
        return;
    }
    const int inner_h = h - 2 * lw;
    const int inner_r = r - lw > 0 ? r - lw : 0;
    for (int dy = 0; dy < h; dy++) {
        const int outer_in = rounded_inset(dy, h, r);
        const int outer_len = w - 2 * outer_in;
        if (outer_len <= 0) continue;
        if (dy < lw || dy >= h - lw) {
            epd_draw_hline(x + outer_in, y + dy, outer_len, color, fb);
            continue;
        }
        const int inner_in = lw + rounded_inset(dy - lw, inner_h, inner_r);
        const int border = inner_in - outer_in;
        if (border <= 0) continue;
        epd_draw_hline(x + outer_in, y + dy, border, color, fb);
        epd_draw_hline(x + w - inner_in, y + dy, border, color, fb);
    }
}

/* ---- 矢量天气图标 / Vector weather icons ---- */

typedef struct {
    int x, y, w, h;  // 图标盒 / Icon box
    int thick;       // 线宽 / Stroke width
    int stamp;       // 落笔半径 / Stamp radius
    uint8_t level;   // 电平 / Gray level
    uint8_t* fb;     // 帧缓冲 / Framebuffer
} icon_ctx_t;

typedef struct {
    float cx, cy, r;  // 归一化圆心与半径 / Normalized center and radius
} icon_disc_t;

// 在图标盒内落一枚圆形笔触，越界部分按盒裁掉。
// Stamp one round brush mark inside the icon box, clipping to the box.
static void icon_stamp(const icon_ctx_t* c, int px, int py) {
    if (px < c->x) px = c->x;
    if (px > c->x + c->w - 1) px = c->x + c->w - 1;
    if (py < c->y) py = c->y;
    if (py > c->y + c->h - 1) py = c->y + c->h - 1;
    const int r = c->stamp;
    if (r <= 0) {
        epd_draw_pixel(px, py, c->level, c->fb);
        return;
    }
    int x0 = px - r, x1 = px + r;
    int y0 = py - r, y1 = py + r;
    if (x0 < c->x) x0 = c->x;
    if (x1 > c->x + c->w - 1) x1 = c->x + c->w - 1;
    if (y0 < c->y) y0 = c->y;
    if (y1 > c->y + c->h - 1) y1 = c->y + c->h - 1;
    for (int yy = y0; yy <= y1; yy++) {
        for (int xx = x0; xx <= x1; xx++) {
            const int dx = xx - px;
            const int dy = yy - py;
            if (dx * dx + dy * dy <= r * r) epd_draw_pixel(xx, yy, c->level, c->fb);
        }
    }
}

static int box_x(const icon_ctx_t* c, float nx) {
    return c->x + round_to_int(nx * (float)(c->w - 1));
}

static int box_y(const icon_ctx_t* c, float ny) {
    return c->y + round_to_int(ny * (float)(c->h - 1));
}

static void icon_line_px(const icon_ctx_t* c, int x0, int y0, int x1, int y1) {
    int dx = x1 - x0;
    if (dx < 0) dx = -dx;
    int dy = y1 - y0;
    if (dy < 0) dy = -dy;
    const int sx = x0 < x1 ? 1 : -1;
    const int sy = y0 < y1 ? 1 : -1;
    int err = dx - dy;
    for (;;) {
        icon_stamp(c, x0, y0);
        if (x0 == x1 && y0 == y1) break;
        const int e2 = 2 * err;
        if (e2 > -dy) {
            err -= dy;
            x0 += sx;
        }
        if (e2 < dx) {
            err += dx;
            y0 += sy;
        }
    }
}

static void icon_line_n(const icon_ctx_t* c, float nx0, float ny0, float nx1, float ny1) {
    icon_line_px(c, box_x(c, nx0), box_y(c, ny0), box_x(c, nx1), box_y(c, ny1));
}

// 圆周八分对称落笔。/ Stamp a circle outline via the eight-octant midpoint walk.
static void icon_ring_px(const icon_ctx_t* c, int cx, int cy, int r) {
    if (r <= 0) {
        icon_stamp(c, cx, cy);
        return;
    }
    int x = r, y = 0, err = 1 - r;
    while (x >= y) {
        const int ox[8] = { x, y, -y, -x, -x, -y, y, x };
        const int oy[8] = { y, x, x, y, -y, -x, -x, -y };
        for (int k = 0; k < 8; k++) icon_stamp(c, cx + ox[k], cy + oy[k]);
        y++;
        if (err < 0) {
            err += 2 * y + 1;
        } else {
            x--;
            err += 2 * (y - x) + 1;
        }
    }
}

// 太阳：圆轮廓 + 八条射线。/ Sun: disc outline plus eight rays.
static void icon_sun(const icon_ctx_t* c, float ncx, float ncy, float nr) {
    const int side = c->w < c->h ? c->w : c->h;
    const int cx = box_x(c, ncx);
    const int cy = box_y(c, ncy);
    icon_ring_px(c, cx, cy, round_to_int(nr * (float)(side - 1)));
    for (int i = 0; i < 8; i++) {
        const float ang = 0.78539816f * (float)i;
        const float ca = cosf(ang);
        const float sa = sinf(ang);
        const float r_in = nr * 1.5f;
        const float r_out = nr * 2.05f;
        icon_line_n(c, ncx + ca * r_in, ncy + sa * r_in, ncx + ca * r_out, ncy + sa * r_out);
    }
}

// 云：三瓣圆轮廓取并集外沿，底部以横线收口，全部只落线不填心。
// Cloud: union outline of three lobes closed by a flat base; strokes only, no solid fill.
static void icon_cloud(const icon_ctx_t* c, float top_frac, float height_frac) {
    const int bx = c->x;
    const int bw = c->w;
    const int by = c->y + round_to_int(top_frac * (float)(c->h - 1));
    const int bh = round_to_int(height_frac * (float)(c->h - 1));
    if (bw < 8 || bh < 8) return;
    // 纵横比换算：归一化坐标以高度为单位，圆在像素上才是圆的。
    // Aspect factor: normalized coords use height units so lobes stay round in pixels.
    const float xs = (float)(bw - 1) / (float)(bh - 1);
    const float margin = 1.6f * (float)c->thick / (float)(bh - 1);
    const icon_disc_t discs[3] = {
        { 0.28f * xs, 0.63f, 0.17f },
        { 0.50f * xs, 0.50f, 0.23f },
        { 0.72f * xs, 0.64f, 0.16f },
    };
    const float body_x0 = 0.26f * xs;
    const float body_x1 = 0.74f * xs;
    const float body_y0 = 0.55f;
    const float body_y1 = 0.82f;
    for (int i = 0; i < 3; i++) {
        const float r = discs[i].r;
        float dt = 1.0f / (r * (float)(bh - 1));
        if (dt > 0.15f) dt = 0.15f;
        for (float t = 0.0f; t < 6.2831853f; t += dt) {
            const float x = discs[i].cx + r * cosf(t);
            const float y = discs[i].cy + r * sinf(t);
            if (y >= 0.80f) continue;
            bool hidden = (x > body_x0 && x < body_x1 && y > body_y0 && y < body_y1);
            for (int j = 0; j < 3 && !hidden; j++) {
                if (j == i) continue;
                const float dx = x - discs[j].cx;
                const float dy = y - discs[j].cy;
                const float rr = discs[j].r - margin;
                if (rr > 0.0f && dx * dx + dy * dy < rr * rr) hidden = true;
            }
            if (hidden) continue;
            icon_stamp(c, bx + round_to_int(x / xs * (float)(bw - 1)),
                       by + round_to_int(y * (float)(bh - 1)));
        }
    }
    const int base_y = by + round_to_int(0.80f * (float)(bh - 1));
    icon_line_px(c, bx + round_to_int(0.28f * (float)(bw - 1)), base_y,
                 bx + round_to_int(0.72f * (float)(bw - 1)), base_y);
}

// 84×84 图标盒内的天气符号：0=未知、1=晴、2=多云、3=阴、4=雾、5=雨、6=雪、7=雷；其余 id 落到一条横线。
// Weather symbols in the 84×84 icon box: 0=unknown, 1=clear, 2=partlyCloudy, 3=cloudy, 4=fog, 5=rain, 6=snow, 7=thunder; other ids fall back to a single bar.
static void draw_icon(int x, int y, int w, int h, uint8_t id, uint8_t level, uint8_t* fb) {
    if (w < 8 || h < 8) return;
    icon_ctx_t c = { .x = x, .y = y, .w = w, .h = h, .level = epd_gray(level), .fb = fb };
    const int side = w < h ? w : h;
    c.thick = (int)((float)side * 0.06f);
    if (c.thick < 3) c.thick = 3;
    c.stamp = c.thick / 2;
    switch (id) {
    case 1: // clear：太阳 / sun
        icon_sun(&c, 0.50f, 0.50f, 0.20f);
        break;
    case 2: // partlyCloudy：左上太阳 + 右下云 / sun upper-left, cloud lower-right
        icon_sun(&c, 0.27f, 0.27f, 0.11f);
        icon_cloud(&c, 0.38f, 0.62f);
        break;
    case 3: // cloudy：一朵云 / one cloud
        icon_cloud(&c, 0.02f, 0.96f);
        break;
    case 4: // fog：三横线 / three bars
        icon_line_n(&c, 0.16f, 0.32f, 0.84f, 0.32f);
        icon_line_n(&c, 0.24f, 0.50f, 0.76f, 0.50f);
        icon_line_n(&c, 0.16f, 0.68f, 0.84f, 0.68f);
        break;
    case 5: // rain：云 + 三条斜雨线 / cloud plus three slanted rain strokes
        icon_cloud(&c, 0.00f, 0.64f);
        icon_line_n(&c, 0.34f, 0.74f, 0.28f, 0.94f);
        icon_line_n(&c, 0.52f, 0.74f, 0.46f, 0.94f);
        icon_line_n(&c, 0.70f, 0.74f, 0.64f, 0.94f);
        break;
    case 6: // snow：云 + 三个雪花十字 / cloud plus three snow crosses
        icon_cloud(&c, 0.00f, 0.64f);
        for (int i = 0; i < 3; i++) {
            const float nx = 0.30f + 0.20f * (float)i;
            const float ny = 0.84f;
            icon_line_n(&c, nx - 0.07f, ny, nx + 0.07f, ny);
            icon_line_n(&c, nx, ny - 0.07f, nx, ny + 0.07f);
        }
        break;
    case 7: // thunder：云 + 闪电折线 / cloud plus lightning polyline
        icon_cloud(&c, 0.00f, 0.62f);
        icon_line_n(&c, 0.56f, 0.66f, 0.44f, 0.82f);
        icon_line_n(&c, 0.44f, 0.82f, 0.58f, 0.82f);
        icon_line_n(&c, 0.58f, 0.82f, 0.46f, 0.97f);
        break;
    default: // unknown：0 与 8+ 一条横线 / single horizontal bar for 0 and 8+
        icon_line_n(&c, 0.18f, 0.50f, 0.82f, 0.50f);
        break;
    }
}

/* ---- 非文字操作 / Non-text ops ---- */

static void draw_shape_ops(const clock_draw_op_t* ops, size_t count, uint8_t* fb) {
    for (size_t i = 0; i < count; i++) {
        const clock_draw_op_t* op = &ops[i];
        switch (op->type) {
        case CLOCK_OP_RECT:
            fill_round_rect(op->x, op->y, op->w, op->h, op->radius, op->level, fb);
            break;
        case CLOCK_OP_RULE: {
            const EpdRect rect = { .x = op->x, .y = op->y, .width = op->w, .height = op->h };
            epd_fill_rect(rect, epd_gray(op->level), fb);
            break;
        }
        case CLOCK_OP_BOX:
            draw_round_box(op->x, op->y, op->w, op->h, op->radius, op->line_width, op->level, fb);
            break;
        case CLOCK_OP_ICON:
            draw_icon(op->x, op->y, op->w, op->h, op->icon, op->level, fb);
            break;
        default:
            // TEXT 交给文字阶段，CLOCK 跳过。/ TEXT is handled later; CLOCK is skipped.
            break;
        }
    }
}

/* ---- 文字 / Text ---- */

static bool op_is_text(const clock_draw_op_t* op) {
    return op->type == CLOCK_OP_TEXT && op->text != NULL && op->text[0] != '\0' && op->em_px > 0;
}

static bool any_text_with_role(const clock_draw_op_t* ops, size_t count, clock_font_role_t role) {
    for (size_t i = 0; i < count; i++) {
        if (op_is_text(&ops[i]) && ops[i].font == (uint8_t)role) return true;
    }
    return false;
}

static void draw_text_ops(const clock_draw_op_t* ops, size_t count, clock_font_role_t role,
                          uint8_t* fb) {
    for (size_t i = 0; i < count; i++) {
        const clock_draw_op_t* op = &ops[i];
        if (!op_is_text(op) || op->font != (uint8_t)role) continue;
        const int pixel_height = ttf_pixel_height_for_em(op->em_px);
        if (pixel_height <= 0) continue;
        ttf_set_weight(op->bold ? 700 : 400);
        ttf_draw_text_px(fb, op->x, op->y, pixel_height, op->text, EPD_DRAW_ALIGN_LEFT, op->level, 15);
    }
}

/* ---- 入口 / Entry ---- */

esp_err_t clock_board_render(const clock_draw_op_t* ops, size_t count, uint8_t* fb,
                             const clock_board_fonts_t* fonts) {
    if (fb == NULL) return ESP_ERR_INVALID_ARG;
    if (ops == NULL && count > 0) return ESP_ERR_INVALID_ARG;

    draw_shape_ops(ops, count, fb);

    const int prev_weight = ttf_get_weight();
    char prev_path[TTF_FONT_PATH_MAX];
    prev_path[0] = '\0';
    const char* live_path = ttf_font_path();
    if (live_path != NULL) snprintf(prev_path, sizeof(prev_path), "%s", live_path);
    const bool prev_builtin = ttf_font_is_builtin();

    const char* sans_path = fonts != NULL ? fonts->sans_path : NULL;
    const char* serif_path = fonts != NULL ? fonts->serif_path : NULL;
    const char* restore_path = fonts != NULL ? fonts->restore_path : NULL;

    if (sans_path != NULL && sans_path[0] != '\0') {
        if (ttf_font_open(sans_path) != ESP_OK) {
            ESP_LOGW(TAG, "sans font open failed, keeping current font");
        }
    }
    draw_text_ops(ops, count, CLOCK_FONT_SANS, fb);

    bool switched_serif = false;
    if (any_text_with_role(ops, count, CLOCK_FONT_SERIF)) {
        if (serif_path != NULL && serif_path[0] != '\0') {
            if (ttf_font_open(serif_path) == ESP_OK) {
                switched_serif = true;
            } else {
                // 衬线打不开就用当前无衬线字体画。
                // Serif failed to open, so draw with the active sans font.
                ESP_LOGW(TAG, "serif font open failed, falling back to sans");
            }
        }
        draw_text_ops(ops, count, CLOCK_FONT_SERIF, fb);
    }
    ttf_set_weight(prev_weight);

    if (restore_path != NULL && restore_path[0] != '\0') {
        if (ttf_font_open(restore_path) != ESP_OK) {
            ESP_LOGW(TAG, "restore font open failed");
        }
    } else if (switched_serif) {
        // 没有恢复路径时停在无衬线（若没配就用渲染前的字体）。
        // With no restore path, stay on sans (or the pre-render font when unset).
        if (sans_path != NULL && sans_path[0] != '\0') {
            if (ttf_font_open(sans_path) != ESP_OK) {
                ESP_LOGW(TAG, "sans re-open failed");
            }
        } else if (prev_builtin) {
            ttf_font_open_builtin();
        } else if (prev_path[0] != '\0') {
            if (ttf_font_open(prev_path) != ESP_OK) {
                ESP_LOGW(TAG, "restore font open failed");
            }
        }
    }

    return ESP_OK;
}
