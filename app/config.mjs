import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const VERSION = "1.0.0";
export const CONFIG_PATH =
  process.env.LONGRUN_CONFIG ?? path.join(APP_ROOT, "config.json");

export const DEFAULT_CONFIG = Object.freeze({
  upstream: "",
  userAgent: "deepseek-harness/0.2.2-rc.5 (Windows)",
  maxRuns: 99,
  proxyPort: 8787,
  uiPort: 8788,
  foldEncryptedReasoningWithCall: false,
});

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeUpstream(value) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new ConfigError("上游地址必须是字符串。");
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return "";
  }

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ConfigError("上游地址不是有效的 URL。示例：https://your-api.example");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError("上游地址只支持 http:// 或 https://。");
  }
  if (url.username || url.password) {
    throw new ConfigError("请不要把账号或密钥写在 URL 里。");
  }
  if (url.search || url.hash) {
    throw new ConfigError("上游地址不能带查询参数或锚点；路径前缀可以保留。");
  }

  const pathname = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return `${url.origin}${pathname}`;
}

function normalizeUserAgent(value) {
  if (value === undefined || value === null) {
    return DEFAULT_CONFIG.userAgent;
  }
  if (typeof value !== "string") {
    throw new ConfigError("User-Agent 必须是字符串。");
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return "";
  }
  if (trimmed.length > 300) {
    throw new ConfigError("User-Agent 太长了，请控制在 300 个字符以内。");
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.+-]+(?:\s+.*)?$/.test(trimmed)) {
    throw new ConfigError(
      "User-Agent 必须是 product/version 形式，例如 deepseek-harness/0.2.2-rc.5 (Windows)。",
    );
  }
  return trimmed;
}

function normalizeMaxRuns(value) {
  const number = typeof value === "string" ? Number(value) : value;
  if (!Number.isInteger(number) || number < 1 || number > 999) {
    throw new ConfigError("最大 assistant runs 必须是 1 到 999 之间的整数。");
  }
  return number;
}

function normalizePort(value, label) {
  const number = typeof value === "string" ? Number(value) : value;
  if (!Number.isInteger(number) || number < 1024 || number > 65535) {
    throw new ConfigError(`${label} 必须是 1024 到 65535 之间的整数。`);
  }
  return number;
}

function normalizeBoolean(value, label, fallback) {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    throw new ConfigError(`${label} 必须是 true 或 false。`);
  }
  return value;
}

/**
 * Parse a boolean environment variable.
 *
 * Environment values arrive as strings, so `1`/`true`/`yes`/`on` are accepted
 * as true and `0`/`false`/`no`/`off` as false; anything else is rejected rather
 * than silently treated as false.
 */
function parseEnvBoolean(value) {
  const text = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(text)) {
    return true;
  }
  if (["0", "false", "no", "off", ""].includes(text)) {
    return false;
  }
  throw new ConfigError(
    "LONGRUN_FOLD_ENCRYPTED_REASONING 必须是 true/false（也接受 1/0、yes/no、on/off）。",
  );
}

export function validateConfig(input) {
  if (!isPlainObject(input)) {
    throw new ConfigError("配置必须是一个对象。");
  }

  const proxyPort = normalizePort(
    input.proxyPort ?? DEFAULT_CONFIG.proxyPort,
    "proxyPort",
  );
  const uiPort = normalizePort(input.uiPort ?? DEFAULT_CONFIG.uiPort, "uiPort");

  if (proxyPort === uiPort) {
    throw new ConfigError("代理端口和控制台端口不能相同。");
  }

  return {
    upstream: normalizeUpstream(input.upstream),
    userAgent: normalizeUserAgent(input.userAgent),
    maxRuns: normalizeMaxRuns(input.maxRuns ?? DEFAULT_CONFIG.maxRuns),
    proxyPort,
    uiPort,
    foldEncryptedReasoningWithCall: normalizeBoolean(
      input.foldEncryptedReasoningWithCall,
      "foldEncryptedReasoningWithCall",
      DEFAULT_CONFIG.foldEncryptedReasoningWithCall,
    ),
  };
}

export function applyConfigPatch(current, patch) {
  if (!isPlainObject(patch)) {
    throw new ConfigError("提交的配置必须是一个对象。");
  }

  const allowed = new Set([
    "upstream",
    "userAgent",
    "maxRuns",
    "foldEncryptedReasoningWithCall",
  ]);
  const next = { ...current };
  for (const key of Object.keys(patch)) {
    if (allowed.has(key)) {
      next[key] = patch[key];
    }
  }

  return validateConfig(next);
}

export function publicConfig(config) {
  return {
    upstream: config.upstream,
    userAgent: config.userAgent,
    maxRuns: config.maxRuns,
    proxyPort: config.proxyPort,
    uiPort: config.uiPort,
    foldEncryptedReasoningWithCall: config.foldEncryptedReasoningWithCall,
  };
}

function applyEnvironment(config) {
  const env = process.env;
  if (env.LONGRUN_UPSTREAM !== undefined) {
    config.upstream = env.LONGRUN_UPSTREAM;
  }
  if (env.LONGRUN_USER_AGENT !== undefined) {
    config.userAgent = env.LONGRUN_USER_AGENT;
  }
  if (env.LONGRUN_MAX_RUNS !== undefined) {
    config.maxRuns = env.LONGRUN_MAX_RUNS;
  }
  if (env.LONGRUN_PROXY_PORT !== undefined) {
    config.proxyPort = env.LONGRUN_PROXY_PORT;
  }
  if (env.LONGRUN_UI_PORT !== undefined) {
    config.uiPort = env.LONGRUN_UI_PORT;
  }
  if (env.LONGRUN_FOLD_ENCRYPTED_REASONING !== undefined) {
    config.foldEncryptedReasoningWithCall = parseEnvBoolean(
      env.LONGRUN_FOLD_ENCRYPTED_REASONING,
    );
  }
}

export async function loadConfig() {
  let fileConfig = {};
  try {
    const text = await readFile(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      throw new ConfigError("config.json 的顶层必须是一个对象。");
    }
    fileConfig = parsed;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      if (error instanceof ConfigError) {
        throw error;
      }
      throw new ConfigError(`无法读取 config.json：${error.message}`);
    }
  }

  const merged = {
    ...DEFAULT_CONFIG,
    ...Object.fromEntries(
      [
        "upstream",
        "userAgent",
        "maxRuns",
        "proxyPort",
        "uiPort",
        "foldEncryptedReasoningWithCall",
      ]
        .filter((key) => fileConfig[key] !== undefined)
        .map((key) => [key, fileConfig[key]]),
    ),
  };
  applyEnvironment(merged);
  return validateConfig(merged);
}

export async function saveConfig(config) {
  const validated = validateConfig(config);
  await writeFile(CONFIG_PATH, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
  return validated;
}

export function upstreamHost(config) {
  if (!config.upstream) {
    return "";
  }
  try {
    return new URL(config.upstream).host;
  } catch {
    return "";
  }
}