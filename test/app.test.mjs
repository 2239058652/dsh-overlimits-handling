import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { applyConfigPatch, ConfigError, publicConfig, validateConfig } from "../app/config.mjs";
import { createProxyServer } from "../app/proxy.mjs";
import {
  countAssistantRuns,
  getProjectionInfo,
  projectInput,
} from "../app/responses-run-projector.mjs";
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

/** All text carried by a projected item, used to read history markers back. */
function textOf(item) {
  const content = item?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => typeof block?.text === "string")
    .map((block) => block.text)
    .join("\n");
}

test("folded history keeps the original role and item type visible", () => {
  const input = textHistory(100);
  const projected = projectInput(input, { maxRuns: 99 });
  const info = getProjectionInfo(input, { maxRuns: 99 });

  // The folded user turn must still be readable as a past user message.
  const foldedUser = projected.find(
    (item, index) => index >= info.foldStart && textOf(item).includes("user-99"),
  );
  assert.ok(foldedUser, "folded user message should be present");
  assert.match(textOf(foldedUser), /\[history:user message\]/);

  // An assistant message needs no marker: the folded item already is assistant.
  const foldedAssistant = projected.find(
    (item, index) => index >= info.foldStart && textOf(item).includes("assistant-99"),
  );
  assert.ok(foldedAssistant, "folded assistant message should be present");
  assert.equal(textOf(foldedAssistant).includes("[history:"), false);
});

test("folded tool calls keep call_id, name and payload", () => {
  const input = [
    user("start"),
    { type: "function_call", call_id: "call-a", name: "lookup", arguments: '{"q":1}' },
    { type: "function_call_output", call_id: "call-a", output: "result-a" },
    assistant("done"),
    user("next"),
  ];
  const projected = projectInput(input, { maxRuns: 1 });
  const foldedCall = projected.find((item) => textOf(item).includes("call-a"));
  assert.ok(foldedCall, "folded call should be present");
  const text = textOf(foldedCall);
  assert.match(text, /call_id="call-a"/);
  assert.match(text, /name="lookup"/);
  assert.match(text, /\{"q":1\}/);
});

test("folded messages with user-side blocks keep no illegal pairing and lose no data", () => {
  const image = {
    type: "input_image",
    image_url: "data:image/png;base64,AAAA",
    detail: "high",
  };
  // maxRuns=1 with two assistant runs: the image message at index 2 falls inside
  // the folded region, which is exactly the case that used to break the pairing.
  const input = [
    user("start"),
    assistant("first"),
    { role: "user", content: [image] },
    assistant("second"),
    user("next"),
  ];
  const info = getProjectionInfo(input, { maxRuns: 1 });
  const projected = projectInput(input, { maxRuns: 1 });

  // Sanity: the image item really is inside the folded region.
  assert.ok(info.foldStart <= 2, "image item must be inside the folded region");

  // (b) No assistant message may carry a user-side-only block.
  const illegal = projected.filter(
    (item) =>
      item?.role === "assistant" &&
      Array.isArray(item.content) &&
      item.content.some((block) =>
        ["input_image", "input_audio", "input_file"].includes(block?.type),
      ),
  );
  assert.equal(illegal.length, 0, "no assistant message may contain input_image");

  // The image message folds like any other, so it must not stay a run breaker.
  const foldedImage = projected[2];
  assert.equal(foldedImage.role, "assistant");

  // (c) The reference survives in text form and is recoverable.
  const text = textOf(foldedImage);
  assert.match(text, /\[history:image reference\]/);
  assert.match(text, /data:image\/png;base64,AAAA/);
  assert.match(text, /"detail":"high"/);
  assert.match(text, /\[history:user message\]/);
});

test("image-dense history still folds to the run limit", () => {
  function history(rounds, every) {
    const out = [];
    for (let round = 0; round < rounds; round += 1) {
      if (round > 0) {
        out.push(
          every > 0 && round % every === 0
            ? {
                role: "user",
                content: [
                  { type: "input_text", text: `u-${round}` },
                  { type: "input_image", image_url: `data:image/png;base64,IMG${round}`, detail: "high" },
                ],
              }
            : user(`u-${round}`),
        );
      }
      out.push(assistant(`a-${round}`));
    }
    return out;
  }

  // Every case must reach 99 runs with foldStart 197, matching baseline 718c027.
  for (const [rounds, every] of [[100, 3], [120, 3], [200, 3], [120, 2], [200, 1]]) {
    const input = history(rounds, every);
    const info = getProjectionInfo(input, { maxRuns: 99 });
    assert.equal(info.projectedRuns, 99, `${rounds} rounds / every ${every}`);
    assert.equal(info.foldStart, 197, `${rounds} rounds / every ${every}`);
  }

  // And the dense case must not leave a native image message in the fold.
  const dense = history(200, 1);
  const projected = projectInput(dense, { maxRuns: 99 });
  const nativeImages = projected
    .slice(197)
    .filter((item) =>
      Array.isArray(item?.content) &&
      item.content.some((block) => block?.type === "input_image"),
    );
  assert.equal(nativeImages.length, 0);
});

test("unfinished tool calls stay native", () => {
  const input = [
    user("go"),
    assistant("first"),
    { type: "function_call", call_id: "call-open", name: "lookup", arguments: "{}" },
    user("next"),
  ];
  const projected = projectInput(input, { maxRuns: 1 });
  const native = projected.find((item) => item?.type === "function_call");
  assert.ok(native, "unfinished call should stay a function_call item");
  assert.equal(native.call_id, "call-open");
  assert.equal(native.arguments, "{}");
});

test("encrypted reasoning folds with its call instead of moving the boundary", () => {
  function encHistory(n) {
    const out = [];
    for (let round = 0; round < n; round += 1) {
      if (round > 0) out.push(user(`u-${round}`));
      out.push({ type: "reasoning", encrypted_content: `cipher-${round}`, summary: [] });
      out.push({
        type: "function_call",
        call_id: `call-${round}`,
        name: "lookup",
        arguments: JSON.stringify({ round }),
      });
      out.push({ type: "function_call_output", call_id: `call-${round}`, output: `out-${round}` });
      out.push(assistant(`a-${round}`));
    }
    return out;
  }

  for (const rounds of [60, 120]) {
    const input = encHistory(rounds);
    const off = getProjectionInfo(input, { maxRuns: 99 });
    const on = getProjectionInfo(input, { maxRuns: 99, foldEncryptedReasoningWithCall: true });

    // P1-1 regression: the switch must not walk the boundary to the end.
    assert.equal(on.foldStart, off.foldStart, `foldStart must match for ${rounds} rounds`);
    assert.equal(on.projectedRuns, off.projectedRuns, `runs must match for ${rounds} rounds`);
    assert.equal(on.projectedRuns, 99);
  }

  // With the switch on, no native reasoning is left beside a textualised call.
  const dense = encHistory(60);
  const info = getProjectionInfo(dense, { maxRuns: 99, foldEncryptedReasoningWithCall: true });
  const opted = projectInput(dense, { maxRuns: 99, foldEncryptedReasoningWithCall: true });
  const nativeInSuffix = opted
    .slice(info.foldStart)
    .filter((item) => item?.type === "reasoning").length;
  assert.equal(nativeInSuffix, 0, "no native reasoning may remain in the folded region");

  // Default path keeps the released behaviour: encrypted reasoning stays native.
  const defaulted = projectInput(dense, { maxRuns: 99 });
  assert.ok(
    defaulted.slice(info.foldStart).some((item) => item?.type === "reasoning"),
    "default path still keeps encrypted reasoning native",
  );
});

test("folded assistant messages carry no redundant history marker", () => {
  const input = textHistory(100);
  const info = getProjectionInfo(input, { maxRuns: 99 });
  const projected = projectInput(input, { maxRuns: 99 });

  const foldedAssistant = projected.find(
    (item, index) => index >= info.foldStart && textOf(item).includes("assistant-99"),
  );
  assert.ok(foldedAssistant);
  assert.equal(textOf(foldedAssistant).includes("[history:"), false);
  // Marker count must not double up on assistant items with extra fields.
  const foldedUser = projected.find(
    (item, index) => index >= info.foldStart && textOf(item).includes("user-99"),
  );
  assert.ok(foldedUser);
  assert.equal(textOf(foldedUser).match(/\[history:/g).length, 1);
});

test("default projection keeps the baseline runs count and fold boundary", () => {
  // AC7: the default path must not move. These numbers come from the released
  // 1.0.0 behaviour for the same fixtures.
  const textInput = textHistory(100);
  const textInfo = getProjectionInfo(textInput, { maxRuns: 99 });
  assert.equal(textInfo.foldStart, 197);
  assert.equal(countAssistantRuns(projectInput(textInput, { maxRuns: 99 })), 99);

  const toolInput = [];
  for (let round = 0; round < 100; round += 1) {
    toolInput.push({
      type: "function_call",
      call_id: `call-${round}`,
      name: "lookup",
      arguments: JSON.stringify({ round }),
    });
    toolInput.push({
      type: "function_call_output",
      call_id: `call-${round}`,
      output: `result-${round}`,
    });
  }
  const toolInfo = getProjectionInfo(toolInput, { maxRuns: 99 });
  assert.equal(toolInfo.foldStart, 196);
  assert.equal(countAssistantRuns(projectInput(toolInput, { maxRuns: 99 })), 99);
});

test("self-test payload check fails when tool arguments are tampered", async () => {
  const { runSelfTest } = await import("../app/self-test.mjs");
  const result = runSelfTest(99);
  assert.equal(result.ok, true);
  assert.equal(result.negative.detected, true);
  // The tool fixture must actually contribute payloads now.
  const toolCase = result.cases.find((entry) => entry.label.includes("工具"));
  assert.ok(toolCase.payloadCount >= 200);
});

test("config exposes foldEncryptedReasoningWithCall, default false, patchable to true", () => {
  const defaults = validateConfig({});
  assert.equal(defaults.foldEncryptedReasoningWithCall, false);
  assert.equal(publicConfig(defaults).foldEncryptedReasoningWithCall, false);

  const patched = applyConfigPatch(defaults, { foldEncryptedReasoningWithCall: true });
  assert.equal(patched.foldEncryptedReasoningWithCall, true);

  assert.throws(
    () => validateConfig({ foldEncryptedReasoningWithCall: "yes" }),
    ConfigError,
  );
});

test("LONGRUN_FOLD_ENCRYPTED_REASONING reaches the config", async () => {
  const { loadConfig } = await import("../app/config.mjs");
  const previous = process.env.LONGRUN_FOLD_ENCRYPTED_REASONING;
  const previousPath = process.env.LONGRUN_CONFIG;

  try {
    // Point at a non-existent file so the defaults apply.
    process.env.LONGRUN_CONFIG = `${process.cwd()}/__no_such_config__.json`;

    process.env.LONGRUN_FOLD_ENCRYPTED_REASONING = "true";
    assert.equal((await loadConfig()).foldEncryptedReasoningWithCall, true);

    process.env.LONGRUN_FOLD_ENCRYPTED_REASONING = "0";
    assert.equal((await loadConfig()).foldEncryptedReasoningWithCall, false);

    delete process.env.LONGRUN_FOLD_ENCRYPTED_REASONING;
    assert.equal((await loadConfig()).foldEncryptedReasoningWithCall, false);
  } finally {
    if (previous === undefined) delete process.env.LONGRUN_FOLD_ENCRYPTED_REASONING;
    else process.env.LONGRUN_FOLD_ENCRYPTED_REASONING = previous;
    if (previousPath === undefined) delete process.env.LONGRUN_CONFIG;
    else process.env.LONGRUN_CONFIG = previousPath;
  }
});

test("the encrypted-reasoning config key reaches the proxy and folds the block together", async () => {
  function encHistory(n) {
    const out = [];
    for (let round = 0; round < n; round += 1) {
      if (round > 0) out.push(user(`u-${round}`));
      out.push({ type: "reasoning", encrypted_content: `cipher-${round}`, summary: [] });
      out.push({
        type: "function_call",
        call_id: `call-${round}`,
        name: "lookup",
        arguments: JSON.stringify({ round }),
      });
      out.push({ type: "function_call_output", call_id: `call-${round}`, output: `out-${round}` });
      out.push(assistant(`a-${round}`));
    }
    return out;
  }

  const input = encHistory(60);
  const offInfo = getProjectionInfo(input, { maxRuns: 99 });
  const onInfo = getProjectionInfo(input, {
    maxRuns: 99,
    foldEncryptedReasoningWithCall: true,
  });
  // The option must be observable, but it must not move the boundary.
  assert.equal(onInfo.foldStart, offInfo.foldStart);
  assert.equal(onInfo.projectedRuns, offInfo.projectedRuns);

  const forwarded = [];
  const server = createProxyServer({
    getConfig: () => ({
      upstream: "https://upstream.example",
      userAgent: "",
      maxRuns: 99,
      proxyPort: 8787,
      uiPort: 8788,
      foldEncryptedReasoningWithCall: true,
    }),
    onEvent: () => {},
    fetchImpl: async (url, init) => {
      forwarded.push(JSON.parse(init.body));
      return new Response('data: {"type":"response.completed"}\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  const base = await listen(server);

  try {
    const response = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input, stream: true }),
    });
    await response.text();
    assert.equal(forwarded.length, 1);

    // Config-driven projection: no native reasoning may remain in the folded
    // region, because its paired call is textualised there.
    const sent = forwarded[0].input;
    const nativeInSuffix = sent
      .slice(onInfo.foldStart)
      .filter((item) => item?.type === "reasoning").length;
    assert.equal(nativeInSuffix, 0);
  } finally {
    await close(server);
  }
});