import http from "node:http";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { countAssistantRuns, projectRequest } from "./responses-run-projector.mjs";

const HOP_BY_HOP_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "accept-encoding",
]);

const WATCHED_UPSTREAM_CODES = [
  "context_length_exceeded",
  "session_turn_limit_exceeded",
  "invalid_value",
  "insufficient_quota",
  "rate_limit_exceeded",
  "invalid_api_key",
  "model_not_found",
  "invalid_request_error",
  "PI_AI_ERROR",
];

export function buildTargetUrl(upstream, requestUrl) {
  const base = new URL(upstream);
  const basePath = base.pathname === "/" ? "" : base.pathname.replace(/\/+$/, "");
  let incomingPath = requestUrl.pathname;

  if (
    basePath &&
    (incomingPath === basePath || incomingPath.startsWith(`${basePath}/`))
  ) {
    incomingPath = incomingPath.slice(basePath.length) || "/";
  }

  const target = new URL(base.origin);
  target.pathname = `${basePath}${incomingPath.startsWith("/") ? incomingPath : `/${incomingPath}`}`;
  target.search = requestUrl.search;
  return target;
}

function buildUpstreamHeaders(requestHeaders, userAgent) {
  const headers = {};
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase()) && value !== undefined) {
      headers[name] = value;
    }
  }
  if (userAgent) {
    headers["user-agent"] = userAgent;
  }
  return headers;
}

function buildResponseHeaders(upstreamHeaders) {
  const headers = {};
  for (const [name, value] of upstreamHeaders.entries()) {
    if (
      !["content-encoding", "content-length", "transfer-encoding", "connection"].includes(
        name.toLowerCase(),
      )
    ) {
      headers[name] = value;
    }
  }
  return headers;
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("aborted", () => reject(new Error("Client request was aborted.")));
    request.on("error", reject);
  });
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function createStreamInspector() {
  const codes = new Set();
  let tail = "";

  const stream = new Transform({
    transform(chunk, _encoding, callback) {
      const window = `${tail}${chunk.toString("utf8")}`;
      for (const code of WATCHED_UPSTREAM_CODES) {
        if (window.includes(code)) {
          codes.add(code);
        }
      }
      tail = window.slice(-8192);
      callback(null, chunk);
    },
  });

  return { stream, codes };
}

function describeError(error) {
  const description = {
    message: error instanceof Error ? error.message : String(error),
  };
  const cause = error instanceof Error ? error.cause : undefined;

  if (cause && typeof cause === "object") {
    if (typeof cause.code === "string") {
      description.causeCode = cause.code;
    }
    if (typeof cause.message === "string") {
      description.causeMessage = cause.message.slice(0, 300);
    }
  }

  return description;
}

function isResponsesPath(pathname) {
  return /\/responses\/?$/.test(pathname);
}

export function createProxyServer({
  getConfig,
  onEvent = () => {},
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof getConfig !== "function") {
    throw new TypeError("getConfig must be a function");
  }
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }

  let nextEventId = 1;

  function emit(event) {
    try {
      onEvent({ id: nextEventId, ...event });
      nextEventId += 1;
    } catch {
      // Logging must never take down the proxy.
    }
  }

  return http.createServer(async (request, response) => {
    const startedAt = Date.now();
    let requestUrl;
    try {
      requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJson(response, 400, { error: { code: "invalid_request_url" } });
      return;
    }

    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": request.headers["access-control-request-headers"] ?? "*",
      });
      response.end();
      return;
    }

    if (request.method === "GET" && requestUrl.pathname === "/__health") {
      const config = getConfig();
      sendJson(response, 200, {
        ok: true,
        service: "longrun-proxy",
        configured: Boolean(config.upstream),
        maxRuns: config.maxRuns,
      });
      return;
    }

    const controller = new AbortController();
    request.on("aborted", () => controller.abort());
    response.on("close", () => {
      if (!response.writableEnded) {
        controller.abort();
      }
    });

    const config = getConfig();
    if (!config.upstream) {
      sendJson(response, 503, {
        error: {
          code: "upstream_not_configured",
          message: "Open the local control panel and save an upstream base URL first.",
        },
      });
      emit({
        timestamp: new Date().toISOString(),
        method: request.method,
        path: requestUrl.pathname,
        status: 503,
        originalRuns: null,
        projectedRuns: null,
        code: "upstream_not_configured",
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    let originalRuns = null;
    let projectedRuns = null;
    let requestBytes = 0;
    let projectedBytes = 0;
    let status = null;
    let code = null;
    let causeCode = null;

    try {
      const rawBody = await readRequestBody(request);
      requestBytes = rawBody.length;
      projectedBytes = requestBytes;
      const target = buildTargetUrl(config.upstream, requestUrl);
      const shouldProject =
        request.method === "POST" && isResponsesPath(requestUrl.pathname);
      let outgoingBody = rawBody;

      if (shouldProject && rawBody.length > 0) {
        let payload;
        try {
          payload = JSON.parse(rawBody.toString("utf8"));
        } catch {
          code = "invalid_json";
          status = 400;
          sendJson(response, 400, { error: { code: "invalid_json" } });
          emit({
            timestamp: new Date().toISOString(),
            method: request.method,
            path: requestUrl.pathname,
            status,
            originalRuns,
            projectedRuns,
            requestBytes,
            projectedBytes,
            code,
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        originalRuns = countAssistantRuns(payload.input);
        const projected = projectRequest(payload, {
          maxRuns: config.maxRuns,
          foldEncryptedReasoningWithCall:
            config.foldEncryptedReasoningWithCall === true,
        });
        projectedRuns = countAssistantRuns(projected.input);
        outgoingBody = Buffer.from(JSON.stringify(projected));
        projectedBytes = outgoingBody.length;
      }

      const upstreamResponse = await fetchImpl(target, {
        method: request.method,
        headers: buildUpstreamHeaders(request.headers, config.userAgent),
        body: outgoingBody.length > 0 ? outgoingBody : undefined,
        redirect: "manual",
        signal: controller.signal,
      });

      status = upstreamResponse.status;
      response.writeHead(upstreamResponse.status, buildResponseHeaders(upstreamResponse.headers));

      const inspector = createStreamInspector();
      if (upstreamResponse.body) {
        await pipeline(
          Readable.fromWeb(upstreamResponse.body),
          inspector.stream,
          response,
        );
      } else {
        response.end();
      }

      const upstreamCodes = [...inspector.codes];
      if (upstreamCodes.length > 0) {
        code = upstreamCodes[0];
      }

      emit({
        timestamp: new Date().toISOString(),
        method: request.method,
        path: requestUrl.pathname,
        status,
        originalRuns,
        projectedRuns,
        requestBytes,
        projectedBytes,
        upstreamCodes,
        code,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        if (!response.headersSent) {
          sendJson(response, 499, { error: { code: "client_closed_request" } });
        } else {
          response.destroy();
        }
        emit({
          timestamp: new Date().toISOString(),
          method: request.method,
          path: requestUrl.pathname,
          status: 499,
          originalRuns,
          projectedRuns,
          requestBytes,
          projectedBytes,
          code: "client_closed_request",
          durationMs: Date.now() - startedAt,
        });
        return;
      }

      const description = describeError(error);
      causeCode = description.causeCode ?? null;
      code = code ?? "proxy_upstream_failed";

      console.error(JSON.stringify({
        timestamp: new Date().toISOString(),
        method: request.method,
        path: requestUrl.pathname,
        ...description,
        originalRuns,
        projectedRuns,
        durationMs: Date.now() - startedAt,
      }));

      if (!response.headersSent) {
        status = 502;
        sendJson(response, 502, {
          error: {
            code: "proxy_upstream_failed",
            message: "The local proxy could not reach the configured upstream service.",
          },
        });
      } else {
        status = status ?? 502;
        response.destroy();
      }

      emit({
        timestamp: new Date().toISOString(),
        method: request.method,
        path: requestUrl.pathname,
        status,
        originalRuns,
        projectedRuns,
        requestBytes,
        projectedBytes,
        code,
        causeCode,
        durationMs: Date.now() - startedAt,
      });
    }
  });
}