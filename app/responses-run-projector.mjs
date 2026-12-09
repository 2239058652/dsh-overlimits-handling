const ASSISTANT_ITEM_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "reasoning",
]);

const TOOL_CALL_ITEM_TYPES = new Set([
  "function_call",
  "custom_tool_call",
]);

const TOOL_OUTPUT_ITEM_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
]);

const ASSISTANT_CONTENT_TYPES = new Set([
  "output_text",
  "refusal",
]);

/**
 * Content block types that carry plain text and can be re-encoded losslessly.
 *
 * Anything else (images, audio, files) must keep its original reference; turning
 * it into a JSON string would drop the structure the upstream API validates.
 */
const TEXT_CONTENT_TYPES = new Set([
  "input_text",
  "output_text",
  "refusal",
  "text",
]);

/**
 * Content block types that are only valid on the user side.
 *
 * `input_image` / `input_audio` / `input_file` cannot appear in an assistant
 * message, so a folded item carrying one must stay native instead of being
 * rewritten into an assistant message.
 */
const USER_SIDE_CONTENT_TYPES = new Set([
  "input_image",
  "input_audio",
  "input_file",
]);

/** Fields already spelled out in the human-readable history marker. */
const MESSAGE_REPRESENTED_KEYS = new Set(["type", "role", "content"]);
const TOOL_CALL_REPRESENTED_KEYS = new Set([
  "type",
  "call_id",
  "name",
  "arguments",
  "input",
]);
const TOOL_OUTPUT_REPRESENTED_KEYS = new Set(["type", "call_id", "output"]);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAssistantItem(item) {
  if (!isObject(item) || TOOL_OUTPUT_ITEM_TYPES.has(item.type)) {
    return false;
  }

  if (ASSISTANT_ITEM_TYPES.has(item.type)) {
    return true;
  }

  return (item.type === undefined || item.type === "message") && item.role === "assistant";
}

function isRunBreaker(item) {
  if (!isObject(item)) {
    return false;
  }

  return (
    TOOL_OUTPUT_ITEM_TYPES.has(item.type) ||
    item.role === "user" ||
    item.role === "system" ||
    item.role === "developer"
  );
}

function clone(value) {
  return structuredClone(value);
}

export function countAssistantRuns(input) {
  if (typeof input === "string") {
    return 0;
  }
  if (!Array.isArray(input)) {
    throw new TypeError("input must be an array or string");
  }

  let runs = 0;
  let previousWasAssistant = false;

  for (const item of input) {
    if (isAssistantItem(item)) {
      if (!previousWasAssistant) {
        runs += 1;
      }
      previousWasAssistant = true;
    } else if (isRunBreaker(item)) {
      previousWasAssistant = false;
    }
  }

  return runs;
}

function findMatchingCall(input, output, beforeIndex) {
  if (!isObject(output) || typeof output.call_id !== "string") {
    return -1;
  }

  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    const item = input[index];
    if (
      isObject(item) &&
      TOOL_CALL_ITEM_TYPES.has(item.type) &&
      item.call_id === output.call_id
    ) {
      return index;
    }
  }

  return -1;
}

function findMatchingOutput(input, call, afterIndex) {
  if (!isObject(call) || typeof call.call_id !== "string") {
    return -1;
  }

  for (let index = afterIndex + 1; index < input.length; index += 1) {
    const item = input[index];
    if (
      isObject(item) &&
      TOOL_OUTPUT_ITEM_TYPES.has(item.type) &&
      item.call_id === call.call_id
    ) {
      return index;
    }
  }

  return -1;
}

function findLastAssistantIndex(input) {
  for (let index = input.length - 1; index >= 0; index -= 1) {
    if (isAssistantItem(input[index])) {
      return index;
    }
  }
  return -1;
}

function findPreservedTrailingIndices(input, foldStart) {
  const preserved = new Set();
  const trailingStart = findLastAssistantIndex(input) + 1;
  let promptStart = -1;

  for (let index = trailingStart; index < input.length; index += 1) {
    if (isObject(input[index]) && input[index].role === "user") {
      promptStart = index;
      break;
    }
  }

  if (promptStart >= 0) {
    for (let index = promptStart; index < input.length; index += 1) {
      preserved.add(index);
    }
    return preserved;
  }

  for (let index = trailingStart; index < input.length; index += 1) {
    const item = input[index];
    if (isObject(item) && TOOL_OUTPUT_ITEM_TYPES.has(item.type)) {
      const callIndex = findMatchingCall(input, item, index);
      if (callIndex >= 0) {
        preserved.add(index);
        if (callIndex >= foldStart) {
          preserved.add(callIndex);
        }
      }
    } else {
      preserved.add(index);
    }
  }

  return preserved;
}

function findAssistantRunStart(input, lastAssistantIndex) {
  let start = lastAssistantIndex;
  while (start > 0 && isAssistantItem(input[start - 1])) {
    start -= 1;
  }
  return start;
}

/**
 * Keep tool calls that never received an output native.
 *
 * A call with no matching output is an unfinished tool turn. Textualising it
 * drops the call structure the client is still expecting, so the item and its
 * pairing stay native. Completed calls (call plus output) are unaffected.
 */
function findUnfinishedToolCallIndices(input, foldStart) {
  const preserved = new Set();
  for (let index = foldStart; index < input.length; index += 1) {
    const item = input[index];
    if (!isObject(item) || !TOOL_CALL_ITEM_TYPES.has(item.type)) {
      continue;
    }
    if (findMatchingOutput(input, item, index) < 0) {
      preserved.add(index);
    }
  }
  return preserved;
}

/**
 * Render a user-side-only block as text that keeps every original field.
 *
 * `input_image` / `input_audio` / `input_file` are invalid inside an assistant
 * message, but keeping the whole message native would leave a run breaker in
 * the middle of the folded region and make the run count rebound. So the block
 * is described in text — the reference (`image_url`, `file_id`, …) stays
 * recoverable — and the message still folds like any other.
 */
function userSideBlockAsText(block) {
  const kind =
    block.type === "input_image"
      ? "image"
      : block.type === "input_audio"
        ? "audio"
        : "file";
  return `[history:${kind} reference] ${JSON.stringify(block)}`;
}

function findProjectionBoundary(input, maxRuns) {
  if (!Number.isInteger(maxRuns) || maxRuns < 1) {
    throw new RangeError("maxRuns must be a positive integer");
  }

  let runs = 0;
  let previousWasAssistant = false;
  let lastAssistantIndex = -1;

  for (let index = 0; index < input.length; index += 1) {
    const item = input[index];

    if (isAssistantItem(item)) {
      if (!previousWasAssistant) {
        runs += 1;
        if (runs === maxRuns + 1) {
          let foldStart = lastAssistantIndex + 1;
          const firstSuffixItem = input[foldStart];

          if (isObject(firstSuffixItem) && TOOL_OUTPUT_ITEM_TYPES.has(firstSuffixItem.type)) {
            const matchingCallIndex = findMatchingCall(input, firstSuffixItem, foldStart);
            if (matchingCallIndex >= 0) {
              foldStart = matchingCallIndex;
            }
          }

          // A reasoning item is only valid next to the call it was produced
          // with. When the cut lands inside such a run, fold the whole
          // assistant block so no reasoning item is stranded in the prefix.
          if (foldStart <= lastAssistantIndex) {
            const runStart = findAssistantRunStart(input, lastAssistantIndex);
            const retainedRun = input.slice(runStart, lastAssistantIndex + 1);
            if (
              retainedRun.some(
                (item) => isObject(item) && item.type === "reasoning",
              )
            ) {
              foldStart = runStart;
            }
          }

          return {
            foldStart,
            prefix: input.slice(0, foldStart),
            suffix: input.slice(foldStart),
          };
        }
      }
      lastAssistantIndex = index;
      previousWasAssistant = true;
    } else if (isRunBreaker(item)) {
      previousWasAssistant = false;
    }
  }

  return null;
}

function contentBlockForLosslessText(text) {
  return { type: "output_text", text };
}

/**
 * Keep a non-text content block (image, audio, file) structurally intact.
 *
 * `projectContentBlock` used to JSON-stringify such blocks, which silently
 * turned an image reference into text. Returning a clone keeps the original
 * part — and its reference to the attachment — byte for byte.
 */
function keepNonTextBlock(block) {
  return clone(block);
}

function projectContentBlock(block) {
  if (typeof block === "string") {
    return contentBlockForLosslessText(block);
  }

  if (!isObject(block)) {
    return contentBlockForLosslessText(JSON.stringify(block));
  }

  if (
    block.type === "input_text" &&
    typeof block.text === "string" &&
    Object.keys(block).every((key) => key === "type" || key === "text")
  ) {
    return contentBlockForLosslessText(block.text);
  }

  if (ASSISTANT_CONTENT_TYPES.has(block.type)) {
    return clone(block);
  }

  // A user-side-only block cannot live in an assistant message, so it becomes a
  // text reference that keeps every original field.
  if (USER_SIDE_CONTENT_TYPES.has(block.type)) {
    return contentBlockForLosslessText(userSideBlockAsText(block));
  }

  // Other non-text payloads keep their original structure instead of being encoded.
  if (!TEXT_CONTENT_TYPES.has(block.type)) {
    return keepNonTextBlock(block);
  }

  return contentBlockForLosslessText(JSON.stringify(block));
}

function projectContent(content) {
  if (typeof content === "string") {
    return [contentBlockForLosslessText(content)];
  }

  if (Array.isArray(content)) {
    return content.map(projectContentBlock);
  }

  if (content === undefined || content === null) {
    return [];
  }

  if (isObject(content) && typeof content.type === "string") {
    return [projectContentBlock(content)];
  }

  return [contentBlockForLosslessText(JSON.stringify(content))];
}

/** Extra fields worth keeping when an item is folded into history text. */
function remainingFieldsOf(item, represented) {
  const rest = {};
  for (const [key, value] of Object.entries(item)) {
    if (!represented.has(key) && value !== undefined) {
      rest[key] = value;
    }
  }
  return Object.keys(rest).length > 0 ? rest : null;
}

function describeOrigin(item) {
  const kind =
    item.type === undefined || item.type === "message"
      ? "message"
      : String(item.type);
  return item.role === undefined ? kind : `${item.role} ${kind}`;
}

/**
 * History marker that names the original role and item type.
 *
 * Without it, a folded user message was indistinguishable from assistant text,
 * so the model could not tell a past user instruction from its own earlier
 * statement. The marker is one short line; the body stays verbatim.
 */
function originLabel(item) {
  return `[history:${describeOrigin(item)}]`;
}

function toAssistantMessage(item, markOrigin) {
  const projected = clone(item);
  const content = projectContent(item.content);
  projected.role = "assistant";
  projected.content = content;
  delete projected.id;

  const extra = [];
  if (markOrigin) {
    extra.push(contentBlockForLosslessText(originLabel(item)));
  }
  const rest = remainingFieldsOf(item, MESSAGE_REPRESENTED_KEYS);
  if (rest !== null) {
    extra.push(
      contentBlockForLosslessText(`${originLabel(item)} fields=${JSON.stringify(rest)}`),
    );
  }
  if (extra.length > 0) {
    projected.content = [...content, ...extra];
  }

  return projected;
}

function toAssistantStructuredItem(item) {
  return {
    role: "assistant",
    type: "message",
    content: [
      contentBlockForLosslessText(`[${item.type}]`),
      contentBlockForLosslessText(JSON.stringify(item)),
    ],
  };
}

function toolCallLabel(item) {
  const fields = [];
  if (typeof item.call_id === "string") {
    fields.push(`call_id=${JSON.stringify(item.call_id)}`);
  }
  if (typeof item.name === "string") {
    fields.push(`name=${JSON.stringify(item.name)}`);
  }
  return `[${item.type}${fields.length > 0 ? ` ${fields.join(" ")}` : ""}]`;
}

function toolOutputLabel(item) {
  const type = TOOL_OUTPUT_ITEM_TYPES.has(item.type)
    ? item.type
    : "function_call_output";
  if (typeof item.call_id === "string") {
    return `[${type} call_id=${JSON.stringify(item.call_id)}]`;
  }
  return `[${type}]`;
}

function toAssistantToolCall(item) {
  const argumentKey = item.type === "custom_tool_call" ? "input" : "arguments";
  const rawArguments = item[argumentKey];
  const argumentText =
    typeof rawArguments === "string" ? rawArguments : JSON.stringify(rawArguments ?? "");

  const content = [
    contentBlockForLosslessText(toolCallLabel(item)),
    { type: "output_text", text: argumentText },
  ];

  const rest = remainingFieldsOf(item, TOOL_CALL_REPRESENTED_KEYS);
  if (rest !== null) {
    content.push(
      contentBlockForLosslessText(
        `${originLabel(item)} fields=${JSON.stringify(rest)}`,
      ),
    );
  }

  return {
    role: "assistant",
    type: "message",
    content,
  };
}

function toAssistantToolOutput(item) {
  const content = [
    contentBlockForLosslessText(toolOutputLabel(item)),
    ...projectContent(item.output),
  ];

  const rest = remainingFieldsOf(item, TOOL_OUTPUT_REPRESENTED_KEYS);
  if (rest !== null) {
    content.push(
      contentBlockForLosslessText(
        `${originLabel(item)} fields=${JSON.stringify(rest)}`,
      ),
    );
  }

  return {
    role: "assistant",
    type: "message",
    content,
  };
}

/**
 * Fold one item that falls inside the folded region.
 *
 * @param item - The original item.
 * @param foldEncryptedReasoning - When true, an encrypted reasoning item is
 *   textualised like its paired call instead of staying native. This keeps the
 *   invariant "never split reasoning from its call": both sides end up folded,
 *   so no native reasoning is left next to a textualised call.
 */
function projectSuffixItem(item, foldEncryptedReasoning) {
  if (!isObject(item)) {
    return clone(item);
  }

  if (TOOL_CALL_ITEM_TYPES.has(item.type)) {
    return toAssistantToolCall(item);
  }

  if (TOOL_OUTPUT_ITEM_TYPES.has(item.type)) {
    return toAssistantToolOutput(item);
  }

  if (item.type === "reasoning") {
    if (
      !foldEncryptedReasoning &&
      typeof item.encrypted_content === "string" &&
      item.encrypted_content.length > 0
    ) {
      const projected = clone(item);
      delete projected.id;
      return projected;
    }
    return toAssistantStructuredItem(item);
  }

  if ((item.type === undefined || item.type === "message") && item.role === "assistant") {
    // The folded item is already an assistant message, so a history marker would
    // only be redundant.
    return toAssistantMessage(item, false);
  }

  if (isRunBreaker(item)) {
    // Past user/system/developer turns carry their original role in the marker;
    // otherwise they read as if the assistant had said them.
    return toAssistantMessage(item, true);
  }

  return clone(item);
}

export function getProjectionInfo(input, options = {}) {
  if (typeof input === "string") {
    return {
      changed: false,
      originalRuns: 0,
      projectedRuns: 0,
      foldStart: 0,
      prefixItemCount: 0,
      convertedItemCount: 0,
    };
  }
  if (!Array.isArray(input)) {
    throw new TypeError("input must be an array or string");
  }

  const maxRuns = options.maxRuns ?? 99;
  const originalRuns = countAssistantRuns(input);
  const boundary = findProjectionBoundary(input, maxRuns);

  if (!boundary) {
    return {
      changed: false,
      originalRuns,
      projectedRuns: originalRuns,
      foldStart: input.length,
      prefixItemCount: input.length,
      convertedItemCount: 0,
    };
  }

  const projected = projectInput(input, options);
  return {
    changed: true,
    originalRuns,
    projectedRuns: countAssistantRuns(projected),
    foldStart: boundary.foldStart,
    prefixItemCount: boundary.foldStart,
    convertedItemCount: boundary.suffix.filter(
      (item) =>
        !isAssistantItem(item) ||
        TOOL_CALL_ITEM_TYPES.has(item?.type),
    ).length,
  };
}

export function projectInput(input, options = {}) {
  if (typeof input === "string") {
    return input;
  }
  if (!Array.isArray(input)) {
    throw new TypeError("input must be an array or string");
  }

  const maxRuns = options.maxRuns ?? 99;
  const boundary = findProjectionBoundary(input, maxRuns);
  const foldEncryptedReasoning = options.foldEncryptedReasoningWithCall === true;

  if (!boundary) {
    return clone(input);
  }

  const preserved = findPreservedTrailingIndices(input, boundary.foldStart);
  // Unfinished tool calls are an existing gap: they were textualised before, so
  // keeping them native only adds coverage and cannot change completed history.
  for (const index of findUnfinishedToolCallIndices(input, boundary.foldStart)) {
    preserved.add(index);
  }

  return input.map((item, index) =>
    index < boundary.foldStart || preserved.has(index)
      ? clone(item)
      : projectSuffixItem(item, foldEncryptedReasoning),
  );
}

export function projectRequest(request, options = {}) {
  if (!isObject(request)) {
    throw new TypeError("request must be an object");
  }

  const projected = clone(request);
  projected.input = projectInput(request.input, options);
  return projected;
}

function assertUserAgent(userAgent) {
  if (typeof userAgent !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.+-]+(?:\s+.*)?$/.test(userAgent)) {
    throw new TypeError("userAgent must use product/version form, for example YourClient/1.0.0");
  }
}

export function createResponsesClient({
  endpoint,
  apiKey,
  userAgent,
  fetchImpl = globalThis.fetch,
  headers = {},
  maxRuns = 99,
}) {
  if (typeof endpoint !== "string" || !/^https?:\/\//.test(endpoint)) {
    throw new TypeError("endpoint must be a full HTTP(S) URL");
  }
  if (typeof apiKey !== "string" || apiKey.length === 0) {
    throw new TypeError("apiKey is required");
  }
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }
  assertUserAgent(userAgent);

  return {
    project(request) {
      return projectRequest(request, { maxRuns });
    },

    async post(request, options = {}) {
      const projected = projectRequest(request, { maxRuns });
      const response = await fetchImpl(endpoint, {
        ...options.fetchOptions,
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "User-Agent": userAgent,
          ...headers,
        },
        body: JSON.stringify(projected),
        signal: options.signal ?? options.fetchOptions?.signal,
      });

      return response;
    },
  };
}
