import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { applyConfigPatch, ConfigError, validateConfig } from "../app/config.mjs";
import { createProxyServer } from "../app/proxy.mjs";
import { runSelfTest } from "../app/self-test.mjs";
import { createUiServer } from "../app/ui.mjs";

function user(text) {
  return { role: "user", content: [{ type: "input_text", text }] };
}

function assistant(text) {
  return { role: "assistant", content: [{ type: "output_text", text }] };
}

function textHistory(runs) {
  const input = [];
  for (let run = 0; run < runs; run += 1) {
    if (run > 0) input.push(user(`user-${run}`));
    input.push(assistant(`assistant-${run}`));
  }
  return input;
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve));
}

test("self-test proves the 100 to 99 projection without network", () => {
  const result = runSelfTest(99);
  assert.equal(result.ok, true);
  assert.equal(result.cases.length, 2);
  for (const testCase of result.cases) {
    assert.equal(testCase.originalRuns, 100);
    assert.equal(testCase.projectedRuns, 99);
    assert.equal(testCase.prefixPreserved, true);
    assert.equal(testCase.itemCountPreserved, true);
    assert.equal(testCase.textPreserved, true);
  }
});

test("config rejects credentials, query strings, and bad ports", () => {
  assert.throws(() => validateConfig({ upstream: "ftp://example.com" }), ConfigError);
  assert.throws(
    () => validateConfig({ upstream: "https://user:pass@example.com" }),
    ConfigError,
  );
  assert.throws(
    () => validateConfig({ upstream: "https://example.com?key=secret" }),
    ConfigError,
  );
  assert.throws(
    () => validateConfig({ proxyPort: 80, uiPort: 81 }),
    ConfigError,
  );

  const config = applyConfigPatch(
    {
      upstream: "",
      userAgent: "client/1.0",
      maxRuns: 99,
      proxyPort: 8787,
      uiPort: 8788,
    },
    { upstream: "https://example.com/v1/" },
  );
  assert.equal(config.upstream, "https://example.com/v1");
  assert.equal(config.maxRuns, 99);
});

test("proxy projects a 100-run request and preserves auth and UA override", async () => {
  let forwarded;
  const events = [];
  const config = {
    upstream: "https://upstream.example",
    userAgent: "client/1.0",
    maxRuns: 99,
    proxyPort: 8787,
    uiPort: 8788,
  };
  const server = createProxyServer({
    getConfig: () => config,
    onEvent: (event) => events.push(event),
    fetchImpl: async (url, init) => {
      forwarded = { url: String(url), init };
      return new Response('data: {"type":"response.completed"}\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream", "X-Test": "kept" },
      });
    },
  });
  const base = await listen(server);

  try {
    const input = textHistory(100);
    const response = await fetch(`${base}/v1/responses?trace=1`, {
      method: "POST",
      headers: {
        Authorization: "Bearer client-key",
        "Content-Type": "application/json",
        "User-Agent": "ignored/1.0",
      },
      body: JSON.stringify({ input, stream: true }),
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-test"), "kept");
    assert.equal(await response.text(), 'data: {"type":"response.completed"}\n\n');
    assert.equal(forwarded.url, "https://upstream.example/v1/responses?trace=1");
    assert.equal(forwarded.init.headers.authorization, "Bearer client-key");
    assert.equal(forwarded.init.headers["user-agent"], "client/1.0");
    assert.equal(JSON.parse(forwarded.init.body).input.length, 199);
    assert.equal(events.length, 1);
    assert.equal(events[0].originalRuns, 100);
    assert.equal(events[0].projectedRuns, 99);
    assert.equal(JSON.stringify(events[0]).includes("client-key"), false);
    assert.equal(JSON.stringify(events[0]).includes("assistant-99"), false);
  } finally {
    await close(server);
  }
});

test("proxy keeps upstream SSE error codes in its event metadata", async () => {
  const events = [];
  const server = createProxyServer({
    getConfig: () => ({
      upstream: "https://upstream.example",
      userAgent: "",
      maxRuns: 99,
      proxyPort: 8787,
      uiPort: 8788,
    }),
    onEvent: (event) => events.push(event),
    fetchImpl: async () =>
      new Response(
        'data: {"type":"error","error":{"code":"context_length_exceeded"}}\n\n',
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
  });
  const base = await listen(server);

  try {
    const response = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: "hello" }),
    });
    await response.text();
    assert.equal(events.at(-1).status, 200);
    assert.equal(events.at(-1).code, "context_length_exceeded");
    assert.deepEqual(events.at(-1).upstreamCodes, ["context_length_exceeded"]);
  } finally {
    await close(server);
  }
});

test("control panel API serves state, self-test, and validation without secrets", async () => {
  let config = {
    upstream: "",
    userAgent: "client/1.0",
    maxRuns: 99,
    proxyPort: 8787,
    uiPort: 8788,
  };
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
  const server = createUiServer({
    getRuntime: () => runtime,
    updateConfig: async (patch) => {
      config = applyConfigPatch(config, patch);
      runtime.config = config;
      return config;
    },
    clearEvents: () => {
      runtime.events.length = 0;
    },
  });
  const base = await listen(server);

  try {
    const stateResponse = await fetch(`${base}/api/state`);
    assert.equal(stateResponse.status, 200);
    const state = await stateResponse.json();
    assert.equal(state.config.maxRuns, 99);
    assert.equal(state.status.configured, false);
    assert.equal(state.events.length, 0);

    const selfTest = await fetch(`${base}/api/self-test`, { method: "POST" });
    assert.equal(selfTest.status, 200);
    assert.equal((await selfTest.json()).ok, true);

    const save = await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ upstream: "https://api.example", maxRuns: 99 }),
    });
    assert.equal(save.status, 200);
    const saved = await save.json();
    assert.equal(saved.state.status.configured, true);
    assert.equal(JSON.stringify(saved).includes("apiKey"), false);

    const invalid = await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ upstream: "ftp://example.com" }),
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, "invalid_config");

    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /LongRun Proxy/);

    const missing = await fetch(`${base}/does-not-exist`);
    assert.equal(missing.status, 404);
  } finally {
    await close(server);
  }
});

test("control panel rejects malformed JSON bodies", async () => {
  const runtime = {
    config: {
      upstream: "",
      userAgent: "client/1.0",
      maxRuns: 99,
      proxyPort: 8787,
      uiPort: 8788,
    },
    startedAt: new Date().toISOString(),
    stats: { requests: 0, projectedRequests: 0, errors: 0, maxOriginalRuns: 0, last: null },
    events: [],
  };
  const server = createUiServer({
    getRuntime: () => runtime,
    updateConfig: async () => runtime.config,
  });
  const base = await listen(server);

  try {
    const response = await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "invalid_config");
  } finally {
    await close(server);
  }
});