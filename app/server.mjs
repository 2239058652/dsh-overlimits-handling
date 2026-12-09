import { exec } from "node:child_process";
import { pathToFileURL } from "node:url";

import {
  ConfigError,
  VERSION,
  applyConfigPatch,
  loadConfig,
  saveConfig,
} from "./config.mjs";
import { createProxyServer } from "./proxy.mjs";
import { createUiServer } from "./ui.mjs";

const HOST = "127.0.0.1";
const MAX_EVENTS = 80;

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, HOST);
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function openBrowser(url) {
  if (process.env.LONGRUN_NO_OPEN === "1") {
    return;
  }
  const command =
    process.platform === "win32"
      ? `start "" "${url}"`
      : process.platform === "darwin"
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  exec(command, { windowsHide: true }, () => {});
}

function describeListenError(error, config) {
  if (error?.code === "EADDRINUSE") {
    const port =
      error.port ?? (error.message.includes(String(config.uiPort)) ? config.uiPort : config.proxyPort);
    return `端口 ${port} 已被占用。请关闭旧的代理或控制台进程，或编辑 config.json 修改端口。`;
  }
  if (error?.code === "EACCES") {
    return "没有权限监听该端口。请换一个大于 1023 的端口。";
  }
  return error instanceof Error ? error.message : String(error);
}

async function main() {
  let config;
  try {
    config = await loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`配置错误：${error.message}`);
    } else {
      console.error(error instanceof Error ? error.message : error);
    }
    process.exitCode = 1;
    return;
  }

  const runtime = {
    config,
    startedAt: new Date().toISOString(),
    stats: {
      requests: 0,
      projectedRequests: 0,
      errors: 0,
      maxOriginalRuns: 0,
      last: null,
    },
    events: [],
  };

  function recordEvent(event) {
    runtime.events.unshift(event);
    if (runtime.events.length > MAX_EVENTS) {
      runtime.events.length = MAX_EVENTS;
    }

    runtime.stats.requests += 1;
    if (
      typeof event.originalRuns === "number" &&
      typeof event.projectedRuns === "number" &&
      event.projectedRuns < event.originalRuns
    ) {
      runtime.stats.projectedRequests += 1;
    }
    if (
      (typeof event.status === "number" && event.status >= 400) ||
      event.code
    ) {
      runtime.stats.errors += 1;
    }
    if (typeof event.originalRuns === "number") {
      runtime.stats.maxOriginalRuns = Math.max(
        runtime.stats.maxOriginalRuns,
        event.originalRuns,
      );
    }
    runtime.stats.last = event;

    console.log(
      JSON.stringify({
        timestamp: event.timestamp,
        method: event.method,
        path: event.path,
        status: event.status,
        originalRuns: event.originalRuns,
        projectedRuns: event.projectedRuns,
        code: event.code ?? null,
        durationMs: event.durationMs,
      }),
    );
  }

  async function updateConfig(patch) {
    const next = applyConfigPatch(runtime.config, patch);
    const saved = await saveConfig(next);
    runtime.config = saved;
    return runtime.config;
  }

  const proxyServer = createProxyServer({
    getConfig: () => runtime.config,
    onEvent: recordEvent,
  });

  const uiServer = createUiServer({
    getRuntime: () => runtime,
    updateConfig,
    clearEvents: () => {
      runtime.events.length = 0;
    },
  });

  try {
    await listen(proxyServer, runtime.config.proxyPort);
  } catch (error) {
    console.error(`代理启动失败：${describeListenError(error, runtime.config)}`);
    process.exitCode = 1;
    return;
  }

  try {
    await listen(uiServer, runtime.config.uiPort);
  } catch (error) {
    console.error(`控制台启动失败：${describeListenError(error, runtime.config)}`);
    await closeServer(proxyServer);
    process.exitCode = 1;
    return;
  }

  const consoleUrl = `http://${HOST}:${runtime.config.uiPort}/`;
  const proxyUrl = `http://${HOST}:${runtime.config.proxyPort}/v1`;
  const upstreamLabel = runtime.config.upstream || "未配置（请在控制台填写）";

  console.log("");
  console.log(`LongRun Proxy ${VERSION}`);
  console.log(`控制台  ${consoleUrl}`);
  console.log(`代理    ${proxyUrl}`);
  console.log(`上游    ${upstreamLabel}`);
  console.log("按 Ctrl+C 停止。API key 由客户端发送，本工具不保存密钥。");
  console.log("");

  if (process.argv.includes("--open")) {
    setTimeout(() => openBrowser(consoleUrl), 250);
  }

  let closing = false;
  async function shutdown(signal) {
    if (closing) {
      return;
    }
    closing = true;
    console.log(`\n收到 ${signal}，正在停止…`);
    await Promise.all([closeServer(uiServer), closeServer(proxyServer)]);
    process.exit(0);
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

function isMainModule() {
  return process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
}

if (isMainModule()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}