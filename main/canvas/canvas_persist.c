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

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_partition.h"
#include "esp_rom_crc.h"
#include "read_pico_canvas.h"

static const char* TAG = "canvas_persist";

#define CANVAS_PERSIST_SUBTYPE 0x40
#define CANVAS_PERSIST_HEADER_SIZE 24u
#define CANVAS_PERSIST_FORMAT_4BPP 1u
#define CANVAS_PERSIST_VERSION 1u
#define CANVAS_PERSIST_CHUNK 4096u
#define CANVAS_PERSIST_FRAME_BYTES ((size_t)READ_PICO_CANVAS_WIDTH * READ_PICO_CANVAS_HEIGHT / 2)

static const uint8_t s_magic[4] = {'R', 'P', 'C', 'F'};

static void put_u16(uint8_t* out, uint16_t value) {
    out[0] = (uint8_t)(value & 0xFF);
    out[1] = (uint8_t)(value >> 8);
}

static void put_u32(uint8_t* out, uint32_t value) {
    out[0] = (uint8_t)(value & 0xFF);
    out[1] = (uint8_t)((value >> 8) & 0xFF);
    out[2] = (uint8_t)((value >> 16) & 0xFF);
    out[3] = (uint8_t)((value >> 24) & 0xFF);
}

static uint16_t get_u16(const uint8_t* in) {
    return (uint16_t)(in[0] | ((uint16_t)in[1] << 8));
}

static uint32_t get_u32(const uint8_t* in) {
    return (uint32_t)in[0] | ((uint32_t)in[1] << 8) |
           ((uint32_t)in[2] << 16) | ((uint32_t)in[3] << 24);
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
    uint8_t header[CANVAS_PERSIST_HEADER_SIZE];
    if (esp_partition_read(part, 0, header, sizeof(header)) != ESP_OK) return false;
    // 与 load 相同的头校验，用来决定是否显示恢复入口；CRC 留给真正加载。
    // Same header contract as load, deciding whether to offer restore; the CRC check waits for the actual load.
    if (memcmp(header, s_magic, sizeof(s_magic)) != 0 ||
        get_u16(header + 4) != CANVAS_PERSIST_VERSION ||
        header[10] != CANVAS_PERSIST_FORMAT_4BPP) {
        return false;
    }
    const int w = (int)get_u16(header + 6);
    const int h = (int)get_u16(header + 8);
    // 帧长必须与宽高自洽，且是竖版或横版之一，否则当作没有保存。
    // The frame length must agree with the dimensions and be one of the two canvas sizes, else there is no saved frame.
    const bool portrait = w == READ_PICO_CANVAS_WIDTH && h == READ_PICO_CANVAS_HEIGHT;
    const bool landscape = w == READ_PICO_CANVAS_LANDSCAPE_WIDTH && h == READ_PICO_CANVAS_LANDSCAPE_HEIGHT;
    if (!portrait && !landscape) return false;
    if (get_u32(header + 12) != (uint32_t)((size_t)w * (size_t)h / 2)) return false;
    if (width) *width = w;
    if (height) *height = h;
    return true;
}

esp_err_t canvas_persist_save(const uint8_t* frame, size_t len, int width, int height) {
    if (!frame || width <= 0 || height <= 0 || len != (size_t)width * (size_t)height / 2) {
        return ESP_ERR_INVALID_ARG;
    }
    const esp_partition_t* part = canvas_partition();
    if (!part) return ESP_ERR_NOT_FOUND;
    if (CANVAS_PERSIST_HEADER_SIZE + len > part->size) return ESP_ERR_INVALID_SIZE;

    uint8_t header[CANVAS_PERSIST_HEADER_SIZE] = {0};
    memcpy(header, s_magic, sizeof(s_magic));
    put_u16(header + 4, CANVAS_PERSIST_VERSION);
    put_u16(header + 6, (uint16_t)width);
    put_u16(header + 8, (uint16_t)height);
    header[10] = CANVAS_PERSIST_FORMAT_4BPP;
    put_u32(header + 12, (uint32_t)len);
    put_u32(header + 16, esp_rom_crc32_le(0, frame, (uint32_t)len));

    const size_t erase_len = (CANVAS_PERSIST_HEADER_SIZE + len + CANVAS_PERSIST_CHUNK - 1) &
                             ~(size_t)(CANVAS_PERSIST_CHUNK - 1);
    esp_err_t err = esp_partition_erase_range(part, 0, erase_len);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "erase: %s", esp_err_to_name(err));
        return err;
    }
    err = esp_partition_write(part, 0, header, sizeof(header));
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
    if (CANVAS_PERSIST_HEADER_SIZE + len > part->size) return ESP_ERR_INVALID_SIZE;

    uint8_t header[CANVAS_PERSIST_HEADER_SIZE];
    esp_err_t err = esp_partition_read(part, 0, header, sizeof(header));
    if (err != ESP_OK) return err;
    if (memcmp(header, s_magic, sizeof(s_magic)) != 0 ||
        get_u16(header + 4) != CANVAS_PERSIST_VERSION ||
        get_u16(header + 6) != (uint16_t)width ||
        get_u16(header + 8) != (uint16_t)height ||
        header[10] != CANVAS_PERSIST_FORMAT_4BPP ||
        get_u32(header + 12) != (uint32_t)len) {
        return ESP_ERR_INVALID_STATE;
    }

    // 先只校验、不写 frame；校验通过后再读一遍落盘内容，失败时调用方的旧帧保持不变。
    // Verify first without touching frame; only a good CRC triggers the copy, so a failed
    // load leaves the caller's old frame untouched.
    uint8_t* stage = heap_caps_malloc(CANVAS_PERSIST_CHUNK, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!stage) return ESP_ERR_NO_MEM;

    uint32_t crc = 0;
    for (size_t offset = 0; offset < len; offset += CANVAS_PERSIST_CHUNK) {
        size_t chunk = len - offset < CANVAS_PERSIST_CHUNK ? len - offset : CANVAS_PERSIST_CHUNK;
        err = esp_partition_read(part, CANVAS_PERSIST_HEADER_SIZE + offset, stage, chunk);
        if (err != ESP_OK) {
            free(stage);
            return err;
        }
        crc = esp_rom_crc32_le(crc, stage, (uint32_t)chunk);
    }
    if (crc != get_u32(header + 16)) {
        free(stage);
        return ESP_ERR_INVALID_CRC;
    }

    for (size_t offset = 0; offset < len; offset += CANVAS_PERSIST_CHUNK) {
        size_t chunk = len - offset < CANVAS_PERSIST_CHUNK ? len - offset : CANVAS_PERSIST_CHUNK;
        err = esp_partition_read(part, CANVAS_PERSIST_HEADER_SIZE + offset, stage, chunk);
        if (err != ESP_OK) {
            free(stage);
            return err;
        }
        memcpy(frame + offset, stage, chunk);
    }
    free(stage);
    return ESP_OK;
}
