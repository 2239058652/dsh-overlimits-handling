import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ConfigError,
  VERSION,
  publicConfig,
  upstreamHost,
} from "./config.mjs";
import { runSelfTest } from "./self-test.mjs";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = path.join(APP_ROOT, "public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function readJsonBody(request, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new ConfigError("请求体太大。"));
        request.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    request.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new ConfigError("请求体不是有效的 JSON。"));
      }
    });
    request.on("aborted", () => reject(new ConfigError("请求被中断。")));
    request.on("error", reject);
  });
}

async function serveStatic(request, response, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(requested);
  } catch {
    sendJson(response, 400, { error: { code: "invalid_path" } });
    return;
  }

  const filePath = path.resolve(PUBLIC_DIR, `.${decoded}`);
  if (
    filePath !== PUBLIC_DIR &&
    !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)
  ) {
    sendJson(response, 404, { error: { code: "not_found" } });
    return;
  }

  let content;
  try {
    content = await readFile(filePath);
  } catch {
    sendJson(response, 404, { error: { code: "not_found" } });
    return;
  }

  const extension = path.extname(filePath).toLowerCase();
  response.writeHead(200, {
    ...SECURITY_HEADERS,
    "Content-Type": MIME_TYPES[extension] ?? "application/octet-stream",
    "Content-Length": content.length,
    "Cache-Control": "no-store",
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  response.end(content);
}

function buildState(runtime) {
  const config = runtime.config;
  return {
    version: VERSION,
    startedAt: runtime.startedAt,
    config: publicConfig(config),
    status: {
      configured: Boolean(config.upstream),
      upstreamHost: upstreamHost(config),
      proxyUrl: `http://127.0.0.1:${config.proxyPort}/v1`,
      consoleUrl: `http://127.0.0.1:${config.uiPort}/`,
    },
    stats: runtime.stats,
    events: runtime.events,
  };
}

export function createUiServer({
  getRuntime,
  updateConfig,
  clearEvents = () => {},
  selfTest = runSelfTest,
} = {}) {
  if (typeof getRuntime !== "function") {
    throw new TypeError("getRuntime must be a function");
  }
  if (typeof updateConfig !== "function") {
    throw new TypeError("updateConfig must be a function");
  }

  return http.createServer(async (request, response) => {
    let requestUrl;
    try {
      requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJson(response, 400, { error: { code: "invalid_request_url" } });
      return;
    }

    const { pathname } = requestUrl;

    try {
      if (request.method === "GET" && pathname === "/__health") {
        const runtime = getRuntime();
        sendJson(response, 200, {
          ok: true,
          service: "longrun-control-panel",
          configured: Boolean(runtime.config.upstream),
        });
        return;
      }

      if (request.method === "GET" && pathname === "/api/state") {
        sendJson(response, 200, buildState(getRuntime()));
        return;
      }

      if (request.method === "PUT" && pathname === "/api/config") {
        const patch = await readJsonBody(request);
        const nextConfig = await updateConfig(patch);
        sendJson(response, 200, {
          ok: true,
          config: publicConfig(nextConfig),
          state: buildState(getRuntime()),
        });
        return;
      }

      if (request.method === "POST" && pathname === "/api/self-test") {
        const result = selfTest(getRuntime().config.maxRuns);
        sendJson(response, 200, result);
        return;
      }

      if (request.method === "POST" && pathname === "/api/events/clear") {
        clearEvents();
        sendJson(response, 200, { ok: true });
        return;
      }

      if (request.method === "GET" && pathname === "/api/events") {
        sendJson(response, 200, { events: getRuntime().events });
        return;
      }

      if (request.method === "GET" || request.method === "HEAD") {
        await serveStatic(request, response, pathname);
        return;
      }

      response.writeHead(405, {
        ...SECURITY_HEADERS,
        Allow: "GET, HEAD, PUT, POST",
        "Content-Type": "application/json; charset=utf-8",
      });
      response.end(JSON.stringify({ error: { code: "method_not_allowed" } }));
    } catch (error) {
      if (error instanceof ConfigError) {
        sendJson(response, 400, {
          error: { code: "invalid_config", message: error.message },
        });
        return;
      }

      console.error(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          scope: "control-panel",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      if (!response.headersSent) {
        sendJson(response, 500, { error: { code: "internal_error" } });
      } else {
        response.destroy();
      }
    }
  });
}