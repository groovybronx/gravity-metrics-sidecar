const params = new URLSearchParams(window.location.search);

const state = {
  selectedConvId: "",
  contextLimitOverride: "",
  activeTab: "overview",
  timer: null,
  pollDelayMs: 8000,
  consecutiveErrors: 0,
  pollCycle: 0,
  requestSeq: 0,
  conversations: [],
  stepsFilter: "ALL",
  openSteps: new Set(),
  injTagFilter: "ALL",
  openInjections: new Set(),
  lastInjectionsKey: "",
  lastInjectionsData: [],
  lastConvSelectSig: "",
  lastQuotaSig: "",
  lastStepsSig: "",
  lastTimelineSig: "",
  lastTimelineLen: 0,
  lastSnapshot: null,
};

const el = (id) => document.getElementById(id);

function formatNumber(n) {
  return new Intl.NumberFormat("en-US").format(Number(n) || 0);
}

function formatCompact(n) {
  const num = Number(n) || 0;
  const abs = Math.abs(num);
  const sign = num < 0 ? "-" : "";
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  return String(num);
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return `${min}m ${remSec}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;

  const d = new Date(ts);
  const now = new Date();
  const timeStr = d.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfYesterday = startOfToday - 86_400_000;

  if (ts >= startOfToday) return `${Math.floor(diff / 3_600_000)}h ago`;
  if (ts >= startOfYesterday) return `Yesterday ${timeStr}`;

  const dateStr = d.toLocaleDateString([], { month: "short", day: "numeric" });
  return `${dateStr}, ${timeStr}`;
}

function normalizeModelName(name) {
  return String(name || "")
    .toLowerCase()
    .trim()
    .replace(/^models\//, "")
    .replace(/(?:[-_:]|\s*\()(?:low|medium|high|minimal|thinking)\)?$/i, "")
    .trim();
}

function makeRowInteractive(row, onActivate) {
  row.setAttribute("role", "button");
  row.setAttribute("tabindex", "0");
  row.addEventListener("click", onActivate);
  row.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onActivate();
    }
  });
}

async function copyToClipboard(text, btn, feedbackText) {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      const prevText = btn.textContent;
      const prevTitle = btn.title;
      btn.classList.add("is-copied");
      if (feedbackText) btn.textContent = feedbackText;
      btn.title = "Copied!";
      setTimeout(() => {
        btn.classList.remove("is-copied");
        if (feedbackText) btn.textContent = prevText;
        btn.title = prevTitle;
      }, 1400);
    }
  } catch {
    // Ignore clipboard errors in restricted contexts
  }
}

function defaultConvId() {
  return window.sidecar?.conversationId || params.get("conversationId") || "";
}

function activeConvId() {
  return state.selectedConvId || defaultConvId();
}

async function fetchJson(url) {
  const fetcher = window.sidecar?.fetch
    ? window.sidecar.fetch.bind(window.sidecar)
    : fetch;
  const res = await fetcher(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function renderRunState(cs, model) {
  const statusEl = el("run-status");
  const titleEl = el("conv-title");
  const modelEl = el("model-name");
  const backBtn = el("back-to-parent-btn");
  const conv = cs?.conversation;

  modelEl.textContent = model || "Unknown model";

  const parentId = conv?.metadata?.parentConversationId || "";
  if (parentId) {
    backBtn.dataset.parentId = parentId;
    backBtn.classList.remove("hidden");
  } else {
    delete backBtn.dataset.parentId;
    backBtn.classList.add("hidden");
  }

  if (conv) {
    titleEl.textContent =
      conv.annotations?.title || conv.state?.summary || conv.id;
    const rs = conv.state?.runState || "";
    if (rs === "RUN_STATE_RUNNING") {
      statusEl.textContent = "Running";
      statusEl.className = "status-text is-running";
    } else if (rs === "RUN_STATE_CANCELLING") {
      statusEl.textContent = "Cancelling";
      statusEl.className = "status-text";
    } else {
      statusEl.textContent = "Idle";
      statusEl.className = "status-text";
    }
  } else {
    titleEl.textContent = activeConvId()
      ? `Session ${activeConvId().slice(0, 8)}`
      : "Context & Metrics";
    statusEl.textContent =
      cs?.available === false ? "Local transcript" : "Ready";
    statusEl.className = "status-text";
  }
}

function renderContextAndKpis(metrics) {
  const heroEl = el("hero-metric");
  const satBadge = el("ctx-saturation-badge");

  if (!metrics) {
    el("ctx-percent").textContent = "0.0%";
    el("ctx-bar-cache").style.width = "0%";
    el("ctx-bar-input").style.width = "0%";
    el("ctx-ratio").textContent = "0 / 1,000,000";
    el("cache-hit").textContent = "Cache hit 0%";
    el("cur-cache").textContent = "0";
    el("cur-input").textContent = "0";
    el("cur-output").textContent = "0";
    el("cur-thinking").textContent = "0";
    el("kpi-total").textContent = "0";
    el("kpi-in-out").textContent = "0 in, 0 out";
    el("kpi-cache").textContent = "0";
    el("kpi-cache-rate").textContent = "0% hit rate";
    el("kpi-steps").textContent = "0";
    el("kpi-turns").textContent = "0 user, 0 model";
    el("kpi-tools").textContent = "0";
    el("kpi-duration").textContent = "0s elapsed";
    heroEl.classList.remove("is-warning", "is-danger");
    satBadge.className = "saturation-badge hidden";
    satBadge.textContent = "";
    return;
  }

  const { context, totals, timing } = metrics;
  const limit = context.contextLimit || 1_000_000;
  const limitKnown = context.contextLimitKnown !== false;
  const cachePct = Math.min(
    100,
    (context.currentCacheReadTokens / limit) * 100,
  );
  const inputPct = Math.min(
    100 - cachePct,
    (context.currentInputTokens / limit) * 100,
  );

  el("ctx-percent").textContent = limitKnown
    ? `${context.contextUsagePercent.toFixed(1)}%`
    : `~${context.contextUsagePercent.toFixed(1)}% (est.)`;
  el("ctx-bar-cache").style.width = `${cachePct.toFixed(2)}%`;
  el("ctx-bar-input").style.width = `${inputPct.toFixed(2)}%`;
  el("ctx-ratio").textContent = limitKnown
    ? `${formatNumber(context.currentContextTokens)} / ${formatNumber(limit)}`
    : `${formatNumber(context.currentContextTokens)} / ~${formatNumber(limit)} (est.)`;
  el("cache-hit").textContent = `Cache hit ${totals.cacheHitRate}%`;

  heroEl.classList.remove("is-warning", "is-danger");
  if (!limitKnown) {
    satBadge.className = "saturation-badge hidden";
    satBadge.textContent = "";
  } else if (context.isOverLimit || context.contextUsagePercent >= 95) {
    heroEl.classList.add("is-danger");
    satBadge.className = "saturation-badge saturation-badge--danger";
    satBadge.textContent = context.isOverLimit
      ? "Over limit · /compact"
      : "Critical · /compact";
  } else if (context.contextUsagePercent >= 80) {
    heroEl.classList.add("is-warning");
    satBadge.className = "saturation-badge saturation-badge--warning";
    satBadge.textContent = "Consider /compact";
  } else {
    satBadge.className = "saturation-badge hidden";
    satBadge.textContent = "";
  }

  el("cur-cache").textContent = formatCompact(context.currentCacheReadTokens);
  el("cur-input").textContent = formatCompact(context.currentInputTokens);
  el("cur-output").textContent = formatCompact(context.currentOutputTokens);
  el("cur-thinking").textContent = formatCompact(
    context.currentThinkingTokens ?? totals.thinkingTokens ?? 0,
  );

  el("kpi-total").textContent = formatCompact(totals.totalTokens);
  const thinkingPart =
    totals.thinkingTokens > 0
      ? ` (${formatCompact(totals.thinkingTokens)} think)`
      : "";
  el("kpi-in-out").textContent =
    `${formatCompact(totals.inputTokens + totals.cacheReadTokens)} in, ${formatCompact(totals.outputTokens)} out${thinkingPart}`;
  el("kpi-cache").textContent = formatCompact(totals.cacheReadTokens);
  el("kpi-cache-rate").textContent = `${totals.cacheHitRate}% hit rate`;
  el("kpi-steps").textContent = formatNumber(totals.stepsCount);
  el("kpi-turns").textContent =
    `${totals.userTurns} user, ${totals.plannerTurns} model`;
  el("kpi-tools").textContent = formatNumber(totals.toolCallsCount);
  el("kpi-duration").textContent =
    timing.activeDurationMs != null
      ? `${formatDuration(timing.activeDurationMs)} active · ${formatDuration(timing.durationMs)} elapsed`
      : `${formatDuration(timing.durationMs)} elapsed`;
}

function formatResetTime(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "resetting";
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `resets in ${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `resets in ${hr}h ${remMin}m`;
}

function quotaStrokeColor(pct) {
  if (pct > 50) return "var(--gm-success)";
  if (pct >= 20) return "var(--gm-warning)";
  return "var(--gm-error)";
}

const GAUGE_R = 44;
const GAUGE_ARC_LEN = Math.PI * GAUGE_R;

function createSemiGauge({
  label,
  pct,
  centerText,
  subText = "",
  isActive = false,
}) {
  const clamped = Math.max(0, Math.min(100, pct));
  const item = document.createElement("div");
  item.className = isActive ? "quota-gauge is-active" : "quota-gauge";

  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 120 70");
  svg.setAttribute("class", "semi-gauge-svg");
  svg.setAttribute("aria-hidden", "true");

  const offset = GAUGE_ARC_LEN * (1 - clamped / 100);
  const d = `M ${60 - GAUGE_R} 58 A ${GAUGE_R} ${GAUGE_R} 0 0 1 ${60 + GAUGE_R} 58`;

  const track = document.createElementNS(svgNS, "path");
  track.setAttribute("d", d);
  track.setAttribute("class", "semi-gauge-track");

  const fill = document.createElementNS(svgNS, "path");
  fill.setAttribute("d", d);
  fill.setAttribute("class", "semi-gauge-fill");
  fill.setAttribute("stroke", quotaStrokeColor(clamped));
  fill.setAttribute("stroke-dasharray", GAUGE_ARC_LEN.toFixed(2));
  fill.setAttribute("stroke-dashoffset", offset.toFixed(2));

  const valText = document.createElementNS(svgNS, "text");
  valText.setAttribute("x", "60");
  valText.setAttribute("y", "53");
  valText.setAttribute("text-anchor", "middle");
  valText.setAttribute("class", "semi-gauge-value");
  valText.textContent = centerText;

  svg.appendChild(track);
  svg.appendChild(fill);
  svg.appendChild(valText);

  const labelEl = document.createElement("div");
  labelEl.className = "quota-gauge-label";
  const labelText = document.createElement("span");
  labelText.textContent = label;
  labelEl.appendChild(labelText);

  const pill = document.createElement("span");
  pill.className = isActive ? "quota-active-pill" : "quota-active-pill hidden";
  pill.textContent = "Active";
  labelEl.appendChild(pill);

  const subEl = document.createElement("div");
  subEl.className = subText ? "quota-gauge-sub" : "quota-gauge-sub hidden";
  subEl.textContent = subText;

  item.appendChild(svg);
  item.appendChild(labelEl);
  item.appendChild(subEl);

  return item;
}

function updateSemiGauge(
  item,
  { pct, centerText, subText = "", isActive = false },
) {
  const clamped = Math.max(0, Math.min(100, pct));
  const offset = GAUGE_ARC_LEN * (1 - clamped / 100);

  item.classList.toggle("is-active", isActive);
  const fill = item.querySelector(".semi-gauge-fill");
  if (fill) {
    fill.setAttribute("stroke", quotaStrokeColor(clamped));
    fill.setAttribute("stroke-dashoffset", offset.toFixed(2));
  }
  const valText = item.querySelector(".semi-gauge-value");
  if (valText) valText.textContent = centerText;

  const pill = item.querySelector(".quota-active-pill");
  if (pill) pill.classList.toggle("hidden", !isActive);

  const subEl = item.querySelector(".quota-gauge-sub");
  if (subEl) {
    subEl.textContent = subText;
    subEl.classList.toggle("hidden", !subText);
  }
}

function renderQuota(userQuota, currentModel) {
  const container = el("quota-content");
  const planBadge = el("quota-plan");

  if (!userQuota || !userQuota.available) {
    state.lastQuotaSig = "";
    container.replaceChildren();
    planBadge.classList.add("hidden");
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = userQuota?.error
      ? `Quota unavailable (${userQuota.error})`
      : "Quota unavailable.";
    container.appendChild(p);
    return;
  }

  if (userQuota.planName) {
    planBadge.textContent = userQuota.planName;
    planBadge.classList.remove("hidden");
  } else {
    planBadge.classList.add("hidden");
  }

  const models = userQuota.models || [];
  const normalizedCurrent = normalizeModelName(currentModel);
  const isModelMatch = (m) =>
    Boolean(normalizedCurrent) &&
    ((m.modelIds || []).some(
      (id) => normalizeModelName(id) === normalizedCurrent,
    ) ||
      (m.modelAliases || []).some(
        (al) => normalizeModelName(al) === normalizedCurrent,
      ) ||
      normalizeModelName(m.label) === normalizedCurrent);

  const sorted = [...models].sort((a, b) => {
    const aMatch = isModelMatch(a) ? 0 : 1;
    const bMatch = isModelMatch(b) ? 0 : 1;
    return aMatch - bMatch;
  });

  const gaugeItems = [];
  for (const m of sorted) {
    const resetLabel = formatResetTime(m.resetTime);
    gaugeItems.push({
      key: `m:${m.label || (m.modelIds || []).join(",")}`,
      label: m.label,
      pct: m.remainingPercent,
      centerText: `${m.remainingPercent.toFixed(0)}%`,
      subText: resetLabel || "Quota remaining",
      isActive: isModelMatch(m),
    });
  }

  for (const [key, title, c] of [
    ["__prompt_credits__", "Prompt credits", userQuota.promptCredits],
    ["__flow_credits__", "Flow credits", userQuota.flowCredits],
  ]) {
    if (!c) continue;
    const pct = c.monthly > 0 ? (c.available / c.monthly) * 100 : 0;
    gaugeItems.push({
      key,
      label: title,
      pct,
      centerText: formatCompact(c.available),
      subText: `of ${formatCompact(c.monthly)}`,
      isActive: false,
    });
  }

  if (gaugeItems.length === 0) {
    state.lastQuotaSig = "";
    container.replaceChildren();
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No model quota data returned.";
    container.appendChild(p);
    return;
  }

  const sig = gaugeItems.map((g) => g.key).join("|");
  const existingGrid = container.querySelector(".quota-grid");
  if (
    sig === state.lastQuotaSig &&
    existingGrid &&
    existingGrid.children.length === gaugeItems.length
  ) {
    gaugeItems.forEach((g, idx) => {
      updateSemiGauge(existingGrid.children[idx], g);
    });
    return;
  }

  state.lastQuotaSig = sig;
  container.replaceChildren();
  const grid = document.createElement("div");
  grid.className = "quota-grid";
  for (const g of gaugeItems) {
    grid.appendChild(createSemiGauge(g));
  }
  container.appendChild(grid);
}

function renderChart(timeline) {
  const container = el("chart-container");
  const label = el("chart-steps-label");

  if (!Array.isArray(timeline) || timeline.length === 0) {
    state.lastTimelineSig = "";
    state.lastTimelineLen = 0;
    container.replaceChildren();
    label.textContent = "0 steps";
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "Waiting for planner steps…";
    container.appendChild(p);
    return;
  }

  const sig = timeline
    .map(
      (s) =>
        `${s.stepIndex}:${s.contextTotal}:${s.cacheReadTokens}:${s.inputTokens}:${s.outputTokens}:${s.thinkingTokens || 0}:${s.isCompaction ? 1 : 0}:${s.isModelSwitch ? 1 : 0}:${s.model || ""}:${(s.tools || []).join(",")}`,
    )
    .join("|");

  if (sig === state.lastTimelineSig) return;
  const prevLen = state.lastTimelineLen;
  state.lastTimelineSig = sig;
  state.lastTimelineLen = timeline.length;

  container.replaceChildren();
  label.textContent = `${timeline.length} planner step${timeline.length === 1 ? "" : "s"}`;

  const h = 120;
  const padTop = 10;
  const padBottom = 8;
  const usableH = h - padTop - padBottom;
  const maxCtx = Math.max(1, ...timeline.map((s) => s.contextTotal));
  const barGap = 3;
  const barW = Math.max(
    4,
    Math.min(
      28,
      Math.floor((400 - barGap * timeline.length) / timeline.length),
    ),
  );
  const w = Math.max(400, timeline.length * (barW + barGap));

  const scrollWrap = document.createElement("div");
  scrollWrap.className = "chart-scroll";

  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  svg.setAttribute("class", "chart-svg");
  svg.style.width = w > 400 ? `${w}px` : "100%";

  const defs = document.createElementNS(svgNS, "defs");
  const makeGrad = (id, topColor, bottomColor) => {
    const grad = document.createElementNS(svgNS, "linearGradient");
    grad.setAttribute("id", id);
    grad.setAttribute("x1", "0");
    grad.setAttribute("y1", "0");
    grad.setAttribute("x2", "0");
    grad.setAttribute("y2", "1");
    const s1 = document.createElementNS(svgNS, "stop");
    s1.setAttribute("offset", "0%");
    s1.setAttribute("stop-color", topColor);
    const s2 = document.createElementNS(svgNS, "stop");
    s2.setAttribute("offset", "100%");
    s2.setAttribute("stop-color", bottomColor);
    grad.appendChild(s1);
    grad.appendChild(s2);
    return grad;
  };
  defs.appendChild(
    makeGrad(
      "gmGradCache",
      "var(--gm-cache)",
      "color-mix(in srgb, var(--gm-cache) 55%, var(--gm-primary))",
    ),
  );
  defs.appendChild(
    makeGrad(
      "gmGradInput",
      "var(--gm-input)",
      "color-mix(in srgb, var(--gm-input) 60%, var(--gm-output))",
    ),
  );
  svg.appendChild(defs);

  for (const frac of [0.25, 0.5, 0.75, 1]) {
    const y = padTop + usableH * (1 - frac);
    const line = document.createElementNS(svgNS, "line");
    line.setAttribute("x1", "0");
    line.setAttribute("x2", String(w));
    line.setAttribute("y1", String(y));
    line.setAttribute("y2", String(y));
    line.setAttribute("stroke", "var(--gm-border)");
    line.setAttribute("stroke-width", "1");
    svg.appendChild(line);
  }

  const tooltip = document.createElement("div");
  tooltip.className = "chart-tooltip hidden";
  const tooltipMain = document.createElement("div");
  tooltipMain.className = "chart-tooltip-main";
  const tooltipSub = document.createElement("div");
  tooltipSub.className = "chart-tooltip-sub";
  const tooltipExtra = document.createElement("div");
  tooltipExtra.className = "chart-tooltip-extra hidden";
  tooltip.appendChild(tooltipMain);
  tooltip.appendChild(tooltipSub);
  tooltip.appendChild(tooltipExtra);

  const showTooltip = (step, idx, group, topBarEl) => {
    const delta = Number(step.contextDelta) || 0;
    const deltaText =
      idx > 0 ? ` (${delta >= 0 ? "+" : ""}${formatCompact(delta)})` : "";
    const compText = step.isCompaction ? " · Compaction" : "";
    tooltipMain.textContent = `Step ${step.stepIndex}: ${formatNumber(step.contextTotal)} ctx${deltaText}${compText}`;

    const thinkText =
      step.thinkingTokens > 0
        ? ` · ${formatCompact(step.thinkingTokens)} think`
        : "";
    tooltipSub.textContent = `${formatCompact(step.cacheReadTokens)} cache + ${formatCompact(step.inputTokens)} in · ${formatCompact(step.outputTokens)} out${thinkText}`;

    const extraParts = [];
    if (step.isModelSwitch && step.model) {
      extraParts.push(`Model → ${step.model}`);
    }
    if (Array.isArray(step.tools) && step.tools.length > 0) {
      const shown = step.tools.slice(0, 4).join(", ");
      const more = step.tools.length > 4 ? ` +${step.tools.length - 4}` : "";
      extraParts.push(`Tools: ${shown}${more}`);
    }
    if (extraParts.length > 0) {
      tooltipExtra.textContent = extraParts.join(" · ");
      tooltipExtra.classList.remove("hidden");
    } else {
      tooltipExtra.classList.add("hidden");
    }

    tooltip.classList.remove("hidden", "is-below");

    const cRect = container.getBoundingClientRect();
    const gRect = group.getBoundingClientRect();
    const bRect = topBarEl.getBoundingClientRect();

    const barCenterX = gRect.left - cRect.left + gRect.width / 2;
    const barTop = bRect.top - cRect.top;
    const barBottom = bRect.bottom - cRect.top;

    const halfW = tooltip.offsetWidth / 2;
    const clampedX = Math.max(
      halfW + 4,
      Math.min(cRect.width - halfW - 4, barCenterX),
    );
    tooltip.style.left = `${clampedX}px`;

    if (barTop - tooltip.offsetHeight - 8 < 4) {
      tooltip.classList.add("is-below");
      tooltip.style.top = `${Math.min(cRect.height + 4, barBottom + 6)}px`;
    } else {
      tooltip.style.top = `${Math.max(0, barTop - 6)}px`;
    }
  };

  timeline.forEach((step, idx) => {
    const x = idx * (barW + barGap);
    const totalH = Math.max(2, (step.contextTotal / maxCtx) * usableH);
    const cacheH =
      (step.cacheReadTokens / Math.max(1, step.contextTotal)) * totalH;
    const inputH = totalH - cacheH;
    const yBase = h - padBottom;
    const yTop = yBase - cacheH - inputH;

    const group = document.createElementNS(svgNS, "g");
    group.setAttribute("class", "chart-bar-group");
    group.setAttribute("tabindex", "0");
    group.setAttribute("role", "img");
    group.setAttribute(
      "aria-label",
      `Step ${step.stepIndex}: ${formatNumber(step.contextTotal)} context tokens`,
    );

    const hitRect = document.createElementNS(svgNS, "rect");
    hitRect.setAttribute("x", String(x));
    hitRect.setAttribute("y", "0");
    hitRect.setAttribute("width", String(barW + barGap));
    hitRect.setAttribute("height", String(h));
    hitRect.setAttribute("fill", "transparent");

    const rectCache = document.createElementNS(svgNS, "rect");
    rectCache.setAttribute("class", "chart-bar");
    rectCache.setAttribute("x", String(x));
    rectCache.setAttribute("y", String(yBase - cacheH));
    rectCache.setAttribute("width", String(barW));
    rectCache.setAttribute("height", String(cacheH));
    rectCache.setAttribute("fill", "url(#gmGradCache)");
    rectCache.setAttribute("rx", "1.5");

    const rectInput = document.createElementNS(svgNS, "rect");
    rectInput.setAttribute("class", "chart-bar");
    rectInput.setAttribute("x", String(x));
    rectInput.setAttribute("y", String(yTop));
    rectInput.setAttribute("width", String(barW));
    rectInput.setAttribute("height", String(inputH));
    rectInput.setAttribute("fill", "url(#gmGradInput)");
    rectInput.setAttribute("rx", "1.5");

    group.appendChild(hitRect);
    group.appendChild(rectCache);
    group.appendChild(rectInput);

    if (step.isCompaction) {
      const marker = document.createElementNS(svgNS, "circle");
      marker.setAttribute("cx", String(x + barW / 2));
      marker.setAttribute("cy", String(Math.max(3, yTop - 4)));
      marker.setAttribute("r", "2.5");
      marker.setAttribute("fill", "var(--gm-warning)");
      group.appendChild(marker);
    }

    if (step.isModelSwitch) {
      const marker = document.createElementNS(svgNS, "circle");
      marker.setAttribute("cx", String(x + barW / 2));
      marker.setAttribute("cy", String(yBase + 4));
      marker.setAttribute("r", "2.5");
      marker.setAttribute("fill", "var(--gm-output)");
      group.appendChild(marker);
    }

    const topBarEl = inputH > 0 ? rectInput : rectCache;
    group.addEventListener("mouseenter", () =>
      showTooltip(step, idx, group, topBarEl),
    );
    group.addEventListener("mousemove", () =>
      showTooltip(step, idx, group, topBarEl),
    );
    group.addEventListener("mouseleave", () => {
      tooltip.classList.add("hidden");
    });
    group.addEventListener("focus", () =>
      showTooltip(step, idx, group, topBarEl),
    );
    group.addEventListener("blur", () => {
      tooltip.classList.add("hidden");
    });

    svg.appendChild(group);
  });

  scrollWrap.appendChild(svg);
  container.appendChild(scrollWrap);
  container.appendChild(tooltip);

  if (
    timeline.length > prevLen &&
    scrollWrap.scrollWidth > scrollWrap.clientWidth
  ) {
    scrollWrap.scrollLeft = scrollWrap.scrollWidth;
  }
}

function renderMetadata(snapshot) {
  const list = el("meta-list");
  const csStatus = el("cs-status");
  list.replaceChildren();

  const cs = snapshot.conversationService;
  csStatus.textContent = cs?.available ? "Connected" : "Transcript only";

  const conv = cs?.conversation;
  const rows = [
    ["Conversation", snapshot.conversationId || "None"],
    ["Project", conv?.metadata?.projectId || "None"],
    ["Parent", conv?.metadata?.parentConversationId || "Root session"],
    [
      "Created",
      conv?.metadata?.createTime ||
        snapshot.metrics?.timing?.firstStepAt ||
        "Unknown",
    ],
    [
      "Updated",
      conv?.state?.updateTime ||
        snapshot.metrics?.timing?.lastStepAt ||
        "Unknown",
    ],
  ];

  for (const [k, v] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.className = "mono-inline";
    dd.textContent = String(v);
    list.appendChild(dt);
    list.appendChild(dd);
  }
}

function getStepFilters(timeline, growthAnalysis) {
  const spikeSet = new Set(
    (growthAnalysis?.topSpikes || []).map((s) => s.stepIndex),
  );
  const spikeThreshold = growthAnalysis?.spikeThreshold ?? 4000;
  return [
    { id: "ALL", label: `All (${timeline.length})` },
    {
      id: "SPIKES",
      label: `Spikes (${timeline.filter((s) => s.contextDelta >= spikeThreshold || spikeSet.has(s.stepIndex)).length})`,
    },
    {
      id: "CACHE_MISS",
      label: `Cache drops (${timeline.filter((s) => s.isCacheMiss).length})`,
    },
    {
      id: "UNBOUNDED",
      label: `Unbounded reads (${timeline.filter((s) => s.hasUnboundedRead).length})`,
    },
  ];
}

function renderSteps(metrics) {
  const timeline = metrics?.timeline || [];
  const analysis = metrics?.growthAnalysis || null;
  const countBadge = el("tab-steps-count");
  const driversCount = el("steps-drivers-count");
  const driversList = el("steps-drivers-list");
  const leversBox = el("steps-levers-box");
  const leversList = el("steps-levers-list");
  const summaryEl = el("steps-summary");
  const filtersEl = el("steps-filters");
  const chipsEl = el("steps-filter-chips");
  const toggleAllBtn = el("steps-toggle-all");
  const stepsList = el("steps-list");

  countBadge.textContent = String(timeline.length);

  const drivers = analysis?.drivers || [];
  const levers = analysis?.levers || [];
  driversCount.textContent = `${drivers.length} driver${drivers.length === 1 ? "" : "s"}`;

  driversList.replaceChildren();
  if (timeline.length === 0) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "Waiting for planner steps…";
    driversList.appendChild(p);
  } else if (drivers.length === 0) {
    const okRow = document.createElement("div");
    okRow.className = "driver-card severity-ok";
    const title = document.createElement("div");
    title.className = "driver-title";
    title.textContent = "Healthy context growth";
    const sub = document.createElement("div");
    sub.className = "driver-summary";
    sub.textContent =
      "No major unbounded reads, spike anomalies, or cache invalidations detected.";
    okRow.appendChild(title);
    okRow.appendChild(sub);
    driversList.appendChild(okRow);
  } else {
    for (const drv of drivers) {
      const card = document.createElement("div");
      card.className = `driver-card severity-${drv.severity || "medium"}`;

      const top = document.createElement("div");
      top.className = "row-top";

      const title = document.createElement("span");
      title.className = "driver-title";
      title.textContent = drv.title;

      const badge = document.createElement("span");
      badge.className = `driver-badge severity-${drv.severity || "medium"}`;
      badge.textContent =
        drv.tokensImpact > 0
          ? `${formatCompact(drv.tokensImpact)} tok`
          : drv.severity;

      top.appendChild(title);
      top.appendChild(badge);

      const summary = document.createElement("div");
      summary.className = "driver-summary";
      summary.textContent = drv.summary;

      card.appendChild(top);
      card.appendChild(summary);
      driversList.appendChild(card);
    }
  }

  leversList.replaceChildren();
  if (levers.length > 0) {
    leversBox.classList.remove("hidden");
    for (const lever of levers) {
      const li = document.createElement("li");
      li.textContent = lever;
      leversList.appendChild(li);
    }
  } else {
    leversBox.classList.add("hidden");
  }

  const avgDelta = analysis?.avgPositiveDelta ?? 0;
  summaryEl.textContent =
    timeline.length > 0
      ? `${timeline.length} step${timeline.length === 1 ? "" : "s"} · avg +${formatCompact(avgDelta)}/step`
      : "0 steps";

  if (timeline.length === 0) {
    state.lastStepsSig = "";
    filtersEl.classList.add("hidden");
    stepsList.replaceChildren();
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No planner steps recorded yet.";
    stepsList.appendChild(p);
    return;
  }

  filtersEl.classList.remove("hidden");
  const spikeThreshold = analysis?.spikeThreshold ?? 4000;
  const sig = `${state.stepsFilter}|${timeline.length}|${timeline[timeline.length - 1]?.contextTotal ?? 0}`;
  if (sig === state.lastStepsSig) return;
  state.lastStepsSig = sig;

  chipsEl.replaceChildren();
  for (const f of getStepFilters(timeline, analysis)) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className =
      state.stepsFilter === f.id ? "filter-chip is-active" : "filter-chip";
    chip.textContent = f.label;
    chip.addEventListener("click", () => {
      state.stepsFilter = f.id;
      state.lastStepsSig = "";
      renderSteps(state.lastSnapshot?.metrics);
    });
    chipsEl.appendChild(chip);
  }

  const filtered = timeline.filter((step) => {
    if (state.stepsFilter === "SPIKES")
      return step.contextDelta >= spikeThreshold;
    if (state.stepsFilter === "CACHE_MISS") return step.isCacheMiss;
    if (state.stepsFilter === "UNBOUNDED") return step.hasUnboundedRead;
    return true;
  });

  const allOpen =
    filtered.length > 0 &&
    filtered.every((s) => state.openSteps.has(s.stepIndex));
  toggleAllBtn.textContent = allOpen ? "Collapse all" : "Expand all";
  toggleAllBtn.onclick = () => {
    if (allOpen) {
      for (const s of filtered) state.openSteps.delete(s.stepIndex);
    } else {
      for (const s of filtered) state.openSteps.add(s.stepIndex);
    }
    state.lastStepsSig = "";
    renderSteps(state.lastSnapshot?.metrics);
  };

  stepsList.replaceChildren();
  if (filtered.length === 0) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No steps match the selected filter.";
    stepsList.appendChild(p);
    return;
  }

  for (const step of filtered) {
    const details = document.createElement("details");
    details.className = "step-card";
    if (state.openSteps.has(step.stepIndex)) {
      details.open = true;
    }
    details.addEventListener("toggle", () => {
      if (details.open) state.openSteps.add(step.stepIndex);
      else state.openSteps.delete(step.stepIndex);
    });

    const summary = document.createElement("summary");
    summary.className = "step-summary";

    const left = document.createElement("div");
    left.className = "step-summary-left";

    const stepNum = document.createElement("span");
    stepNum.className = "step-index mono-inline";
    stepNum.textContent = `Step ${step.stepIndex}`;

    const ctxSpan = document.createElement("span");
    ctxSpan.className = "step-ctx mono-inline";
    const ctxVal = document.createElement("span");
    ctxVal.className = "step-ctx-val";
    ctxVal.textContent = formatCompact(step.contextTotal);
    const ctxUnit = document.createElement("span");
    ctxUnit.className = "step-ctx-unit";
    ctxUnit.textContent = "ctx";
    ctxSpan.appendChild(ctxVal);
    ctxSpan.appendChild(ctxUnit);

    const deltaSpan = document.createElement("span");
    const deltaClass =
      step.contextDelta >= spikeThreshold
        ? "step-delta is-spike"
        : step.contextDelta < 0
          ? "step-delta is-drop"
          : step.contextDelta > 0
            ? "step-delta is-growth"
            : "step-delta is-zero";
    deltaSpan.className = `${deltaClass} mono-inline`;
    deltaSpan.textContent =
      step.contextDelta === 0
        ? "0 tok"
        : `${step.contextDelta > 0 ? "+" : ""}${formatCompact(step.contextDelta)} tok`;

    left.appendChild(stepNum);
    left.appendChild(ctxSpan);
    left.appendChild(deltaSpan);

    const right = document.createElement("div");
    right.className = "step-summary-right";

    const flags = [];
    if (step.hasUnboundedRead) flags.push(["Full read", "warn"]);
    if (step.isCacheMiss) flags.push(["Cache miss", "danger"]);
    if (step.isModelSwitch) flags.push(["Switch", "info"]);
    if (step.isCompaction) flags.push(["Compaction", "ok"]);

    for (const [label, kind] of flags) {
      const tag = document.createElement("span");
      tag.className = `step-tag tag-${kind}`;
      tag.textContent = label;
      right.appendChild(tag);
    }

    const cacheEl = document.createElement("span");
    cacheEl.className = "step-cache-rate mono-inline";
    cacheEl.textContent = `${step.cacheHitRate ?? 0}% cache`;
    right.appendChild(cacheEl);

    summary.appendChild(left);
    summary.appendChild(right);
    details.appendChild(summary);

    const body = document.createElement("div");
    body.className = "step-body";

    const breakdown = document.createElement("div");
    breakdown.className = "step-breakdown";

    const breakdownItems = [
      ["Cache", formatCompact(step.cacheReadTokens), "cache"],
      ["Uncached", formatCompact(step.inputTokens), "uncached"],
      ["Out", formatCompact(step.outputTokens), "out"],
    ];
    if (step.toolOutputTokens > 0) {
      breakdownItems.push([
        "Tool out",
        `~${formatCompact(step.toolOutputTokens)}`,
        "out",
      ]);
    }
    if (step.injectionTokens > 0) {
      breakdownItems.push([
        "Inj",
        `~${formatCompact(step.injectionTokens)}`,
        "tokens",
      ]);
    }
    if (step.contextDelta > 0 && step.unattributedTokens > 0) {
      breakdownItems.push([
        "Other",
        `~${formatCompact(step.unattributedTokens)}`,
        "tokens",
      ]);
    }

    for (const [label, value, tone] of breakdownItems) {
      const chip = document.createElement("span");
      chip.className = `step-metric-chip tone-${tone}`;

      const lbl = document.createElement("span");
      lbl.className = "step-metric-label";
      lbl.textContent = label;

      const val = document.createElement("span");
      val.className = "step-metric-val mono-inline";
      val.textContent = value;

      chip.appendChild(lbl);
      chip.appendChild(val);
      breakdown.appendChild(chip);
    }
    body.appendChild(breakdown);

    const causedTools = step.causedByTools || [];
    if (causedTools.length > 0) {
      const toolsTitle = document.createElement("div");
      toolsTitle.className = "step-subhead";
      toolsTitle.textContent = "Previous step tools (correlated):";
      body.appendChild(toolsTitle);

      const ul = document.createElement("ul");
      ul.className = "step-tools-list";
      for (const t of causedTools) {
        const li = document.createElement("li");
        const nameSpan = document.createElement("span");
        nameSpan.className = "mono-inline";
        const range =
          t.name === "read_file"
            ? t.bounded
              ? ` (L${t.startLine || 1}–L${t.endLine || "?"})`
              : " (full file)"
            : "";
        nameSpan.textContent = `${t.name}${t.target ? `: ${t.target}` : ""}${range}`;
        li.appendChild(nameSpan);
        if (t.name === "read_file" && !t.bounded) {
          const warn = document.createElement("span");
          warn.className = "step-tag tag-warn";
          warn.textContent = t.isSkillRead ? "SKILL.md" : "unbounded";
          li.appendChild(warn);
        }
        ul.appendChild(li);
      }
      body.appendChild(ul);
    }

    details.appendChild(body);
    stepsList.appendChild(details);
  }
}

function renderSubagents(snapshot) {
  const list = el("subagents-list");
  const countBadge = el("tab-subagents-count");
  list.replaceChildren();

  const children = snapshot.childConversations || [];
  const invoked = snapshot.metrics?.invokedSubagents || [];
  countBadge.textContent = String(children.length + invoked.length);

  if (children.length === 0 && invoked.length === 0) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No subagents invoked in this conversation.";
    list.appendChild(p);
    return;
  }

  if (children.length > 0) {
    for (const child of children) {
      const row = document.createElement("div");
      row.className = "flat-row clickable";
      makeRowInteractive(row, () => selectConversation(child.id));

      const top = document.createElement("div");
      top.className = "row-top";

      const title = document.createElement("span");
      title.className = "row-title";
      title.textContent = child.title;

      const meta = document.createElement("span");
      const running = child.runState === "RUN_STATE_RUNNING";
      meta.className = running ? "row-meta is-running" : "row-meta";
      meta.textContent = running ? "Running" : "Idle";

      top.appendChild(title);
      top.appendChild(meta);

      const sub = document.createElement("div");
      sub.className = "row-sub mono-inline";
      sub.textContent = child.metrics
        ? `${child.metrics.model || "model"} · ${formatCompact(child.metrics.currentContextTokens)} ctx · ${child.metrics.toolCallsCount} tools`
        : child.id;

      row.appendChild(top);
      row.appendChild(sub);
      list.appendChild(row);
    }
  }

  if (invoked.length > 0) {
    if (children.length > 0) {
      const heading = document.createElement("div");
      heading.className = "subagent-subheading";
      heading.textContent = "Invoked in transcript";
      list.appendChild(heading);
    }
    for (const inv of invoked) {
      const row = document.createElement("div");
      row.className = "flat-row";

      const top = document.createElement("div");
      top.className = "row-top";

      const title = document.createElement("span");
      title.className = "row-title";
      title.textContent = inv.role || inv.typeName || "Subagent";

      const meta = document.createElement("span");
      meta.className = "row-meta";
      meta.textContent = inv.sourceTool || inv.typeName || "subagent";

      top.appendChild(title);
      top.appendChild(meta);

      const sub = document.createElement("div");
      sub.className = "row-sub";
      sub.textContent = `Step ${inv.stepIndex ?? "?"} · model ${inv.model || "default"}`;

      row.appendChild(top);
      row.appendChild(sub);
      list.appendChild(row);
    }
  }
}

const INJECTION_TAG_CLASSES = {
  SYSTEM_MESSAGE: { detail: "sys-detail--system", badge: "inj-tag-system" },
  ADDITIONAL_METADATA: {
    detail: "sys-detail--metadata",
    badge: "inj-tag-metadata",
  },
  USER_SETTINGS_CHANGE: {
    detail: "sys-detail--settings",
    badge: "inj-tag-settings",
  },
};

function getInjectionClasses(tag) {
  return (
    INJECTION_TAG_CLASSES[tag] || {
      detail: "sys-detail--default",
      badge: "inj-tag-default",
    }
  );
}

function renderInjectionsList(injections) {
  const injList = el("sys-injections-list");
  const controls = el("sys-inj-controls");
  const chipsEl = el("sys-inj-chips");
  const toggleBtn = el("sys-inj-toggle-all");

  injList.replaceChildren();
  if (injections.length === 0) {
    controls.classList.add("hidden");
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No system injections recorded.";
    injList.appendChild(p);
    return;
  }

  controls.classList.remove("hidden");
  const tags = [
    "ALL",
    ...new Set(injections.map((i) => i.tag).filter(Boolean)),
  ];
  if (!tags.includes(state.injTagFilter)) state.injTagFilter = "ALL";

  chipsEl.replaceChildren();
  for (const tag of tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className =
      state.injTagFilter === tag ? "filter-chip is-active" : "filter-chip";
    chip.textContent = tag === "ALL" ? "All" : tag;
    chip.addEventListener("click", () => {
      state.injTagFilter = tag;
      renderInjectionsList(state.lastInjectionsData);
    });
    chipsEl.appendChild(chip);
  }

  const filtered =
    state.injTagFilter === "ALL"
      ? injections
      : injections.filter((i) => i.tag === state.injTagFilter);

  const allKeys = filtered.map(
    (inj, idx) => `${idx}:${inj.tag}:${inj.stepIndex ?? "?"}`,
  );
  const allOpen =
    allKeys.length > 0 && allKeys.every((k) => state.openInjections.has(k));
  toggleBtn.textContent = allOpen ? "Collapse all" : "Expand all";
  toggleBtn.onclick = () => {
    if (allOpen) {
      allKeys.forEach((k) => state.openInjections.delete(k));
    } else {
      allKeys.forEach((k) => state.openInjections.add(k));
    }
    renderInjectionsList(state.lastInjectionsData);
  };

  filtered.forEach((inj, idx) => {
    const itemKey = `${idx}:${inj.tag}:${inj.stepIndex ?? "?"}`;
    const classes = getInjectionClasses(inj.tag);

    const details = document.createElement("details");
    details.className = `sys-detail ${classes.detail}`;
    details.open = state.openInjections.has(itemKey);
    details.addEventListener("toggle", () => {
      if (details.open) state.openInjections.add(itemKey);
      else state.openInjections.delete(itemKey);
    });

    const summary = document.createElement("summary");
    const left = document.createElement("span");
    left.className = `inj-badge ${classes.badge}`;
    left.textContent = inj.tag;

    const right = document.createElement("span");
    right.className = "row-meta";
    right.textContent = `Step ${inj.stepIndex ?? "?"} · ~${formatCompact(inj.estimatedTokens)} tok`;

    summary.appendChild(left);
    summary.appendChild(right);

    const preWrap = document.createElement("div");
    preWrap.className = "sys-pre-wrap";

    const pre = document.createElement("pre");
    pre.className = "sys-pre";
    pre.textContent = inj.content;

    const actions = document.createElement("div");
    actions.className = "sys-pre-actions";

    const note = document.createElement("span");
    note.textContent = inj.truncated
      ? `Truncated (${formatNumber(inj.originalLength)} chars total)`
      : "";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "copy-inj-btn";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      copyToClipboard(inj.content || "", copyBtn, "Copied");
    });

    actions.appendChild(note);
    actions.appendChild(copyBtn);
    preWrap.appendChild(pre);
    preWrap.appendChild(actions);

    details.appendChild(summary);
    details.appendChild(preWrap);
    injList.appendChild(details);
  });
}

function renderSystemSources(snapshot) {
  const est = snapshot.metrics?.systemPromptEstimate;
  const injections = snapshot.metrics?.systemInjections || [];
  const totalInj = snapshot.metrics?.systemInjectionsTotal ?? injections.length;
  const warnings = snapshot.contextSources?.warnings || [];

  const warnBanner = el("sys-warnings");
  if (warnings.length > 0) {
    warnBanner.textContent = warnings.join(" · ");
    warnBanner.classList.remove("hidden");
  } else {
    warnBanner.classList.add("hidden");
  }

  el("tab-system-count").textContent = String(totalInj);

  el("sys-base-tokens").textContent =
    est?.baseSystemTokensEst != null
      ? `~${formatCompact(est.baseSystemTokensEst)} tokens`
      : "Unknown";

  const estMeta = el("sys-estimate-meta");
  estMeta.replaceChildren();
  const estRows = [
    [
      "Step 1 input",
      est?.firstStepInputTokens != null
        ? `${formatNumber(est.firstStepInputTokens)} tokens`
        : "Unknown",
    ],
    [
      "Initial user est.",
      est?.initialUserTokensEst != null
        ? `~${formatNumber(est.initialUserTokensEst)} tokens`
        : "Unknown",
    ],
    [
      "Base system & tools",
      est?.baseSystemTokensEst != null
        ? `~${formatNumber(est.baseSystemTokensEst)} tokens`
        : "Unknown",
    ],
  ];
  for (const [k, v] of estRows) {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.className = "mono-inline";
    dd.textContent = v;
    estMeta.appendChild(dt);
    estMeta.appendChild(dd);
  }

  el("sys-injections-count").textContent =
    totalInj > injections.length
      ? `${injections.length} of ${totalInj}`
      : String(injections.length);

  const injSignature = injections
    .map(
      (inj, idx) =>
        `${idx}:${inj.tag}:${inj.stepIndex ?? "?"}:${inj.estimatedTokens}:${inj.content?.length ?? 0}`,
    )
    .join("|");

  if (injSignature !== state.lastInjectionsKey) {
    state.lastInjectionsKey = injSignature;
    state.lastInjectionsData = injections;
    renderInjectionsList(injections);
  }
}

function renderConvSelect(convs) {
  const select = el("conv-select");
  const sig = `${defaultConvId()}|${state.selectedConvId}|${convs.map((c) => `${c.id}:${c.title}`).join("|")}`;
  if (sig === state.lastConvSelectSig) {
    select.value = state.selectedConvId;
    return;
  }
  state.lastConvSelectSig = sig;
  select.replaceChildren();

  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = defaultConvId()
    ? `Current (${defaultConvId().slice(0, 8)})`
    : "Select conversation…";
  select.appendChild(defaultOpt);

  let foundSelected = !state.selectedConvId;
  for (const c of convs) {
    const opt = document.createElement("option");
    opt.value = c.id;
    opt.textContent =
      c.title && c.title !== c.id ? `${c.title} (${c.id.slice(0, 6)})` : c.id;
    if (c.id === state.selectedConvId) {
      opt.selected = true;
      foundSelected = true;
    }
    select.appendChild(opt);
  }

  if (!foundSelected && state.selectedConvId) {
    const synthetic = document.createElement("option");
    synthetic.value = state.selectedConvId;
    synthetic.textContent = `Session (${state.selectedConvId.slice(0, 8)})`;
    synthetic.selected = true;
    select.appendChild(synthetic);
  }
}

function clearPollTimer() {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}

function scheduleNextPoll() {
  clearPollTimer();
  if (document.hidden) return;
  state.timer = setTimeout(() => {
    state.pollCycle += 1;
    const includeConversations =
      state.pollCycle % 3 === 0 || state.activeTab === "conversations";
    refreshAll({ includeConversations });
  }, state.pollDelayMs);
}

function selectConversation(convId) {
  state.selectedConvId = convId || "";
  state.openInjections.clear();
  state.lastInjectionsKey = "";
  state.lastTimelineSig = "";
  state.lastTimelineLen = 0;
  state.lastToolsSig = "";
  renderConvSelect(state.conversations);
  clearPollTimer();
  refreshAll({ includeConversations: false });
}

async function refreshAll({
  forceRefresh = false,
  includeConversations = false,
} = {}) {
  clearPollTimer();
  const seq = ++state.requestSeq;
  const refreshBtn = el("refresh-btn");
  if (forceRefresh && refreshBtn) {
    refreshBtn.classList.add("is-spinning");
    refreshBtn.setAttribute("aria-busy", "true");
  }

  const convId = activeConvId();
  const qs = new URLSearchParams();
  if (convId) qs.set("conversationId", convId);
  if (state.contextLimitOverride) {
    qs.set("contextLimit", state.contextLimitOverride);
  }
  if (forceRefresh) qs.set("refresh", "1");
  const queryStr = qs.toString() ? `?${qs.toString()}` : "";
  const banner = el("error-banner");

  try {
    const convPromise = includeConversations
      ? fetchJson("/api/conversations")
      : Promise.resolve(null);

    const [metricsRes, convsRes] = await Promise.allSettled([
      fetchJson(`/api/metrics${queryStr}`),
      convPromise,
    ]);

    if (seq !== state.requestSeq) return;

    if (metricsRes.status === "fulfilled") {
      const snapshot = metricsRes.value;
      state.lastSnapshot = snapshot;
      state.consecutiveErrors = 0;

      const rs = snapshot.conversationService?.conversation?.state?.runState;
      state.pollDelayMs =
        rs === "RUN_STATE_RUNNING" || rs === "RUN_STATE_CANCELLING"
          ? 2000
          : 8000;

      renderRunState(snapshot.conversationService, snapshot.metrics?.model);
      renderContextAndKpis(snapshot.metrics);
      renderQuota(snapshot.userQuota, snapshot.metrics?.model);
      renderChart(snapshot.metrics?.timeline || []);
      renderMetadata(snapshot);
      renderSteps(snapshot.metrics);
      renderSubagents(snapshot);
      renderSystemSources(snapshot);

      if (!snapshot.transcriptAvailable && snapshot.transcriptError) {
        banner.textContent = snapshot.transcriptError;
        banner.classList.remove("hidden");
      } else {
        banner.classList.add("hidden");
      }
    } else {
      state.consecutiveErrors += 1;
      state.pollDelayMs = Math.min(
        30_000,
        2000 * 2 ** (state.consecutiveErrors - 1),
      );
      const err = metricsRes.reason;
      banner.textContent = `Failed to load metrics: ${err instanceof Error ? err.message : String(err)}`;
      banner.classList.remove("hidden");
    }

    if (
      includeConversations &&
      convsRes.status === "fulfilled" &&
      convsRes.value
    ) {
      state.conversations = convsRes.value.conversations || [];
      renderConvSelect(state.conversations);
    }
  } finally {
    if (seq === state.requestSeq) {
      if (refreshBtn) {
        refreshBtn.classList.remove("is-spinning");
        refreshBtn.removeAttribute("aria-busy");
      }
      scheduleNextPoll();
    }
  }
}

function activateTab(btn) {
  const target = btn.dataset.tab;
  const tabs = Array.from(document.querySelectorAll(".tab"));
  state.activeTab = target;

  tabs.forEach((t) => {
    const active = t.dataset.tab === target;
    t.classList.toggle("active", active);
    t.setAttribute("aria-selected", String(active));
    t.setAttribute("tabindex", active ? "0" : "-1");
  });

  document.querySelectorAll(".tab-panel").forEach((panel) => {
    const active = panel.id === `tab-${target}`;
    panel.classList.toggle("active", active);
    panel.hidden = !active;
  });
}

function setupTabs() {
  const tabs = Array.from(document.querySelectorAll(".tab"));
  tabs.forEach((btn, idx) => {
    btn.addEventListener("click", () => activateTab(btn));
    btn.addEventListener("keydown", (e) => {
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      else if (e.key === "ArrowLeft")
        nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = tabs.length - 1;

      if (nextIdx >= 0) {
        e.preventDefault();
        tabs[nextIdx].focus();
        activateTab(tabs[nextIdx]);
      }
    });
  });
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    clearPollTimer();
  } else {
    refreshAll({ includeConversations: false });
  }
});

el("refresh-btn").addEventListener("click", () =>
  refreshAll({ forceRefresh: true, includeConversations: true }),
);
el("copy-json-btn").addEventListener("click", (e) => {
  if (!state.lastSnapshot) return;
  copyToClipboard(JSON.stringify(state.lastSnapshot, null, 2), e.currentTarget);
});
el("back-to-parent-btn").addEventListener("click", (e) => {
  const parentId = e.currentTarget.dataset.parentId;
  if (parentId) selectConversation(parentId);
});
el("conv-select").addEventListener("change", (e) =>
  selectConversation(e.target.value),
);
el("context-limit-select").addEventListener("change", (e) => {
  state.contextLimitOverride = e.target.value;
  refreshAll({ includeConversations: false });
});

setupTabs();
refreshAll({ includeConversations: true });
