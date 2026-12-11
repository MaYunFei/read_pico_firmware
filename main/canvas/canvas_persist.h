/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布帧持久化。把最后一次请求保留的 4bpp 物理帧连同设备端时钟几何写进
 * 专用 canvas 分区，重启后整帧读回。带魔数、尺寸与 CRC 校验，损坏时当作没有保存；
 * 升级前写入的 v1 帧没有时钟几何，按「设备不画时钟」处理。
 *
 * English: Canvas frame persistence. Writes the last retained 4bpp physical frame plus
 * the device-clock geometry into the dedicated canvas partition and reads it back after a
 * reboot. Magic, dimensions and CRC guard against partial writes; a v1 frame written before
 * the upgrade carries no clock geometry and loads as "the device paints no clock".
 *
 * 冻结：只读写 canvas 分区；不碰 NVS、FAT 或书库；失败不影响当前显示。
 * Frozen: Only the canvas partition; never NVS, FAT or books; failures never affect the live frame.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"
#include "read_pico_canvas.h"

#ifdef __cplusplus
extern "C" {
#endif

/// 分区存在且尺寸足够；不读写闪存。/ Whether the partition is present and large enough; no flash I/O.
bool canvas_persist_available(void);

/// 分区里有结构完整的保存帧；只校验帧头，不校验 CRC、不读整帧。
/// 竖版与横版两种帧尺寸都算有效。
/// Whether a structurally complete saved frame exists; checks the header only, not the CRC or the frame.
/// Both portrait and landscape frame sizes count as valid.
bool canvas_persist_has_frame(void);

/// 读出保存帧的宽高（仅看帧头）；无有效帧头时返回 false 且不改动输出。
/// 恢复时用它决定该用例版还是横版恢复。
/// Read the saved frame's width and height from the header alone; returns false and leaves
/// the outputs alone when the header is absent or invalid. Restore uses it to pick the orientation.
bool canvas_persist_frame_size(int* width, int* height);

/// 写入整帧（物理 4bpp，len 必须与 width×height/2 一致），`clock` 为空表示这一帧没有
/// 设备端时钟。会先擦除再写，失败可能留下半帧。
/// Store a full frame (physical 4bpp; len must equal width×height/2); a NULL `clock` means the
/// frame carries no device clock. Erases first; a failure can leave a partial frame that the
/// next load rejects.
esp_err_t canvas_persist_save(
    const uint8_t* frame, size_t len, int width, int height,
    const read_pico_canvas_clock_t* clock
);

/// 读出保存帧的时钟几何；无分区、无帧、旧版本帧或帧里没有几何都返回 false。
/// 恢复时用它接着走时；返回 false 时设备按「不画时钟」处理。
/// Read the saved frame's clock geometry. False for a missing partition, no frame, an older
/// frame or a frame without geometry; on false the device paints no clock.
bool canvas_persist_clock(read_pico_canvas_clock_t* clock);

/// 读回并校验整帧；无分区、无有效帧或校验失败返回错误且不改动 frame。
/// Read and verify a frame. Missing partition, absent frame or a failed check returns
/// an error without touching frame.
esp_err_t canvas_persist_load(uint8_t* frame, size_t len, int width, int height);

#ifdef __cplusplus
}
#endif
