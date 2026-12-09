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

function collectTextBlocks(value, output = []) {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectTextBlocks(entry, output);
    }
  } else if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (key === "text" && typeof entry === "string") {
        output.push(entry);
      } else {
        collectTextBlocks(entry, output);
      }
    }
  }
  return output;
}

function textsRemainInOrder(original, projected) {
  const originalTexts = collectTextBlocks(original);
  const projectedTexts = collectTextBlocks(projected);
  let index = 0;

  for (const text of originalTexts) {
    while (index < projectedTexts.length && projectedTexts[index] !== text) {
      index += 1;
    }
    if (index === projectedTexts.length) {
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
  const textPreserved = textsRemainInOrder(original, projected);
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
  };
}

export function runSelfTest(maxRuns = 99) {
  const textCase = checkCase("100 轮纯文本", textHistory(100), maxRuns);
  const toolCase = checkCase("100 轮工具调用", toolHistory(100), maxRuns);

  return {
    ok: textCase.ok && toolCase.ok,
    maxRuns,
    ranAt: new Date().toISOString(),
    cases: [textCase, toolCase],
  };
}