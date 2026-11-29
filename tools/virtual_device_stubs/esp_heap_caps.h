/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：虚拟设备的堆适配。宿主上 PSRAM 与内部 RAM 都退化为 malloc。
 *
 * English: Heap adapter for the virtual device. On the host both PSRAM and
 * internal RAM fall back to malloc.
 *
 * 冻结：仅供虚拟设备用 / Frozen: virtual device only.
 */
#pragma once

#include <stdlib.h>

#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2

static inline void* heap_caps_malloc(size_t n, int caps) { (void)caps; return malloc(n); }
static inline void* heap_caps_calloc(size_t n, size_t s, int caps) { (void)caps; return calloc(n, s); }
static inline void* heap_caps_realloc(void* p, size_t n, int caps) { (void)caps; return realloc(p, n); }
