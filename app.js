const params = new URLSearchParams(window.location.search);

const state = {
  selectedConvId: "",
  activeTab: "overview",
  timer: null,
  conversations: [],
  openInjections: new Set(),
  lastInjectionsKey: "",
};

const el = (id) => document.getElementById(id);

function formatNumber(n) {
  return new Intl.NumberFormat("en-US").format(Number(n) || 0);
}

function formatCompact(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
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
  const conv = cs?.conversation;

  modelEl.textContent = model || "Unknown model";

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
  if (!metrics) {
    el("ctx-percent").textContent = "0.0%";
    el("ctx-bar-cache").style.width = "0%";
    el("ctx-bar-input").style.width = "0%";
    el("ctx-ratio").textContent = "0 / 1,000,000";
    el("cache-hit").textContent = "Cache hit 0%";
    el("cur-cache").textContent = "0";
    el("cur-input").textContent = "0";
    el("cur-output").textContent = "0";
    el("kpi-total").textContent = "0";
    el("kpi-in-out").textContent = "0 in, 0 out";
    el("kpi-cache").textContent = "0";
    el("kpi-cache-rate").textContent = "0% hit rate";
    el("kpi-steps").textContent = "0";
    el("kpi-turns").textContent = "0 user, 0 model";
    el("kpi-tools").textContent = "0";
    el("kpi-duration").textContent = "0s elapsed";
    return;
  }

  const { context, totals, timing } = metrics;
  const limit = context.contextLimit || 1_000_000;
  const cachePct = Math.min(
    100,
    (context.currentCacheReadTokens / limit) * 100,
  );
  const inputPct = Math.min(
    100 - cachePct,
    (context.currentInputTokens / limit) * 100,
  );

  el("ctx-percent").textContent = `${context.contextUsagePercent.toFixed(1)}%`;
  el("ctx-bar-cache").style.width = `${cachePct.toFixed(2)}%`;
  el("ctx-bar-input").style.width = `${inputPct.toFixed(2)}%`;
  el("ctx-ratio").textContent =
    `${formatNumber(context.currentContextTokens)} / ${formatNumber(limit)}`;
  el("cache-hit").textContent = `Cache hit ${totals.cacheHitRate}%`;

  el("cur-cache").textContent = formatCompact(context.currentCacheReadTokens);
  el("cur-input").textContent = formatCompact(context.currentInputTokens);
  el("cur-output").textContent = formatCompact(context.currentOutputTokens);

  el("kpi-total").textContent = formatCompact(totals.totalTokens);
  el("kpi-in-out").textContent =
    `${formatCompact(totals.inputTokens + totals.cacheReadTokens)} in, ${formatCompact(totals.outputTokens)} out`;
  el("kpi-cache").textContent = formatCompact(totals.cacheReadTokens);
  el("kpi-cache-rate").textContent = `${totals.cacheHitRate}% hit rate`;
  el("kpi-steps").textContent = formatNumber(totals.stepsCount);
  el("kpi-turns").textContent =
    `${totals.userTurns} user, ${totals.plannerTurns} model`;
  el("kpi-tools").textContent = formatNumber(totals.toolCallsCount);
  el("kpi-duration").textContent =
    `${formatDuration(timing.durationMs)} elapsed`;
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

  const r = 44;
  const arcLen = Math.PI * r;
  const offset = arcLen * (1 - clamped / 100);
  const d = `M ${60 - r} 58 A ${r} ${r} 0 0 1 ${60 + r} 58`;

  const track = document.createElementNS(svgNS, "path");
  track.setAttribute("d", d);
  track.setAttribute("class", "semi-gauge-track");

  const fill = document.createElementNS(svgNS, "path");
  fill.setAttribute("d", d);
  fill.setAttribute("class", "semi-gauge-fill");
  fill.setAttribute("stroke", quotaStrokeColor(clamped));
  fill.setAttribute("stroke-dasharray", arcLen.toFixed(2));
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
  labelEl.textContent = label;
  if (isActive) {
    const pill = document.createElement("span");
    pill.className = "quota-active-pill";
    pill.textContent = "Active";
    labelEl.appendChild(pill);
  }

  item.appendChild(svg);
  item.appendChild(labelEl);

  if (subText) {
    const subEl = document.createElement("div");
    subEl.className = "quota-gauge-sub";
    subEl.textContent = subText;
    item.appendChild(subEl);
  }

  return item;
}

function renderQuota(userQuota, currentModel) {
  const container = el("quota-content");
  const planBadge = el("quota-plan");
  container.replaceChildren();

  if (!userQuota || !userQuota.available) {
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

  const grid = document.createElement("div");
  grid.className = "quota-grid";

  const models = userQuota.models || [];
  const normalizedCurrent = (currentModel || "").toLowerCase();
  const isModelMatch = (m) =>
    Boolean(normalizedCurrent) &&
    ((m.modelIds || []).some((id) => id.toLowerCase() === normalizedCurrent) ||
      (m.modelAliases || []).some(
        (al) => al.toLowerCase() === normalizedCurrent,
      ) ||
      m.label?.toLowerCase() === normalizedCurrent);

  const sorted = [...models].sort((a, b) => {
    const aMatch = isModelMatch(a) ? 0 : 1;
    const bMatch = isModelMatch(b) ? 0 : 1;
    return aMatch - bMatch;
  });

  for (const m of sorted) {
    const resetLabel = formatResetTime(m.resetTime);
    grid.appendChild(
      createSemiGauge({
        label: m.label,
        pct: m.remainingPercent,
        centerText: `${m.remainingPercent.toFixed(0)}%`,
        subText: resetLabel || "Quota remaining",
        isActive: isModelMatch(m),
      }),
    );
  }

  for (const [title, c] of [
    ["Prompt credits", userQuota.promptCredits],
    ["Flow credits", userQuota.flowCredits],
  ]) {
    if (!c) continue;
    const pct = c.monthly > 0 ? (c.available / c.monthly) * 100 : 0;
    grid.appendChild(
      createSemiGauge({
        label: title,
        pct,
        centerText: formatCompact(c.available),
        subText: `of ${formatCompact(c.monthly)}`,
      }),
    );
  }

  if (grid.children.length === 0) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No model quota data returned.";
    container.appendChild(p);
    return;
  }

  container.appendChild(grid);
}

function renderChart(timeline) {
  const container = el("chart-container");
  const label = el("chart-steps-label");
  container.replaceChildren();

  if (!Array.isArray(timeline) || timeline.length === 0) {
    label.textContent = "0 steps";
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "Waiting for planner steps…";
    container.appendChild(p);
    return;
  }

  label.textContent = `${timeline.length} planner step${timeline.length === 1 ? "" : "s"}`;

  const w = 400;
  const h = 120;
  const padTop = 8;
  const padBottom = 8;
  const usableH = h - padTop - padBottom;
  const maxCtx = Math.max(1, ...timeline.map((s) => s.contextTotal));
  const barGap = 3;
  const barW = Math.max(
    4,
    Math.min(28, Math.floor((w - barGap * timeline.length) / timeline.length)),
  );

  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  svg.setAttribute("class", "chart-svg");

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
  tooltip.appendChild(tooltipMain);
  tooltip.appendChild(tooltipSub);

  const showTooltip = (step, xCenter, yTop) => {
    tooltipMain.textContent = `Step ${step.stepIndex}: ${formatNumber(step.contextTotal)} ctx`;
    tooltipSub.textContent = `${formatNumber(step.cacheReadTokens)} cache + ${formatNumber(step.inputTokens)} in, ${formatNumber(step.outputTokens)} out`;
    tooltip.classList.remove("hidden");

    const rect = container.getBoundingClientRect();
    const px = (xCenter / w) * rect.width;
    const py = Math.max(0, (yTop / h) * rect.height - 8);
    const halfW = tooltip.offsetWidth / 2;
    const clampedX = Math.max(halfW + 4, Math.min(rect.width - halfW - 4, px));
    tooltip.style.left = `${clampedX}px`;
    tooltip.style.top = `${py}px`;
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
    rectCache.setAttribute("fill", "var(--gm-cache)");
    rectCache.setAttribute("rx", "1.5");

    const rectInput = document.createElementNS(svgNS, "rect");
    rectInput.setAttribute("class", "chart-bar");
    rectInput.setAttribute("x", String(x));
    rectInput.setAttribute("y", String(yTop));
    rectInput.setAttribute("width", String(barW));
    rectInput.setAttribute("height", String(inputH));
    rectInput.setAttribute("fill", "var(--gm-input)");
    rectInput.setAttribute("rx", "1.5");

    const title = document.createElementNS(svgNS, "title");
    title.textContent = `Step ${step.stepIndex}: ${formatNumber(step.contextTotal)} ctx (${formatNumber(step.cacheReadTokens)} cache + ${formatNumber(step.inputTokens)} in, ${formatNumber(step.outputTokens)} out)`;

    group.addEventListener("mouseenter", () =>
      showTooltip(step, x + barW / 2, yTop),
    );
    group.addEventListener("mousemove", () =>
      showTooltip(step, x + barW / 2, yTop),
    );
    group.addEventListener("mouseleave", () => {
      tooltip.classList.add("hidden");
    });

    group.appendChild(hitRect);
    group.appendChild(rectCache);
    group.appendChild(rectInput);
    group.appendChild(title);
    svg.appendChild(group);
  });

  container.appendChild(svg);
  container.appendChild(tooltip);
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

function renderTools(metrics) {
  const list = el("tools-list");
  const countBadge = el("tab-tools-count");
  const totalLabel = el("tools-total-label");
  list.replaceChildren();

  const tools = metrics?.tools || [];
  const totalCalls = metrics?.totals?.toolCallsCount || 0;
  countBadge.textContent = String(totalCalls);
  totalLabel.textContent = `${totalCalls} call${totalCalls === 1 ? "" : "s"}`;

  if (tools.length === 0) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No tool calls recorded yet.";
    list.appendChild(p);
    return;
  }

  const maxCount = Math.max(1, tools[0].count);
  for (const tool of tools) {
    const row = document.createElement("div");
    row.className = "bar-row";

    const top = document.createElement("div");
    top.className = "bar-row-top";

    const nameEl = document.createElement("span");
    nameEl.className = "mono-inline";
    nameEl.textContent = tool.name;

    const countEl = document.createElement("span");
    countEl.className = "muted-inline";
    countEl.textContent = String(tool.count);

    top.appendChild(nameEl);
    top.appendChild(countEl);

    const track = document.createElement("div");
    track.className = "bar-track";

    const fill = document.createElement("div");
    fill.className = "bar-fill";
    fill.style.width = `${Math.round((tool.count / maxCount) * 100)}%`;

    track.appendChild(fill);
    row.appendChild(top);
    row.appendChild(track);
    list.appendChild(row);
  }
}

function renderSubagents(snapshot) {
  const list = el("subagents-list");
  const countBadge = el("tab-subagents-count");
  list.replaceChildren();

  const children = snapshot.childConversations || [];
  const invoked = snapshot.metrics?.invokedSubagents || [];
  const total = Math.max(children.length, invoked.length);
  countBadge.textContent = String(total);

  if (children.length === 0 && invoked.length === 0) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No subagents invoked in this conversation.";
    list.appendChild(p);
    return;
  }

  for (const child of children) {
    const row = document.createElement("div");
    row.className = "flat-row clickable";
    row.addEventListener("click", () => selectConversation(child.id));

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

  if (children.length === 0 && invoked.length > 0) {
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
      meta.textContent = inv.typeName || "subagent";

      top.appendChild(title);
      top.appendChild(meta);

      const sub = document.createElement("div");
      sub.className = "row-sub";
      sub.textContent = `Step ${inv.stepIndex ?? "?"} · model ${inv.model}`;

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

function renderSystemSources(snapshot) {
  const est = snapshot.metrics?.systemPromptEstimate;
  const injections = snapshot.metrics?.systemInjections || [];
  const sources = snapshot.contextSources || {
    rules: [],
    skills: [],
    mcpServers: [],
  };

  el("tab-system-count").textContent = String(
    injections.length + sources.rules.length,
  );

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

  const injList = el("sys-injections-list");
  el("sys-injections-count").textContent = String(injections.length);
  const injSignature = injections
    .map(
      (inj, idx) =>
        `${idx}:${inj.tag}:${inj.stepIndex ?? "?"}:${inj.estimatedTokens}:${inj.content?.length ?? 0}`,
    )
    .join("|");

  if (injSignature !== state.lastInjectionsKey) {
    state.lastInjectionsKey = injSignature;
    injList.replaceChildren();
    if (injections.length === 0) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.textContent = "No system injections recorded.";
      injList.appendChild(p);
    } else {
      injections.forEach((inj, idx) => {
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

        const pre = document.createElement("pre");
        pre.className = "sys-pre";
        pre.textContent = inj.content;

        details.appendChild(summary);
        details.appendChild(pre);
        injList.appendChild(details);
      });
    }
  }

  const rulesList = el("sys-rules-list");
  el("sys-rules-count").textContent = String(sources.rules.length);
  rulesList.replaceChildren();
  if (sources.rules.length === 0) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No rule files found.";
    rulesList.appendChild(p);
  } else {
    for (const rule of sources.rules) {
      const row = document.createElement("div");
      row.className = "flat-row";

      const top = document.createElement("div");
      top.className = "row-top";

      const title = document.createElement("span");
      title.className = "row-title mono-inline";
      title.textContent = rule.path;

      const meta = document.createElement("span");
      meta.className = "row-meta";
      meta.textContent = `${rule.scope} · ~${formatCompact(rule.estimatedTokens)} tok`;

      top.appendChild(title);
      top.appendChild(meta);
      row.appendChild(top);
      rulesList.appendChild(row);
    }
  }

  el("sys-sources-summary").textContent =
    `${sources.skills.length} skills, ${sources.mcpServers.length} MCP`;

  const mcpList = el("sys-mcp-list");
  mcpList.replaceChildren();
  for (const srv of sources.mcpServers) {
    const row = document.createElement("div");
    row.className = "flat-row";

    const top = document.createElement("div");
    top.className = "row-top";

    const title = document.createElement("span");
    title.className = "row-title mono-inline";
    title.textContent = `MCP: ${srv.name}`;

    const meta = document.createElement("span");
    meta.className = srv.disabled ? "row-meta" : "row-meta is-running";
    meta.textContent = srv.disabled ? "Disabled" : srv.transport;

    top.appendChild(title);
    top.appendChild(meta);
    row.appendChild(top);
    mcpList.appendChild(row);
  }

  const skillsList = el("sys-skills-list");
  skillsList.replaceChildren();
  for (const sk of sources.skills) {
    const row = document.createElement("div");
    row.className = "flat-row";

    const top = document.createElement("div");
    top.className = "row-top";

    const title = document.createElement("span");
    title.className = "row-title mono-inline";
    title.textContent = sk.name;

    const meta = document.createElement("span");
    meta.className = "row-meta";
    meta.textContent = sk.scope;

    top.appendChild(title);
    top.appendChild(meta);
    row.appendChild(top);

    if (sk.description) {
      const sub = document.createElement("div");
      sub.className = "row-sub";
      sub.textContent = sk.description;
      row.appendChild(sub);
    }
    skillsList.appendChild(row);
  }
}

function renderConversationsList(payload) {
  const list = el("convs-list");
  const sourceEl = el("convs-source");
  const countBadge = el("tab-convs-count");
  const select = el("conv-select");

  const convs = payload?.conversations || [];
  state.conversations = convs;
  countBadge.textContent = String(convs.length);
  sourceEl.textContent = payload?.source || "";

  const currentVal = activeConvId();
  select.replaceChildren();

  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = defaultConvId()
    ? `Current (${defaultConvId().slice(0, 8)})`
    : "Select conversation…";
  select.appendChild(defaultOpt);

  list.replaceChildren();
  if (convs.length === 0) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No conversations found.";
    list.appendChild(p);
    return;
  }

  for (const c of convs) {
    const opt = document.createElement("option");
    opt.value = c.id;
    opt.textContent =
      c.title && c.title !== c.id ? `${c.title} (${c.id.slice(0, 6)})` : c.id;
    if (c.id === state.selectedConvId) opt.selected = true;
    select.appendChild(opt);

    const row = document.createElement("div");
    row.className =
      c.id === currentVal
        ? "flat-row clickable is-active"
        : "flat-row clickable";
    row.addEventListener("click", () => selectConversation(c.id));

    const top = document.createElement("div");
    top.className = "row-top";

    const title = document.createElement("span");
    title.className = "row-title";
    title.textContent = c.title || c.id;

    const meta = document.createElement("span");
    const running = c.runState === "RUN_STATE_RUNNING";
    meta.className = running ? "row-meta is-running" : "row-meta";
    meta.textContent = running ? "Running" : c.runState ? "Idle" : "Local";

    top.appendChild(title);
    top.appendChild(meta);

    const sub = document.createElement("div");
    sub.className = "row-sub mono-inline";
    sub.textContent = `${c.id.slice(0, 12)} · ${c.updateTime ? new Date(c.updateTime).toLocaleTimeString() : ""}`;

    row.appendChild(top);
    row.appendChild(sub);
    list.appendChild(row);
  }
}

function selectConversation(convId) {
  state.selectedConvId = convId || "";
  state.openInjections.clear();
  state.lastInjectionsKey = "";
  el("conv-select").value = state.selectedConvId;
  refreshAll();
}

async function refreshAll() {
  const convId = activeConvId();
  const q = convId ? `?conversationId=${encodeURIComponent(convId)}` : "";
  const banner = el("error-banner");

  try {
    const [snapshot, convList] = await Promise.all([
      fetchJson(`/api/metrics${q}`),
      fetchJson("/api/conversations"),
    ]);

    renderRunState(snapshot.conversationService, snapshot.metrics?.model);
    renderContextAndKpis(snapshot.metrics);
    renderQuota(snapshot.userQuota, snapshot.metrics?.model);
    renderChart(snapshot.metrics?.timeline || []);
    renderMetadata(snapshot);
    renderTools(snapshot.metrics);
    renderSubagents(snapshot);
    renderSystemSources(snapshot);
    renderConversationsList(convList);

    if (!snapshot.transcriptAvailable && snapshot.transcriptError) {
      banner.textContent = snapshot.transcriptError;
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }
  } catch (err) {
    banner.textContent = `Failed to load metrics: ${err instanceof Error ? err.message : String(err)}`;
    banner.classList.remove("hidden");
  }
}

function setupTabs() {
  const tabs = document.querySelectorAll(".tab");
  tabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      state.activeTab = target;
      tabs.forEach((t) => {
        const active = t.dataset.tab === target;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", String(active));
      });
      document.querySelectorAll(".tab-panel").forEach((panel) => {
        panel.classList.toggle("active", panel.id === `tab-${target}`);
      });
    });
  });
}

function startPolling() {
  if (state.timer) clearInterval(state.timer);
  state.timer = setInterval(() => {
    if (!document.hidden) refreshAll();
  }, 2000);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshAll();
});

el("refresh-btn").addEventListener("click", () => refreshAll());
el("conv-select").addEventListener("change", (e) =>
  selectConversation(e.target.value),
);

setupTabs();
refreshAll();
startPolling();
