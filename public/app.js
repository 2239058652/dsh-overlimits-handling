const state = {
  data: null,
  formDirty: false,
  gaugeMax: null,
  toastTimer: null,
  loadFailed: false,
};

const els = {
  railLed: document.getElementById("rail-led"),
  railStateText: document.getElementById("rail-state-text"),
  topbarState: document.getElementById("topbar-state"),
  configForm: document.getElementById("config-form"),
  inputUpstream: document.getElementById("input-upstream"),
  inputUserAgent: document.getElementById("input-user-agent"),
  inputMaxRuns: document.getElementById("input-max-runs"),
  saveStatus: document.getElementById("save-status"),
  saveButton: document.getElementById("save-button"),
  harnessSnippet: document.getElementById("harness-snippet"),
  proxyUrl: document.getElementById("proxy-url"),
  upstreamDisplay: document.getElementById("upstream-display"),
  statOriginal: document.getElementById("stat-original"),
  statProjected: document.getElementById("stat-projected"),
  statProjectedRequests: document.getElementById("stat-projected-requests"),
  statTotal: document.getElementById("stat-total"),
  gaugeCount: document.getElementById("gauge-count"),
  gaugeNativeCount: document.getElementById("gauge-native-count"),
  gaugeFoldedCount: document.getElementById("gauge-folded-count"),
  runGauge: document.getElementById("run-gauge"),
  selfTestButton: document.getElementById("self-test-button"),
  heroTestButton: document.getElementById("hero-test-button"),
  selfTestBadge: document.getElementById("self-test-badge"),
  selfTestTime: document.getElementById("self-test-time"),
  selfTestSummary: document.getElementById("self-test-summary"),
  testCases: document.getElementById("test-cases"),
  refreshButton: document.getElementById("refresh-button"),
  clearEvents: document.getElementById("clear-events"),
  eventRows: document.getElementById("event-rows"),
  emptyState: document.getElementById("empty-state"),
  toast: document.getElementById("toast"),
};

const SVG_NS = "http://www.w3.org/2000/svg";
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, String(value));
  }
  return node;
}

async function fetchJson(url, options) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Accept: "application/json",
      ...(options?.headers ?? {}),
    },
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // The status below is more useful than a JSON parse error.
  }

  if (!response.ok) {
    const message =
      payload?.error?.message ??
      payload?.error?.code ??
      `请求失败（HTTP ${response.status}）`;
    const error = new Error(message);
    error.status = response.status;
    error.payload = payload;
    throw error;
  }

  return payload;
}

function showToast(message, { error = false } = {}) {
  if (!els.toast) {
    return;
  }
  window.clearTimeout(state.toastTimer);
  els.toast.textContent = message;
  els.toast.classList.toggle("is-error", error);
  els.toast.classList.add("is-visible");
  state.toastTimer = window.setTimeout(() => {
    els.toast.classList.remove("is-visible");
  }, 3600);
}

function setSaveStatus(text, kind = "") {
  els.saveStatus.textContent = text;
  els.saveStatus.classList.toggle("is-ok", kind === "ok");
  els.saveStatus.classList.toggle("is-error", kind === "error");
}

function formatNumber(value) {
  return typeof value === "number" ? String(value) : "—";
}

function formatDuration(ms) {
  if (typeof ms !== "number" || Number.isNaN(ms)) {
    return "—";
  }
  if (ms < 1000) {
    return `${ms} ms`;
  }
  return `${(ms / 1000).toFixed(1)} s`;
}

function formatBytes(bytes) {
  if (typeof bytes !== "number" || bytes <= 0) {
    return "—";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  const now = new Date();
  const time = date.toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  if (date.toDateString() === now.toDateString()) {
    return time;
  }
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${time}`;
}

function updateStatus(data) {
  const configured = Boolean(data.status?.configured);
  const last = data.stats?.last;
  const lastFailed =
    last &&
    ((typeof last.status === "number" && last.status >= 400) || Boolean(last.code));

  els.railLed.classList.remove("is-ok", "is-warn", "is-error");
  if (!configured) {
    els.railLed.classList.add("is-warn");
    els.railStateText.textContent = "等待配置上游";
    els.topbarState.textContent = "未配置上游";
    return;
  }

  if (lastFailed) {
    els.railLed.classList.add("is-error");
    els.railStateText.textContent = "代理运行中 · 最近失败";
    els.topbarState.textContent = `上游 ${data.status.upstreamHost || "已配置"} · 最近失败`;
    return;
  }

  els.railLed.classList.add("is-ok");
  els.railStateText.textContent = last ? "代理运行中" : "代理就绪";
  els.topbarState.textContent = `上游 ${data.status.upstreamHost || "已配置"}`;
}

function updateStats(data) {
  const last = data.stats?.last;
  els.statOriginal.textContent = formatNumber(last?.originalRuns);
  els.statProjected.textContent = formatNumber(last?.projectedRuns);
  els.statProjectedRequests.textContent = String(data.stats?.projectedRequests ?? 0);
  els.statTotal.textContent = String(data.stats?.requests ?? 0);
}

function updateLabels(data) {
  const maxRuns = data.config?.maxRuns ?? 99;
  for (const node of document.querySelectorAll(".js-max-runs")) {
    node.textContent = String(maxRuns);
  }

  if (els.proxyUrl) {
    els.proxyUrl.textContent = data.status?.proxyUrl ?? "http://127.0.0.1:8787/v1";
  }
  if (els.harnessSnippet) {
    els.harnessSnippet.textContent = [
      `baseURL: ${data.status?.proxyUrl ?? "http://127.0.0.1:8787/v1"}`,
      "api: openai-responses",
    ].join("\n");
  }
  if (els.upstreamDisplay) {
    els.upstreamDisplay.textContent = data.config?.upstream
      ? data.config.upstream
      : "未配置";
  }
  for (const node of document.querySelectorAll("[data-version]")) {
    node.textContent = data.version ?? "1.0.0";
  }

  drawGauge(maxRuns);
}

function fillForm(data) {
  if (state.formDirty) {
    return;
  }
  els.inputUpstream.value = data.config?.upstream ?? "";
  els.inputUserAgent.value = data.config?.userAgent ?? "";
  els.inputMaxRuns.value = String(data.config?.maxRuns ?? 99);
}

function drawGauge(maxRuns) {
  if (!els.runGauge) {
    return;
  }
  if (state.gaugeMax === maxRuns && els.runGauge.childElementCount > 0) {
    return;
  }
  state.gaugeMax = maxRuns;

  const left = 28;
  const right = 396;
  const baseline = 164;
  const count = 100;
  const spacing = (right - left) / (count - 1);
  const native = Math.max(0, Math.min(count, maxRuns));
  const folded = Math.max(0, count - native);
  const thresholdX =
    maxRuns >= count
      ? right
      : left + Math.max(0, maxRuns - 1) * spacing + spacing / 2;

  els.runGauge.replaceChildren();
  els.runGauge.setAttribute(
    "aria-label",
    `100 个 assistant run，前 ${native} 个保持原生，${folded} 个折叠进第 ${Math.min(maxRuns, count)} 轮`,
  );

  const rail = svgEl("line", {
    x1: left - 4,
    x2: right + 4,
    y1: baseline,
    y2: baseline,
    class: "gauge-rail-line",
  });
  els.runGauge.append(rail);

  for (let index = 0; index < count; index += 1) {
    const x = left + index * spacing;
    const isFolded = index >= native;
    const tick = svgEl("line", {
      x1: x,
      x2: x,
      y1: baseline - (isFolded ? 48 : 76),
      y2: baseline,
      class: isFolded ? "gauge-tick is-folded" : "gauge-tick",
    });
    els.runGauge.append(tick);
  }

  if (folded > 0) {
    const threshold = svgEl("line", {
      x1: thresholdX,
      x2: thresholdX,
      y1: 58,
      y2: 190,
      class: "gauge-threshold",
    });
    els.runGauge.append(threshold);

    const thresholdLabel = svgEl("text", {
      x: thresholdX,
      y: 48,
      "text-anchor": "middle",
      class: "gauge-label is-strong",
    });
    thresholdLabel.textContent = String(maxRuns);
    els.runGauge.append(thresholdLabel);

    const arcEndX = Math.min(414, thresholdX + 16);
    const arc = svgEl("path", {
      d: `M ${right} 116 C ${right} 84, ${arcEndX} 84, ${arcEndX} 66`,
      class: "gauge-fold-arc",
    });
    els.runGauge.append(arc);

    const foldLabel = svgEl("text", {
      x: Math.min(418, arcEndX + 3),
      y: 58,
      "text-anchor": "end",
      class: "gauge-label",
    });
    foldLabel.textContent = "suffix";
    els.runGauge.append(foldLabel);
  }

  const startLabel = svgEl("text", {
    x: left,
    y: baseline + 20,
    "text-anchor": "start",
    class: "gauge-label",
  });
  startLabel.textContent = "01";
  els.runGauge.append(startLabel);

  const endLabel = svgEl("text", {
    x: right,
    y: baseline + 20,
    "text-anchor": "end",
    class: "gauge-label",
  });
  endLabel.textContent = "100";
  els.runGauge.append(endLabel);

  els.gaugeCount.textContent = `100 → ${Math.min(maxRuns, count)}`;
  els.gaugeNativeCount.textContent = String(native);
  els.gaugeFoldedCount.textContent = String(folded);
}

function renderEvents(events) {
  const list = Array.isArray(events) ? events : [];
  els.eventRows.replaceChildren();
  els.emptyState.hidden = list.length > 0;
  const table = document.querySelector(".log-table");
  if (table) {
    table.hidden = list.length === 0;
  }

  const fragment = document.createDocumentFragment();
  for (const event of list) {
    const row = document.createElement("tr");

    const time = createEl("td", "cell-time", formatTime(event.timestamp));
    time.title = event.timestamp ?? "";
    row.append(time);

    const path = createEl("td", "cell-path", event.path ?? "—");
    path.title = event.path ?? "";
    row.append(path);

    const runsCell = document.createElement("td");
    if (
      typeof event.originalRuns === "number" ||
      typeof event.projectedRuns === "number"
    ) {
      const runs = createEl("span", "runs");
      runs.append(document.createTextNode(formatNumber(event.originalRuns)));
      runs.append(createEl("span", "run-arrow", "→"));
      runs.append(
        createEl("span", "run-sent", formatNumber(event.projectedRuns)),
      );
      runsCell.append(runs);
    } else {
      runsCell.append(document.createTextNode("—"));
    }
    row.append(runsCell);

    const statusCell = document.createElement("td");
    const failed =
      (typeof event.status === "number" && event.status >= 500) ||
      Boolean(event.code);
    const warned =
      !failed &&
      ((typeof event.status === "number" && event.status >= 400) ||
        event.status === 499);
    const badge = createEl(
      "span",
      `status-badge ${failed ? "status-error" : warned ? "status-warn" : "status-ok"}`,
      event.status === undefined || event.status === null
        ? "ERR"
        : String(event.status),
    );
    statusCell.append(badge);
    if (event.code) {
      statusCell.append(createEl("div", "event-code", event.code));
    }
    row.append(statusCell);

    const duration = createEl("td", "", formatDuration(event.durationMs));
    row.append(duration);

    let bytesText = formatBytes(event.projectedBytes ?? event.requestBytes);
    if (
      typeof event.requestBytes === "number" &&
      typeof event.projectedBytes === "number" &&
      event.projectedBytes !== event.requestBytes
    ) {
      bytesText = `${formatBytes(event.requestBytes)} → ${formatBytes(event.projectedBytes)}`;
    }
    row.append(createEl("td", "", bytesText));

    fragment.append(row);
  }

  els.eventRows.append(fragment);
}

function renderState(data) {
  state.data = data;
  fillForm(data);
  updateStatus(data);
  updateStats(data);
  updateLabels(data);
  renderEvents(data.events);
}

async function loadState({ silent = false } = {}) {
  try {
    const data = await fetchJson("/api/state");
    state.loadFailed = false;
    renderState(data);
  } catch (error) {
    state.loadFailed = true;
    els.railLed.classList.remove("is-ok", "is-warn", "is-error");
    els.railLed.classList.add("is-error");
    els.railStateText.textContent = "控制台连接中断";
    els.topbarState.textContent = "API 不可达";
    if (!silent) {
      showToast(error.message || "无法读取控制台状态", { error: true });
    }
  }
}

function validateFormValues(values) {
  if (values.upstream) {
    let url;
    try {
      url = new URL(values.upstream);
    } catch {
      return "上游地址不是有效的 URL。";
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "上游地址只支持 http:// 或 https://。";
    }
    if (url.username || url.password) {
      return "不要把账号或密钥写在 URL 里。";
    }
  }

  if (values.userAgent && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.+-]+(?:\s+.*)?$/.test(values.userAgent)) {
    return "User-Agent 必须是 product/version 形式。";
  }

  if (
    !Number.isInteger(values.maxRuns) ||
    values.maxRuns < 1 ||
    values.maxRuns > 999
  ) {
    return "最大 runs 必须是 1 到 999 之间的整数。";
  }

  return "";
}

async function saveConfig(event) {
  event.preventDefault();
  const values = {
    upstream: els.inputUpstream.value.trim(),
    userAgent: els.inputUserAgent.value.trim(),
    maxRuns: Number(els.inputMaxRuns.value),
  };

  const validationError = validateFormValues(values);
  if (validationError) {
    setSaveStatus(validationError, "error");
    showToast(validationError, { error: true });
    return;
  }

  els.saveButton.disabled = true;
  els.saveButton.textContent = "保存中…";
  setSaveStatus("正在写入配置", "");

  try {
    const payload = await fetchJson("/api/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(values),
    });
    state.formDirty = false;
    setSaveStatus("已保存 · 下一请求生效", "ok");
    showToast("设置已保存，下一请求生效。");
    renderState(payload.state);
  } catch (error) {
    setSaveStatus(error.message || "保存失败", "error");
    showToast(error.message || "保存失败", { error: true });
  } finally {
    els.saveButton.disabled = false;
    els.saveButton.textContent = "保存设置";
  }
}

function renderSelfTest(result) {
  if (!result) {
    return;
  }

  const cases = Array.isArray(result.cases) ? result.cases : [];
  els.selfTestBadge.textContent = result.ok ? "PASS" : "FAIL";
  els.selfTestBadge.classList.remove("badge-neutral", "badge-pass", "badge-fail");
  els.selfTestBadge.classList.add(result.ok ? "badge-pass" : "badge-fail");
  els.selfTestTime.textContent = result.ranAt ? formatTime(result.ranAt) : "";
  els.selfTestSummary.textContent = result.ok
    ? `以 maxRuns=${result.maxRuns} 检查：条目数量、原生前缀和正文顺序保持不变。`
    : "自检未通过。请先检查下方的失败项，再接入上游。";

  els.testCases.replaceChildren();
  for (const testCase of cases) {
    const card = createEl(
      "div",
      `test-case ${testCase.ok ? "is-pass" : "is-fail"}`,
    );
    const head = createEl("div", "test-case-head");
    head.append(createEl("span", "", testCase.label));
    head.append(createEl("span", "", testCase.ok ? "PASS" : "FAIL"));
    card.append(head);

    const list = document.createElement("dl");
    const items = [
      ["原始", testCase.originalRuns],
      ["发送", testCase.projectedRuns],
      ["条目", `${testCase.itemsBefore} → ${testCase.itemsAfter}`],
      ["折叠起点", testCase.foldStart],
    ];
    for (const [label, value] of items) {
      const term = createEl("dt", "", label);
      const detail = createEl("dd", "", String(value));
      list.append(term, detail);
    }
    card.append(list);
    els.testCases.append(card);
  }
}

async function runSelfTest({ scroll = false } = {}) {
  if (scroll) {
    document.getElementById("selftest")?.scrollIntoView({
      behavior: reducedMotion.matches ? "auto" : "smooth",
      block: "start",
    });
  }

  els.selfTestButton.disabled = true;
  els.heroTestButton.disabled = true;
  const previousLabel = els.selfTestButton.textContent;
  els.selfTestButton.textContent = "运行中…";

  try {
    const result = await fetchJson("/api/self-test", { method: "POST" });
    renderSelfTest(result);
    showToast(result.ok ? "本地自检通过。" : "本地自检未通过。", {
      error: !result.ok,
    });
  } catch (error) {
    els.selfTestBadge.textContent = "ERROR";
    els.selfTestBadge.classList.remove("badge-neutral", "badge-pass", "badge-fail");
    els.selfTestBadge.classList.add("badge-fail");
    els.selfTestSummary.textContent = error.message || "自检请求失败。";
    els.testCases.replaceChildren();
    showToast(error.message || "自检请求失败", { error: true });
  } finally {
    els.selfTestButton.disabled = false;
    els.heroTestButton.disabled = false;
    els.selfTestButton.textContent = previousLabel;
  }
}

async function clearEvents() {
  if (!window.confirm("清空当前显示的请求记录？这不会影响上游数据。")) {
    return;
  }
  try {
    await fetchJson("/api/events/clear", { method: "POST" });
    await loadState({ silent: true });
    showToast("请求记录已清空。");
  } catch (error) {
    showToast(error.message || "清空失败", { error: true });
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  }
}

function bindCopyButtons() {
  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-copy-target], [data-copy-text]");
    if (!button) {
      return;
    }
    const targetId = button.getAttribute("data-copy-target");
    const text = button.getAttribute("data-copy-text") ?? document.getElementById(targetId)?.textContent ?? "";
    if (!text) {
      return;
    }
    const copied = await copyText(text);
    showToast(copied ? "已复制到剪贴板。" : "复制失败，请手动选择文本。", {
      error: !copied,
    });
  });
}

function bindEvents() {
  els.configForm.addEventListener("submit", saveConfig);

  for (const input of [els.inputUpstream, els.inputUserAgent, els.inputMaxRuns]) {
    input.addEventListener("input", () => {
      state.formDirty = true;
      setSaveStatus("有未保存的修改", "");
    });
  }

  els.refreshButton.addEventListener("click", async () => {
    els.refreshButton.disabled = true;
    await loadState();
    els.refreshButton.disabled = false;
  });

  els.selfTestButton.addEventListener("click", () => runSelfTest());
  els.heroTestButton.addEventListener("click", () => runSelfTest({ scroll: true }));
  els.clearEvents.addEventListener("click", clearEvents);
  bindCopyButtons();
}

function init() {
  bindEvents();
  drawGauge(99);
  loadState();
  window.setInterval(() => {
    if (!document.hidden) {
      loadState({ silent: true });
    }
  }, 2500);
}

init();