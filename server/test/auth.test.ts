/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：`checkAuth` / `authFromEnv` 的宿主测试。断言的核心是分支顺序：有口令只认 Basic（开关不参与）、
 * 带反代头一律拒绝、默认只放行回环、`trustLan` 打开才额外放行私有网段，公网与 0.0.0.0 永不放过。
 *
 * English: Host tests for `checkAuth` / `authFromEnv`. The point is branch order: a set password
 * means Basic only (the switch does not take part), any proxy header refuses, the default passes
 * loopback only, and `trustLan` adds private ranges — public addresses and 0.0.0.0 never pass.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { authFromEnv, checkAuth, type AuthOptions } from "../src/server/auth.js";

// 三种典型配置：默认（开关关）、开关开、设了口令。
// The three typical configurations: default (switch off), switch on, and a set password.
const NO_PASSWORD: AuthOptions = { password: null, trustLocalhost: true, trustLan: false };
const NO_PASSWORD_TRUST_LAN: AuthOptions = { password: null, trustLocalhost: true, trustLan: true };
const WITH_PASSWORD: AuthOptions = { password: "s3cret", trustLocalhost: false, trustLan: true };

// 正确的 Basic 头，用户名固定 readpico。
// A correct Basic header, user name fixed to readpico.
function basic(password: string): Record<string, string> {
  const encoded = Buffer.from(`readpico:${password}`, "utf8").toString("base64");
  return { authorization: `Basic ${encoded}` };
}

const NO_HEADERS: Record<string, string> = {};

test("默认：私有地址拒绝，回环放行（回归）", () => {
  assert.equal(checkAuth(NO_PASSWORD, NO_HEADERS, "192.168.66.9"), false);
  assert.equal(checkAuth(NO_PASSWORD, NO_HEADERS, "127.0.0.1"), true);
});

test("开关打开：私有网段的直连放行，公网拒绝", () => {
  for (const address of ["192.168.66.9", "10.1.2.3", "172.20.0.5", "::ffff:192.168.1.5"]) {
    assert.equal(checkAuth(NO_PASSWORD_TRUST_LAN, NO_HEADERS, address), true, address);
  }
  for (const address of ["8.8.8.8", "203.0.113.7"]) {
    assert.equal(checkAuth(NO_PASSWORD_TRUST_LAN, NO_HEADERS, address), false, address);
  }
});

test("开关打开也不放宽反代头：带任何一个反代头都拒绝", () => {
  for (const header of ["x-forwarded-for", "forwarded", "cf-connecting-ip", "x-real-ip"]) {
    assert.equal(
      checkAuth(NO_PASSWORD_TRUST_LAN, { [header]: "203.0.113.7" }, "192.168.66.9"),
      false,
      header,
    );
  }
});

test("有口令时口令优先：开关不参与", () => {
  assert.equal(checkAuth(WITH_PASSWORD, NO_HEADERS, "192.168.66.9"), false);
  assert.equal(checkAuth(WITH_PASSWORD, basic("s3cret"), "192.168.66.9"), true);
  assert.equal(checkAuth(WITH_PASSWORD, basic("wrong"), "192.168.66.9"), false);
});

test("authFromEnv 读 READPICO_TRUST_LAN：只有 1 / true 为真", () => {
  for (const value of ["1", "TRUE", " 1 "]) {
    assert.equal(authFromEnv({ READPICO_TRUST_LAN: value }).trustLan, true, JSON.stringify(value));
  }
  for (const value of ["", "0", undefined]) {
    assert.equal(
      authFromEnv(value === undefined ? {} : { READPICO_TRUST_LAN: value }).trustLan,
      false,
      JSON.stringify(value),
    );
  }
});

test("边界：私有段的两端与近似值", () => {
  // 172.16/12 的两端在内，172.15 / 172.32 在外。
  // Both ends of 172.16/12 pass; 172.15 and 172.32 do not.
  for (const address of ["172.16.0.1", "172.31.255.254", "169.254.1.1", "[fd00::1]", "fe80::1"]) {
    assert.equal(checkAuth(NO_PASSWORD_TRUST_LAN, NO_HEADERS, address), true, address);
  }
  for (const address of ["1.1.1.1", "8.8.4.4", "0.0.0.0", "", undefined, "10.example.com"]) {
    assert.equal(checkAuth(NO_PASSWORD_TRUST_LAN, NO_HEADERS, address), false, String(address));
  }
});
