/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：进程入口：读环境与配置、建服务、listen、起调度器，收到 SIGINT/SIGTERM 时停调度器再关服务。
 * 只做装配与日志，不含路由与业务判定（那些在 routes.ts 与 app/ 里）。
 *
 * English: The process entry: read the environment and the config, build the service, listen, start
 * the scheduler, and on SIGINT/SIGTERM stop the scheduler then close the server. Wiring and logging
 * only; routes and business decisions live in routes.ts and app/.
 *
 * 冻结：环境变量只有 `READPICO_CONFIG` / `READPICO_PORT` / `READPICO_PASSWORD` / `READPICO_FONT`
 * 四个（字体那项由渲染层自己读），不在此自行扩展。
 * Frozen: The environment holds just `READPICO_CONFIG`, `READPICO_PORT`, `READPICO_PASSWORD` (and
 * `READPICO_FONT`, read by the render layer itself); nothing is extended here.
 */

import type { FastifyInstance } from "fastify";

import { loadConfig } from "../app/config.js";
import type { AuthOptions } from "./auth.js";
import { authFromEnv } from "./auth.js";
import { buildApp } from "./routes.js";

/// 没有 `READPICO_PORT` 时用的端口。/ The port used when `READPICO_PORT` is absent.
const DEFAULT_PORT = 8080;
/// 没有 `READPICO_CONFIG` 时用的配置文件路径。/ The config path used when `READPICO_CONFIG` is absent.
const DEFAULT_CONFIG_PATH = "./data/config.json";
/// 监听全部地址：内网用，不区分网卡。/ Listens on every address, for the LAN, whatever the NIC.
const LISTEN_HOST = "0.0.0.0";

// 端口只接受 1..65535 的整数；写错就直接启动失败，别带着怪端口跑。
// The port must be an integer in 1..65535; a typo fails the boot instead of running on a bad port.
function portFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env.READPICO_PORT?.trim();
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`READPICO_PORT=${raw} 不是 1..65535 的整数 / is not an integer in 1..65535`);
  }
  return port;
}

// 启动日志里的 auth 标签：有口令 = basic；没口令但放行了局域网 = lan；只放行本机 = localhost-only。
// The auth label in the startup line: basic with a password, lan when the private range passes
// without one, localhost-only when nothing else does.
function authLabel(auth: AuthOptions): string {
  if (auth.password !== null) return "basic";
  return auth.trustLan ? "lan" : "localhost-only";
}

async function main(): Promise<void> {
  const env = process.env;
  const configPath = env.READPICO_CONFIG?.trim() || DEFAULT_CONFIG_PATH;
  const port = portFromEnv(env);
  const auth = authFromEnv(env);

  // 启动日志要点出设备与节奏，所以入口自己也读一遍配置；buildApp 内部再读一次，
  // 两次都是启动时的一次性 I/O，比起新增一个仅日志用的返回值更省事。
  // The startup line names the device and cadence, so the entry reads the config too and buildApp
  // reads it again; both are one-off reads at boot, cheaper than a return value used only for logs.
  const config = await loadConfig(configPath);
  const app = await buildApp({ configPath, auth });

  await app.listen({ host: LISTEN_HOST, port });
  app.readpico.startScheduler();

  console.log(
    `listen ${LISTEN_HOST}:${port}, device ${config.device.host}:${config.device.port}, ` +
      `every ${config.push.intervalMs} ms, auth ${authLabel(auth)}`,
  );

  process.once("SIGINT", () => void shutdown(app, "SIGINT"));
  process.once("SIGTERM", () => void shutdown(app, "SIGTERM"));
}

// 先停调度器（不再排新的一拍），再关服务（等手上的请求跑完）。
// Stop the scheduler first so no new tick is queued, then close the server and let in-flight
// requests finish.
async function shutdown(app: FastifyInstance, signal: string): Promise<void> {
  console.log(`收到 ${signal}，停调度器并关闭服务 / ${signal} received, stopping scheduler and server`);
  app.readpico.stopScheduler();
  await app.close();
}

await main().catch((error: unknown) => {
  console.error(`启动失败 / failed to start: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
