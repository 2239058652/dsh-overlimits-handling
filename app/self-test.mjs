import {
  countAssistantRuns,
  getProjectionInfo,
  projectInput,
} from "./responses-run-projector.mjs";

function user(text) {
  return { role: "user", content: [{ type: "input_text", text }] };
}

function assistant(text) {
  return { role: "assistant", content: [{ type: "output_text", text }] };
}

function textHistory(runs) {
  const input = [];
  for (let run = 0; run < runs; run += 1) {
    if (run > 0) {
      input.push(user(`user-${run}`));
    }
    input.push(assistant(`assistant-${run}`));
  }
  return input;
}

function toolHistory(rounds) {
  const input = [];
  for (let round = 0; round < rounds; round += 1) {
    input.push({
      type: "function_call",
      call_id: `call-${round}`,
      name: "lookup",
      arguments: JSON.stringify({ round }),
    });
    input.push({
      type: "function_call_output",
      call_id: `call-${round}`,
      output: `result-${round}`,
    });
  }
  return input;
}

/**
 * Keys whose string values are history payload the projection must not lose.
 *
 * The original collector only read `text`, but tool fixtures carry their data
 * in `arguments` / `input` / `output`, so the tool case passed vacuously: there
 * was nothing to collect. Naming the payload keys makes the check real.
 */
const PAYLOAD_KEYS = new Set(["text", "arguments", "input", "output"]);

function collectPayloads(value, output = []) {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectPayloads(entry, output);
    }
  } else if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (PAYLOAD_KEYS.has(key) && typeof entry === "string") {
        output.push(entry);
      } else {
        collectPayloads(entry, output);
      }
    }
  }
  return output;
}

function payloadsRemainInOrder(original, projected) {
  const originalPayloads = collectPayloads(original);
  const projectedPayloads = collectPayloads(projected);
  let index = 0;

  for (const payload of originalPayloads) {
    while (index < projectedPayloads.length && projectedPayloads[index] !== payload) {
      index += 1;
    }
    if (index === projectedPayloads.length) {
      return false;
    }
    index += 1;
  }

  return true;
}

function checkCase(label, original, maxRuns) {
  const originalRuns = countAssistantRuns(original);
  const info = getProjectionInfo(original, { maxRuns });
  const projected = projectInput(original, { maxRuns });
  const projectedRuns = countAssistantRuns(projected);
  const expectedRuns = Math.min(originalRuns, maxRuns);
  const prefixPreserved =
    info.foldStart === original.length ||
    JSON.stringify(projected.slice(0, info.foldStart)) ===
      JSON.stringify(original.slice(0, info.foldStart));
  const itemCountPreserved = projected.length === original.length;
  const textPreserved = payloadsRemainInOrder(original, projected);
  // An item count that matches while every payload was lost is exactly the
  // failure the old collector could not see.
  const payloadCount = collectPayloads(original).length;
  const ok =
    originalRuns === 100 &&
    projectedRuns === expectedRuns &&
    prefixPreserved &&
    itemCountPreserved &&
    textPreserved;

  return {
    label,
    ok,
    originalRuns,
    projectedRuns,
    itemsBefore: original.length,
    itemsAfter: projected.length,
    foldStart: info.foldStart,
    prefixPreserved,
    itemCountPreserved,
    textPreserved,
    payloadCount,
  };
}

/**
 * Prove the payload check can actually fail.
 *
 * The tool case used to pass because its payloads were never collected. This
 * case corrupts the payload after projection and asserts the comparison rejects
 * it, so a future regression to a `text`-only collector fails the self-test.
 */
function checkNegativeCase(maxRuns) {
  const original = toolHistory(10);
  const projected = projectInput(original, { maxRuns });
  const tampered = projected.map((item) =>
    item !== null && typeof item === "object" && item.type === "function_call"
      ? { ...item, arguments: JSON.stringify({ round: 999 }) }
      : item,
  );

  const detected = !payloadsRemainInOrder(original, tampered);
  return {
    label: "篡改工具参数必须被发现",
    ok: detected,
    detected,
  };
}

export function runSelfTest(maxRuns = 99) {
  const textCase = checkCase("100 轮纯文本", textHistory(100), maxRuns);
  const toolCase = checkCase("100 轮工具调用", toolHistory(100), maxRuns);
  const negativeCase = checkNegativeCase(maxRuns);

  return {
    ok: textCase.ok && toolCase.ok && negativeCase.ok,
    maxRuns,
    ranAt: new Date().toISOString(),
    cases: [textCase, toolCase],
    negative: negativeCase,
  };
}