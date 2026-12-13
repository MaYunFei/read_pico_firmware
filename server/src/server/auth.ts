/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：HTTP 入口的口令校验：设了口令就只认 Basic（用户名固定 readpico），没设口令只放行回环地址。
 * 这里只判定放行与否，不发响应、不打日志、不读配置以外的东西。
 *
 * English: The HTTP entry point's password check: with a password set only Basic passes (user name
 * fixed to readpico); without one only loopback addresses do. It decides pass or fail only — no
 * responses, no logging, no state beyond the options it is given.
 *
 * 冻结：没设口令时默认只放行「真正的本机直连」——回环地址且不带任何反代头。
 *   唯一例外是显式打开 READPICO_TRUST_LAN=1：此时额外放行私有网段（10/8、172.16/12、
 *   192.168/16、169.254/16）的直连请求，但仍然拒绝任何带反代头的请求；设了口令则口令优先、
 *   开关无效。放开的理由：用户 2026-12-13 要求在家里局域网内免输口令，之后再收回。
 *   收回方式：从容器环境里删掉 READPICO_TRUST_LAN 这一行并重启，行为立刻回到默认。
 *
 * Frozen: without a password the default stays "a direct local request only" — loopback and no
 *   proxy header. The single exception is an explicit READPICO_TRUST_LAN=1, which additionally
 *   lets private-range direct connections through (10/8, 172.16/12, 192.168/16, 169.254/16) while
 *   still refusing anything carrying a proxy header; with a password set, the password wins and the
 *   switch does nothing. Reason for the exception: the user asked on 2026-12-13 for password-free
 *   access on the home LAN, to be taken back later. To take it back, drop the READPICO_TRUST_LAN
 *   line from the container environment and restart.
 */

import { timingSafeEqual } from "node:crypto";

/// 401 响应要带的质询头取值。/ The challenge value a 401 response must carry.
export const WWW_AUTHENTICATE = 'Basic realm="Read Pico"';

/// Basic 的用户名，对外固定。/ The Basic user name, fixed in the protocol.
const BASIC_USER = "readpico";

/// 没设口令时放行的回环地址，就这三种写法。
/// The loopback spellings allowed while no password is set, and no others.
const LOOPBACK_ADDRESSES: readonly string[] = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];

/// 反代头：出现任一个就说明请求不是本机直连，没设口令时一律拒绝。
/// Proxy headers: any one of them means the request is not a direct local connection, and without
/// a password it is refused.
const PROXY_HEADERS: readonly string[] = ["x-forwarded-for", "forwarded", "cf-connecting-ip", "x-real-ip"];

/// 口令校验的开关。/ The switches the password check needs.
export interface AuthOptions {
  /// 口令；null 表示没设。/ The password; null when none is set.
  password: string | null;
  /// 没口令时是否放行回环地址。/ Whether loopback passes while no password is set.
  trustLocalhost: boolean;
  /// 没口令时是否放行私有网段（`READPICO_TRUST_LAN=1`）。设了口令时无效。
  /// Whether private-range callers pass while no password is set (`READPICO_TRUST_LAN=1`).
  /// Has no effect once a password is set.
  trustLan: boolean;
}

/// 从环境读 `READPICO_PASSWORD`；空白或未设都算没设口令。
/// Reads `READPICO_PASSWORD`; blank or absent both mean no password.
export function authFromEnv(env: NodeJS.ProcessEnv): AuthOptions {
  const raw = env.READPICO_PASSWORD;
  // 只有全空白才算没设；中间带空格的真正口令原样保留。
  // Only an all-blank value means unset; a real password with spaces is kept verbatim.
  const password = raw === undefined || raw.trim() === "" ? null : raw;
  return { password, trustLocalhost: password === null, trustLan: flagOn(env.READPICO_TRUST_LAN) };
}

// 只有 "1" / "true" 算打开，忽略大小写与首尾空白；其余（含未设）都是关。
// Only "1" / "true" mean on, ignoring case and surrounding blanks; everything else, unset included,
// is off.
function flagOn(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

/// 返回 true 表示放行。/ Returns true when the request may pass.
export function checkAuth(
  options: AuthOptions,
  headers: Record<string, string | undefined>,
  remoteAddress: string | undefined,
): boolean {
  if (options.password !== null) return checkBasic(options.password, headers);
  // 带反代头 = 经隧道/反代转来，socket 地址是 127.0.0.1 也不代表是本机；开关也不放宽这条。
  // A proxy header means a tunnel or reverse proxy, so a 127.0.0.1 socket is not a local caller;
  // the switch does not loosen this either.
  if (hasProxyHeader(headers)) return false;
  if (options.trustLocalhost && isLoopback(remoteAddress)) return true;
  return options.trustLan && isPrivate(remoteAddress);
}

// 头名不区分大小写，注入的测试头可能是 Authorization 也可能是 authorization。
// Header names are case-insensitive; an injected test header may be either spelling.
function headerValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

// `Authorization: Basic <base64>` 的完整比对：用户名与口令都在同一个常量时间比较里。
// The whole `Authorization: Basic <base64>` comparison, user name and password in one constant
// time check.
function checkBasic(password: string, headers: Record<string, string | undefined>): boolean {
  const raw = headerValue(headers, "authorization");
  if (raw === undefined) return false;
  const match = /^basic[ \t]+(\S+)$/i.exec(raw.trim());
  if (match === null) return false;
  const decoded = decodeBase64(match[1]!);
  if (decoded === null) return false;
  return constantTimeEqual(decoded, `${BASIC_USER}:${password}`);
}

// Node 的 base64 解码会吞掉非法字符，回写比对一次，免得垃圾串被当成合法凭据。
// Node's base64 decoding swallows invalid characters; comparing the re-encoding once keeps junk
// from passing as a credential.
function decodeBase64(value: string): string | null {
  const buffer = Buffer.from(value, "base64");
  const reencoded = buffer.toString("base64").replace(/=+$/, "");
  if (reencoded !== value.replace(/=+$/, "")) return null;
  return buffer.toString("utf8");
}

// 常量时间比较：长度不同也按较长的一方补齐后跑完，只把长度相等折进结果。
// Constant time comparison: unequal lengths are still padded to the longer side and compared to
// the end, with the length equality folded into the result only.
function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  const size = Math.max(leftBytes.length, rightBytes.length, 1);
  const paddedLeft = Buffer.alloc(size);
  const paddedRight = Buffer.alloc(size);
  leftBytes.copy(paddedLeft);
  rightBytes.copy(paddedRight);
  const equal = timingSafeEqual(paddedLeft, paddedRight);
  return equal && leftBytes.length === rightBytes.length;
}

// 反代头的存在本身就够拒绝：值是什么不影响判定，头名不区分大小写。
// The mere presence of a proxy header refuses; the value does not matter and names ignore case.
function hasProxyHeader(headers: Record<string, string | undefined>): boolean {
  return PROXY_HEADERS.some((name) => headerValue(headers, name) !== undefined);
}

// 只认卡片列出的三种回环写法；带 zone id 或方括号的先归一化再说。
// Only the three listed loopback spellings pass; zone ids and brackets are normalized first.
function isLoopback(remoteAddress: string | undefined): boolean {
  if (remoteAddress === undefined) return false;
  let address = remoteAddress.trim().toLowerCase();
  const zone = address.indexOf("%");
  if (zone >= 0) address = address.slice(0, zone);
  if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
  return LOOPBACK_ADDRESSES.includes(address);
}

// 私有网段：IPv4 的 10/8、172.16/12、192.168/16、169.254/16，加 IPv6 的 ULA 与链路本地。
// Private ranges: IPv4 10/8, 172.16/12, 192.168/16, 169.254/16 plus IPv6 ULA and link-local.
// 0.0.0.0、公网地址与空值都不算；`::ffff:` 前缀先剥掉再判。
// 0.0.0.0, public addresses and empty values never count; a `::ffff:` prefix is stripped first.
function isPrivate(remoteAddress: string | undefined): boolean {
  const address = normalizeAddress(remoteAddress);
  if (address === null) return false;
  if (isPrivateIpv4(address)) return true;
  if (!address.includes(":")) return false;
  return address.startsWith("fc") || address.startsWith("fd") || address.startsWith("fe80");
}

// 去掉 zone id、方括号与 IPv4 映射前缀，统一成小写再判。
// Drop the zone id, brackets and the IPv4-mapped prefix, lowercase, then decide.
function normalizeAddress(remoteAddress: string | undefined): string | null {
  if (remoteAddress === undefined) return null;
  let address = remoteAddress.trim().toLowerCase();
  const zone = address.indexOf("%");
  if (zone >= 0) address = address.slice(0, zone);
  if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
  const mapped = "::ffff:";
  if (address.startsWith(mapped)) address = address.slice(mapped.length);
  return address === "" ? null : address;
}

// 点分四段都在 0–255 之内，再按前缀判私有段。
// Four dotted octets within 0–255, then the private prefixes.
function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const value = Number(part);
    if (value > 255) return false;
    octets.push(value);
  }
  const first = octets[0]!;
  const second = octets[1]!;
  if (first === 10) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  if (first === 192 && second === 168) return true;
  if (first === 169 && second === 254) return true;
  return false;
}
