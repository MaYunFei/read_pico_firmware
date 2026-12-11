/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布帧持久化实现。分区表里的 `canvas` 数据分区只由本文件使用；
 * 帧按原样保存，恢复时直接 memcpy 回 framebuffer，不需要重新解码或抖动。
 * 帧头带宽高，竖版与横版共用同一套格式。
 *
 * English: Canvas frame persistence. The `canvas` data partition in the partition
 * table is used only here. Frames are stored verbatim and restored with a memcpy,
 * so no decode or dither is needed after a reboot.
 *
 * 冻结：只写 canvas 分区；不写 FAT/NVS；校验失败绝不把半帧交给调用方。
 * Frozen: Writes only the canvas partition; never FAT/NVS; a failed check never hands a partial frame back.
 */

#include "canvas_persist.h"

#include <string.h>

#include "canvas_persist_header.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_partition.h"
#include "esp_rom_crc.h"
#include "read_pico_canvas.h"

static const char* TAG = "canvas_persist";

#define CANVAS_PERSIST_SUBTYPE 0x40
#define CANVAS_PERSIST_CHUNK 4096u
#define CANVAS_PERSIST_FRAME_BYTES ((size_t)READ_PICO_CANVAS_WIDTH * READ_PICO_CANVAS_HEIGHT / 2)

// 帧头布局在 canvas_persist_header.h 里，宿主测试也能编；这里只负责闪存与自洽校验。
// The header layout lives in canvas_persist_header.h so the host tests can compile it; this
// file owns flash access and the consistency checks.
static bool header_size_ok(const canvas_persist_header_t* header) {
    if (header->width <= 0 || header->height <= 0) return false;
    if (header->format != CANVAS_PERSIST_FORMAT_4BPP) return false;
    // 帧长必须与宽高自洽，且是竖版或横版之一。/ The length must match the size and be one of the two canvas sizes.
    const bool portrait = header->width == READ_PICO_CANVAS_WIDTH &&
                          header->height == READ_PICO_CANVAS_HEIGHT;
    const bool landscape = header->width == READ_PICO_CANVAS_LANDSCAPE_WIDTH &&
                           header->height == READ_PICO_CANVAS_LANDSCAPE_HEIGHT;
    if (!portrait && !landscape) return false;
    return header->length == (uint32_t)((size_t)header->width * (size_t)header->height / 2);
}

// 读帧头并解出来；分区太小时返回 false。/ Read and decode the header; false when the partition is too small.
static bool read_header(const esp_partition_t* part, canvas_persist_header_t* header) {
    if (part == NULL || part->size < CANVAS_PERSIST_HEADER_SIZE) return false;
    uint8_t raw[CANVAS_PERSIST_HEADER_SIZE];
    // 分区从 0 读满 v2 头；v1 帧也能读，多读的字节只是帧数据。
    // Read a full v2 header from offset 0; a v1 frame reads fine too, the extra bytes are frame data.
    if (esp_partition_read(part, 0, raw, sizeof(raw)) != ESP_OK) return false;
    return canvas_persist_header_unpack(raw, sizeof(raw), header);
}

static const esp_partition_t* canvas_partition(void) {
    return esp_partition_find_first(ESP_PARTITION_TYPE_DATA,
                                    (esp_partition_subtype_t)CANVAS_PERSIST_SUBTYPE, "canvas");
}

bool canvas_persist_available(void) {
    const esp_partition_t* part = canvas_partition();
    return part != NULL && part->size >= CANVAS_PERSIST_HEADER_SIZE + CANVAS_PERSIST_FRAME_BYTES;
}

bool canvas_persist_has_frame(void) {
    int width = 0, height = 0;
    return canvas_persist_frame_size(&width, &height);
}

bool canvas_persist_frame_size(int* width, int* height) {
    const esp_partition_t* part = canvas_partition();
    if (!part || CANVAS_PERSIST_HEADER_SIZE + CANVAS_PERSIST_FRAME_BYTES > part->size) return false;
    canvas_persist_header_t header;
    // 与 load 相同的头校验，用来决定是否显示恢复入口；CRC 留给真正加载。
    // Same header contract as load, deciding whether to offer restore; the CRC check waits for the actual load.
    if (!read_header(part, &header) || !header_size_ok(&header)) return false;
    if (width) *width = header.width;
    if (height) *height = header.height;
    return true;
}

bool canvas_persist_clock(read_pico_canvas_clock_t* clock) {
    if (clock == NULL) return false;
    const esp_partition_t* part = canvas_partition();
    if (!part) return false;
    canvas_persist_header_t header;
    if (!read_header(part, &header) || !header_size_ok(&header)) return false;
    if (!header.clock_valid) return false;
    if (header.clock_width <= 0 || header.clock_height <= 0) return false;
    if (header.time_px <= 0 || header.date_px <= 0 || header.date_gap < 0) return false;
    memset(clock, 0, sizeof(*clock));
    clock->x = header.clock_x;
    clock->y = header.clock_y;
    clock->width = header.clock_width;
    clock->height = header.clock_height;
    clock->time_px = header.time_px;
    clock->date_px = header.date_px;
    clock->date_gap = header.date_gap;
    // 持久帧不存客户端 UTC：重启后只信 RTC。/ A persisted frame keeps no client UTC; only the RTC is trusted after a reboot.
    clock->utc = 0;
    memcpy(clock->font, header.font, sizeof(clock->font) < sizeof(header.font) ? sizeof(clock->font) : sizeof(header.font));
    clock->font[READ_PICO_CANVAS_FONT_MAX - 1] = '\0';
    return true;
}

esp_err_t canvas_persist_save(
    const uint8_t* frame, size_t len, int width, int height,
    const read_pico_canvas_clock_t* clock
) {
    if (!frame || width <= 0 || height <= 0 || len != (size_t)width * (size_t)height / 2) {
        return ESP_ERR_INVALID_ARG;
    }
    const esp_partition_t* part = canvas_partition();
    if (!part) return ESP_ERR_NOT_FOUND;
    if (CANVAS_PERSIST_HEADER_SIZE + len > part->size) return ESP_ERR_INVALID_SIZE;

    canvas_persist_header_t header = {
        .version = CANVAS_PERSIST_VERSION,
        .width = width,
        .height = height,
        .format = CANVAS_PERSIST_FORMAT_4BPP,
        .length = (uint32_t)len,
        .crc = esp_rom_crc32_le(0, frame, (uint32_t)len),
        .clock_valid = clock != NULL,
    };
    if (clock != NULL) {
        header.clock_x = clock->x;
        header.clock_y = clock->y;
        header.clock_width = clock->width;
        header.clock_height = clock->height;
        header.time_px = clock->time_px;
        header.date_px = clock->date_px;
        header.date_gap = clock->date_gap;
        memcpy(header.font, clock->font, sizeof(header.font));
        header.font[sizeof(header.font) - 1] = '\0';
    }
    uint8_t raw[CANVAS_PERSIST_HEADER_SIZE];
    if (canvas_persist_header_pack(&header, raw, sizeof(raw)) != sizeof(raw)) {
        return ESP_ERR_INVALID_ARG;
    }

    const size_t erase_len = (CANVAS_PERSIST_HEADER_SIZE + len + CANVAS_PERSIST_CHUNK - 1) &
                             ~(size_t)(CANVAS_PERSIST_CHUNK - 1);
    esp_err_t err = esp_partition_erase_range(part, 0, erase_len);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "erase: %s", esp_err_to_name(err));
        return err;
    }
    err = esp_partition_write(part, 0, raw, sizeof(raw));
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "header write: %s", esp_err_to_name(err));
        return err;
    }
    // 闪存操作期间缓存关闭，先把 PSRAM 帧搬到内部 RAM 暂存，避免逐 32 字节拷贝。
    // Flash operations disable the cache; stage PSRAM chunks in internal RAM instead of
    // letting the driver copy 32 bytes at a time.
    uint8_t* stage = heap_caps_malloc(CANVAS_PERSIST_CHUNK, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    for (size_t offset = 0; offset < len; offset += CANVAS_PERSIST_CHUNK) {
        size_t chunk = len - offset < CANVAS_PERSIST_CHUNK ? len - offset : CANVAS_PERSIST_CHUNK;
        const void* source = frame + offset;
        if (stage) {
            memcpy(stage, frame + offset, chunk);
            source = stage;
        }
        err = esp_partition_write(part, CANVAS_PERSIST_HEADER_SIZE + offset, source, chunk);
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "frame write at %u: %s", (unsigned)offset, esp_err_to_name(err));
            free(stage);
            return err;
        }
    }
    free(stage);
    return ESP_OK;
}

esp_err_t canvas_persist_load(uint8_t* frame, size_t len, int width, int height) {
    if (!frame || width <= 0 || height <= 0 || len != (size_t)width * (size_t)height / 2) {
        return ESP_ERR_INVALID_ARG;
    }
    const esp_partition_t* part = canvas_partition();
    if (!part) return ESP_ERR_NOT_FOUND;
    if (CANVAS_PERSIST_HEADER_V1_SIZE + len > part->size) return ESP_ERR_INVALID_SIZE;

    canvas_persist_header_t header;
    if (!read_header(part, &header)) return ESP_ERR_INVALID_STATE;
    if (header.width != width || header.height != height ||
        header.format != CANVAS_PERSIST_FORMAT_4BPP || header.length != (uint32_t)len) {
        return ESP_ERR_INVALID_STATE;
    }
    // v1 帧的帧数据从 24 起，v2 从 68 起；按版本取偏移，旧帧照旧能读。
    // A v1 frame's data starts at 24 and a v2 frame's at 68; the version picks the offset, so an
    // older frame still loads.
    const size_t header_len = canvas_persist_header_len(header.version);
    esp_err_t err = ESP_OK;

    // 先只校验、不写 frame；校验通过后再读一遍落盘内容，失败时调用方的旧帧保持不变。
    // Verify first without touching frame; only a good CRC triggers the copy, so a failed
    // load leaves the caller's old frame untouched.
    uint8_t* stage = heap_caps_malloc(CANVAS_PERSIST_CHUNK, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!stage) return ESP_ERR_NO_MEM;

    uint32_t crc = 0;
    for (size_t offset = 0; offset < len; offset += CANVAS_PERSIST_CHUNK) {
        size_t chunk = len - offset < CANVAS_PERSIST_CHUNK ? len - offset : CANVAS_PERSIST_CHUNK;
        err = esp_partition_read(part, header_len + offset, stage, chunk);
        if (err != ESP_OK) {
            free(stage);
            return err;
        }
        crc = esp_rom_crc32_le(crc, stage, (uint32_t)chunk);
    }
    if (crc != header.crc) {
        free(stage);
        return ESP_ERR_INVALID_CRC;
    }

    for (size_t offset = 0; offset < len; offset += CANVAS_PERSIST_CHUNK) {
        size_t chunk = len - offset < CANVAS_PERSIST_CHUNK ? len - offset : CANVAS_PERSIST_CHUNK;
        err = esp_partition_read(part, header_len + offset, stage, chunk);
        if (err != ESP_OK) {
            free(stage);
            return err;
        }
        memcpy(frame + offset, stage, chunk);
    }
    free(stage);
    return ESP_OK;
}
