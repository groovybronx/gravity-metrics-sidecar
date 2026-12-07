const MODEL_CONTEXT_LIMITS = [
  [/gemini-(?:1\.5|2\.0|2\.5|3|4)/i, 1_000_000],
  [/claude-(?:3\.5|3\.7|4|sonnet|opus|haiku)/i, 200_000],
  [/gpt-4\.1/i, 1_047_576],
  [/\b(?:o1|o3|o4)(?:-|\b)/i, 200_000],
  [/gpt-4o/i, 128_000],
];

const DEFAULT_CONTEXT_LIMIT = 1_000_000;
const MAX_INJECTION_CONTENT_LENGTH = 4000;
const MAX_INJECTIONS_COUNT = 100;
const MAX_ACTIVE_STEP_GAP_MS = 300_000;
const TRANSCRIPT_CACHE_MAX = 50;
const CHILD_CACHE_MAX = 100;
const TTL_CACHE_MS = 30_000;

const TAGGED_INJECTION_RE =
  /<(SYSTEM_MESSAGE|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>([\s\S]*?)<\/\1>/g;
const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g;
const USER_REQUEST_SINGLE_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;

/**
 * Return whether the model matches a known context window limit pattern.
 * @param {string | null | undefined} model
 * @returns {boolean}
 */
export function isKnownContextLimit(model) {
  if (!model || typeof model !== "string") return false;
  return MODEL_CONTEXT_LIMITS.some(([pattern]) => pattern.test(model));
}

/**
 * Infer the context window token limit from a model identifier.
 * @param {string | null | undefined} model
 * @returns {number}
 */
export function inferContextLimit(model) {
  if (!model || typeof model !== "string") return DEFAULT_CONTEXT_LIMIT;
  for (const [pattern, limit] of MODEL_CONTEXT_LIMITS) {
    if (pattern.test(model)) return limit;
  }
  return DEFAULT_CONTEXT_LIMIT;
}

/**

/**
 * Estimate token count from character length (~4 chars per token).
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text || typeof text !== "string") return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Extract XML-like system tags (<SYSTEM_MESSAGE>, <ADDITIONAL_METADATA>, <USER_SETTINGS_CHANGE>)
 * from a transcript step content string after stripping <USER_REQUEST> blocks.
 * @param {string} content
 * @param {number | null} stepIndex
 * @param {string | null} createdAt
 * @returns {Array<{ tag: string, stepIndex: number | null, createdAt: string | null, content: string, truncated: boolean, originalLength: number, estimatedTokens: number }>}
 */
export function extractTaggedInjections(content, stepIndex, createdAt) {
  if (!content || typeof content !== "string") return [];
  USER_REQUEST_RE.lastIndex = 0;
  const stripped = content.replace(USER_REQUEST_RE, "");
  TAGGED_INJECTION_RE.lastIndex = 0;
  const results = [];
  for (const match of stripped.matchAll(TAGGED_INJECTION_RE)) {
    const body = match[2].trim();
    if (!body) continue;
    const originalLength = body.length;
    const truncated = originalLength > MAX_INJECTION_CONTENT_LENGTH;
    const finalContent = truncated
      ? body.slice(0, MAX_INJECTION_CONTENT_LENGTH)
      : body;
    results.push({
      tag: match[1],
      stepIndex,
      createdAt,
      content: finalContent,
      truncated,
      originalLength,
      estimatedTokens: estimateTokens(body),
    });
  }
  return results;
}

/**
 * Extract the user's request text from step-0 USER_INPUT content without system/metadata tags.
 * @param {string} content
 * @returns {string}
 */
function extractUserRequestText(content) {
  if (!content || typeof content !== "string") return "";
  const match = USER_REQUEST_SINGLE_RE.exec(content);
  if (match) {
    return match[1].trim();
  }
  TAGGED_INJECTION_RE.lastIndex = 0;
  return content.replace(TAGGED_INJECTION_RE, "").trim();
}

/**
 * Parse a transcript.jsonl string into structured context, token, tool, and subagent metrics.
 * @param {string} rawContent
 * @param {{ contextLimitOverride?: number }} [options]
 * @returns {object}
 */
export function parseTranscriptMetrics(rawContent, options = {}) {
  const lines = rawContent
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  const timeline = [];
  const toolCounts = new Map();
  const subagents = [];
  const systemInjections = [];

  let model = null;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let totalThinkingTokens = 0;
  let userTurns = 0;
  let plannerTurns = 0;
  let totalToolCalls = 0;
  let stepsCount = 0;
  let skippedLines = 0;
  let firstStepAt = null;
  let lastStepAt = null;
  let prevValidStepMs = null;
  let activeDurationMs = 0;
  let firstUserContent = "";
  let firstPlannerInputTokens = null;

  let currentInputTokens = 0;
  let currentCacheReadTokens = 0;
  let currentOutputTokens = 0;
  let currentThinkingTokens = 0;

  let pendingToolOutputTokens = 0;
  let pendingInjectionTokens = 0;
  let pendingUserTokens = 0;
  let pendingTools = [];

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // Skip partially written trailing line during active writes.
      skippedLines += 1;
      continue;
    }

    stepsCount += 1;
    if (entry.created_at) {
      if (!firstStepAt) firstStepAt = entry.created_at;
      lastStepAt = entry.created_at;
      const stepMs = Date.parse(entry.created_at);
      if (Number.isFinite(stepMs)) {
        if (prevValidStepMs !== null) {
          const gap = Math.max(0, stepMs - prevValidStepMs);
          activeDurationMs += Math.min(MAX_ACTIVE_STEP_GAP_MS, gap);
        }
        prevValidStepMs = stepMs;
      }
    }

    if (
      entry.type !== "PLANNER_RESPONSE" &&
      typeof entry.content === "string" &&
      entry.content
    ) {
      const extracted = extractTaggedInjections(
        entry.content,
        entry.step_index ?? null,
        entry.created_at ?? null,
      );
      systemInjections.push(...extracted);
      for (const inj of extracted) {
        pendingInjectionTokens += inj.estimatedTokens || 0;
      }
      if (entry.type === "GENERIC") {
        pendingToolOutputTokens += estimateTokens(entry.content);
      } else if (entry.type === "SYSTEM_MESSAGE" && extracted.length === 0) {
        pendingInjectionTokens += estimateTokens(entry.content);
      }
    }

    if (entry.type === "USER_INPUT") {
      userTurns += 1;
      if (typeof entry.content === "string") {
        pendingUserTokens += estimateTokens(entry.content);
        if (!firstUserContent) {
          firstUserContent = entry.content;
        }
      }
    }

    if (entry.type === "PLANNER_RESPONSE") {
      plannerTurns += 1;
      if (typeof entry.model === "string" && entry.model) {
        model = entry.model;
      }

      const inputTokens = Number(entry.input_tokens) || 0;
      const cacheReadTokens = Number(entry.cache_read_tokens) || 0;
      const outputTokens = Number(entry.output_tokens) || 0;
      const thinkingTokens = Number(entry.thinking_tokens) || 0;

      if (firstPlannerInputTokens === null) {
        firstPlannerInputTokens = inputTokens + cacheReadTokens;
      }

      totalInputTokens += inputTokens;
      totalCacheReadTokens += cacheReadTokens;
      totalOutputTokens += outputTokens;
      totalThinkingTokens += thinkingTokens;

      currentInputTokens = inputTokens;
      currentCacheReadTokens = cacheReadTokens;
      currentOutputTokens = outputTokens;
      currentThinkingTokens = thinkingTokens;

      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      totalToolCalls += calls.length;
      const stepTools = [];
      const stepToolDetails = [];

      for (const call of calls) {
        const name =
          typeof call?.name === "string" && call.name ? call.name : "unknown";
        stepTools.push(name);
        stepToolDetails.push(summarizeToolCall(name, call?.args));
        toolCounts.set(name, (toolCounts.get(name) || 0) + 1);

        if (call.args && typeof call.args === "object") {
          if (name === "invoke_subagent") {
            subagents.push({
              stepIndex: entry.step_index ?? null,
              createdAt: entry.created_at ?? null,
              role: stripQuotes(call.args.Role),
              typeName: stripQuotes(call.args.TypeName),
              model: stripQuotes(call.args.Model) || "inherit",
              sourceTool: "invoke_subagent",
            });
          } else if (
            name === "swarm" &&
            stripQuotes(call.args.action) === "add"
          ) {
            subagents.push({
              stepIndex: entry.step_index ?? null,
              createdAt: entry.created_at ?? null,
              role: stripQuotes(call.args.name) || "worker",
              typeName: "swarm",
              model: stripQuotes(call.args.model) || "inherit",
              sourceTool: "swarm",
            });
          } else if (name === "run_workflow") {
            subagents.push({
              stepIndex: entry.step_index ?? null,
              createdAt: entry.created_at ?? null,
              role:
                stripQuotes(call.args.Description) ||
                stripQuotes(call.args.ScriptPath) ||
                "workflow",
              typeName: "workflow",
              model: stripQuotes(call.args.Model) || "inherit",
              sourceTool: "run_workflow",
            });
          }
        }
      }

      const stepModel = entry.model ?? model;
      const contextTotal = inputTokens + cacheReadTokens;
      const stepCacheHitRate =
        contextTotal > 0
          ? Number(((cacheReadTokens / contextTotal) * 100).toFixed(1))
          : 0;
      const prev = timeline.length > 0 ? timeline[timeline.length - 1] : null;
      const contextDelta = prev ? contextTotal - prev.contextTotal : 0;
      const isCompaction = Boolean(
        prev && contextDelta < -Math.max(5000, prev.contextTotal * 0.25),
      );
      const isModelSwitch = Boolean(
        prev && stepModel && prev.model && stepModel !== prev.model,
      );
      const isCacheMiss = Boolean(
        prev &&
        !isModelSwitch &&
        !isCompaction &&
        prev.contextTotal >= 10000 &&
        ((cacheReadTokens === 0 && inputTokens > 0) ||
          (prev.cacheHitRate >= 50 && stepCacheHitRate < 35)),
      );
      const causedByTools = prev ? pendingTools : [];
      const hasUnboundedRead = causedByTools.some(
        (t) => t.name === "read_file" && !t.bounded,
      );
      const hasSkillRead = causedByTools.some((t) => t.isSkillRead);
      const toolOutputTokens = prev ? pendingToolOutputTokens : 0;
      const injectionTokens = prev ? pendingInjectionTokens : 0;
      const userTokens = prev ? pendingUserTokens : 0;
      const explainedTokens = toolOutputTokens + injectionTokens + userTokens;
      const unattributedTokens = prev ? contextDelta - explainedTokens : 0;

      timeline.push({
        stepIndex: entry.step_index ?? timeline.length,
        createdAt: entry.created_at ?? null,
        model: stepModel,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        thinkingTokens,
        contextTotal,
        contextDelta,
        cacheHitRate: stepCacheHitRate,
        isCompaction,
        isModelSwitch,
        isCacheMiss,
        hasUnboundedRead,
        hasSkillRead,
        toolOutputTokens,
        injectionTokens,
        userTokens,
        unattributedTokens,
        attribution: {
          measuredDelta: contextDelta,
          estimatedToolOutputTokens: toolOutputTokens,
          estimatedInjectionTokens: injectionTokens,
          estimatedUserTokens: userTokens,
          unattributedTokens,
          confidence: explainedTokens > 0 ? "medium" : "low",
        },
        causedByTools,
        toolCount: calls.length,
        tools: stepTools,
        toolDetails: stepToolDetails,
      });

      pendingToolOutputTokens = 0;
      pendingInjectionTokens = 0;
      pendingUserTokens = 0;
      pendingTools = stepToolDetails;
    }
  }

  const hasContextLimitOverride =
    Number.isFinite(options.contextLimitOverride) &&
    options.contextLimitOverride > 0;
  const contextLimit = hasContextLimitOverride
    ? options.contextLimitOverride
    : inferContextLimit(model);
  const contextLimitKnown =
    hasContextLimitOverride || isKnownContextLimit(model);

  const currentContextTokens = currentInputTokens + currentCacheReadTokens;
  const contextUsagePercent =
    contextLimit > 0 ? (currentContextTokens / contextLimit) * 100 : 0;
  const isOverLimit = contextLimit > 0 && currentContextTokens > contextLimit;

  const totalPromptTokens = totalInputTokens + totalCacheReadTokens;
  const cacheHitRate =
    totalPromptTokens > 0
      ? (totalCacheReadTokens / totalPromptTokens) * 100
      : 0;

  const firstMs = firstStepAt ? Date.parse(firstStepAt) : NaN;
  const lastMs = lastStepAt ? Date.parse(lastStepAt) : NaN;
  const durationMs =
    Number.isFinite(firstMs) && Number.isFinite(lastMs)
      ? Math.max(0, lastMs - firstMs)
      : 0;

  let avgContextDeltaPerStep = 0;
  if (timeline.length > 1) {
    let deltaSum = 0;
    for (let i = 1; i < timeline.length; i++) {
      deltaSum += timeline[i].contextDelta;
    }
    avgContextDeltaPerStep = Math.round(deltaSum / (timeline.length - 1));
  }

  const tools = [...toolCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const userRequestText = extractUserRequestText(firstUserContent);
  const initialUserTokensEst = estimateTokens(userRequestText);
  const baseSystemTokensEst =
    firstPlannerInputTokens !== null
      ? Math.max(0, firstPlannerInputTokens - initialUserTokensEst)
      : null;

  const systemInjectionsTotal = systemInjections.length;
  const cappedSystemInjections =
    systemInjectionsTotal > MAX_INJECTIONS_COUNT
      ? systemInjections.slice(-MAX_INJECTIONS_COUNT)
      : systemInjections;

  return {
    model,
    context: {
      currentInputTokens,
      currentCacheReadTokens,
      currentContextTokens,
      currentOutputTokens,
      currentThinkingTokens,
      contextLimit,
      contextLimitKnown,
      contextUsagePercent: Number(contextUsagePercent.toFixed(2)),
      isOverLimit,
    },
    totals: {
      inputTokens: totalInputTokens,
      cacheReadTokens: totalCacheReadTokens,
      outputTokens: totalOutputTokens,
      thinkingTokens: totalThinkingTokens,
      totalTokens: totalPromptTokens + totalOutputTokens,
      cacheHitRate: Number(cacheHitRate.toFixed(1)),
      stepsCount,
      skippedLines,
      userTurns,
      plannerTurns,
      toolCallsCount: totalToolCalls,
      avgContextDeltaPerStep,
    },
    timing: {
      firstStepAt,
      lastStepAt,
      durationMs,
      activeDurationMs,
    },
    systemPromptEstimate: {
      firstStepInputTokens: firstPlannerInputTokens,
      initialUserTokensEst,
      baseSystemTokensEst,
    },
    systemInjections: cappedSystemInjections,
    systemInjectionsTotal,
    timeline,
    growthAnalysis: buildGrowthAnalysis(timeline, firstPlannerInputTokens),
    tools,
    invokedSubagents: subagents,
  };
}

/**
 * Summarize a tool call for per-step context growth attribution.
 * @param {string} name
 * @param {Record<string, unknown> | undefined} args
 * @returns {{ name: string, target: string, bounded: boolean, startLine: number | null, endLine: number | null, isSkillRead: boolean }}
 */
function summarizeToolCall(name, args) {
  const safeArgs = args && typeof args === "object" ? args : {};
  if (name === "read_file") {
    const rawPath = stripQuotes(safeArgs.Path);
    const startLine = Number(safeArgs.StartLine) || null;
    const endLine = Number(safeArgs.EndLine) || null;
    const parts = rawPath.split(/[\\/]/).filter(Boolean);
    const isSkillRead = /(?:^|[\\/])SKILL\.md$/i.test(rawPath);
    const target =
      isSkillRead && parts.length >= 2
        ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
        : parts[parts.length - 1] || rawPath || "file";
    return {
      name,
      target,
      bounded: Boolean(startLine || endLine),
      startLine,
      endLine,
      isSkillRead,
    };
  }
  if (name === "run_command") {
    const cmd =
      stripQuotes(safeArgs.toolSummary) || stripQuotes(safeArgs.CommandLine);
    return {
      name,
      target: cmd.length > 64 ? `${cmd.slice(0, 64)}…` : cmd,
      bounded: true,
      startLine: null,
      endLine: null,
      isSkillRead: false,
    };
  }
  if (name === "call_mcp_tool") {
    const target = [
      stripQuotes(safeArgs.ServerName),
      stripQuotes(safeArgs.ToolName),
    ]
      .filter(Boolean)
      .join("/");
    return {
      name,
      target,
      bounded: true,
      startLine: null,
      endLine: null,
      isSkillRead: false,
    };
  }
  if (name === "edit_file" || name === "write_file") {
    const rawPath = stripQuotes(safeArgs.Path);
    const parts = rawPath.split(/[\\/]/).filter(Boolean);
    return {
      name,
      target: parts[parts.length - 1] || rawPath,
      bounded: true,
      startLine: null,
      endLine: null,
      isSkillRead: false,
    };
  }
  if (name === "invoke_subagent") {
    const target = [stripQuotes(safeArgs.TypeName), stripQuotes(safeArgs.Role)]
      .filter(Boolean)
      .join(": ");
    return {
      name,
      target,
      bounded: true,
      startLine: null,
      endLine: null,
      isSkillRead: false,
    };
  }
  return {
    name,
    target: "",
    bounded: true,
    startLine: null,
    endLine: null,
    isSkillRead: false,
  };
}

/**
 * Analyze per-step context growth to surface root causes and optimization levers.
 * @param {Array<object>} timeline
 * @param {number | null} firstPlannerInputTokens
 * @returns {object}
 */
function buildGrowthAnalysis(timeline, firstPlannerInputTokens) {
  const initialFloorTokens = firstPlannerInputTokens ?? 0;
  const positiveDeltas = timeline
    .slice(1)
    .map((s) => s.contextDelta)
    .filter((d) => d > 0);
  const avgPositiveDelta =
    positiveDeltas.length > 0
      ? Math.round(
          positiveDeltas.reduce((a, b) => a + b, 0) / positiveDeltas.length,
        )
      : 0;
  const spikeThreshold = Math.max(4000, Math.round(avgPositiveDelta * 1.5));

  const spikeSteps = [];
  const unboundedReadSteps = [];
  const cacheDropSteps = [];
  const modelSwitchSteps = [];

  for (let i = 1; i < timeline.length; i++) {
    const step = timeline[i];
    const remainingSteps = timeline.length - 1 - i;
    if (step.contextDelta >= spikeThreshold) {
      spikeSteps.push({
        stepIndex: step.stepIndex,
        contextDelta: step.contextDelta,
        snowballTokens: Math.max(0, step.contextDelta * remainingSteps),
        remainingSteps,
        toolOutputTokens: step.toolOutputTokens,
        injectionTokens: step.injectionTokens,
        causedByTools: step.causedByTools,
      });
    }
    if (step.hasUnboundedRead && step.contextDelta > 0) {
      const unboundedFiles = step.causedByTools
        .filter((t) => t.name === "read_file" && !t.bounded)
        .map((t) => t.target);
      const attributedTokens =
        step.toolOutputTokens > 0
          ? Math.min(step.contextDelta, step.toolOutputTokens)
          : step.contextDelta;
      unboundedReadSteps.push({
        stepIndex: step.stepIndex,
        contextDelta: step.contextDelta,
        attributedTokens,
        snowballTokens: Math.max(0, attributedTokens * remainingSteps),
        files: unboundedFiles,
        hasSkillRead: step.hasSkillRead,
      });
    }
    if (step.isCacheMiss) {
      cacheDropSteps.push({
        stepIndex: step.stepIndex,
        cacheHitRate: step.cacheHitRate,
        prevCacheHitRate: timeline[i - 1].cacheHitRate,
        inputTokens: step.inputTokens,
        isModelSwitch: step.isModelSwitch,
        injectionTokens: step.injectionTokens,
      });
    }
    if (step.isModelSwitch && timeline[i - 1].contextTotal >= 10000) {
      modelSwitchSteps.push({
        stepIndex: step.stepIndex,
        model: step.model,
        inputTokens: step.inputTokens,
      });
    }
  }

  spikeSteps.sort((a, b) => b.contextDelta - a.contextDelta);
  const topSpikes = spikeSteps.slice(0, 5);

  const drivers = [];
  const levers = [];

  if (initialFloorTokens >= 15000) {
    drivers.push({
      id: "initial-floor",
      severity: initialFloorTokens >= 25000 ? "high" : "medium",
      title: "High initial context floor",
      summary: `Step 1 starts at ${initialFloorTokens.toLocaleString("en-US")} tokens before any file read (system prompt, tool schemas, rules, skill index).`,
      tokensImpact: initialFloorTokens,
      stepIndices: timeline.length > 0 ? [timeline[0].stepIndex] : [],
    });
  }

  const skillReadSteps = unboundedReadSteps.filter((s) => s.hasSkillRead);
  if (skillReadSteps.length > 0) {
    const skillDelta = skillReadSteps.reduce(
      (sum, s) => sum + s.attributedTokens,
      0,
    );
    const skillFiles = [
      ...new Set(
        skillReadSteps.flatMap((s) =>
          s.files.filter((f) => /SKILL\.md$/i.test(f)),
        ),
      ),
    ];
    drivers.push({
      id: "skill-reads",
      severity: "medium",
      title: "Full SKILL.md reads",
      summary: `${skillFiles.join(", ") || "SKILL.md"} read in full (+${skillDelta.toLocaleString("en-US")} ctx tokens across ${skillReadSteps.length} step${skillReadSteps.length === 1 ? "" : "s"}).`,
      tokensImpact: skillDelta,
      stepIndices: skillReadSteps.map((s) => s.stepIndex),
    });
    levers.push(
      "Avoid reading full SKILL.md files when rules or CLI --help already cover the needed commands; read only the relevant section.",
    );
  }

  const nonSkillUnbounded = unboundedReadSteps.filter((s) =>
    s.files.some((f) => !/SKILL\.md$/i.test(f)),
  );
  if (nonSkillUnbounded.length > 0) {
    const deltaSum = nonSkillUnbounded.reduce(
      (sum, s) => sum + s.attributedTokens,
      0,
    );
    const snowballSum = nonSkillUnbounded.reduce(
      (sum, s) => sum + s.snowballTokens,
      0,
    );
    const fileList = [
      ...new Set(
        nonSkillUnbounded.flatMap((s) =>
          s.files.filter((f) => !/SKILL\.md$/i.test(f)),
        ),
      ),
    ].slice(0, 6);
    drivers.push({
      id: "unbounded-reads",
      severity: deltaSum >= 15000 ? "high" : "medium",
      title: "Unbounded read_file calls",
      summary: `${nonSkillUnbounded.length} step(s) read full files without StartLine/EndLine (${fileList.join(", ")}), adding +${deltaSum.toLocaleString("en-US")} ctx (~${snowballSum.toLocaleString("en-US")} snowball tokens re-sent).`,
      tokensImpact: deltaSum,
      stepIndices: nonSkillUnbounded.map((s) => s.stepIndex),
    });
    levers.push(
      "Use rg -n to locate symbols first, then read_file with StartLine/EndLine (80–120 lines) instead of full-file reads.",
    );
  }

  if (topSpikes.length > 0 && nonSkillUnbounded.length === 0) {
    const top = topSpikes[0];
    drivers.push({
      id: "growth-spikes",
      severity: top.contextDelta >= 15000 ? "high" : "medium",
      title: "Large step context spikes",
      summary: `Peak growth at Step ${top.stepIndex} (+${top.contextDelta.toLocaleString("en-US")} ctx, ~${top.snowballTokens.toLocaleString("en-US")} snowball tokens over ${top.remainingSteps} later steps).`,
      tokensImpact: top.contextDelta,
      stepIndices: topSpikes.map((s) => s.stepIndex),
    });
    levers.push(
      "Delegate broad multi-file exploration to a lightweight research subagent returning a compact summary.",
    );
  } else if (nonSkillUnbounded.length >= 2) {
    levers.push(
      "Delegate broad multi-file exploration to a lightweight research subagent returning a compact summary.",
    );
  }

  if (cacheDropSteps.length > 0) {
    const totalUncached = cacheDropSteps.reduce(
      (sum, s) => sum + s.inputTokens,
      0,
    );
    drivers.push({
      id: "cache-drops",
      severity: "high",
      title: "Prompt cache invalidation",
      summary: `${cacheDropSteps.length} step(s) lost prompt cache (${totalUncached.toLocaleString("en-US")} uncached input tokens).`,
      tokensImpact: totalUncached,
      stepIndices: cacheDropSteps.map((s) => s.stepIndex),
    });
  }

  if (modelSwitchSteps.length > 0) {
    const totalSwitchUncached = modelSwitchSteps.reduce(
      (sum, s) => sum + s.inputTokens,
      0,
    );
    drivers.push({
      id: "model-switches",
      severity: "medium",
      title: "Mid-session model switch",
      summary: `${modelSwitchSteps.length} model switch(es) on large context (${totalSwitchUncached.toLocaleString("en-US")} uncached input tokens).`,
      tokensImpact: totalSwitchUncached,
      stepIndices: modelSwitchSteps.map((s) => s.stepIndex),
    });
    levers.push(
      "Avoid switching models mid-session once context is large, as it forces a full 0%-cache recomputation.",
    );
  }

  return {
    initialFloorTokens,
    avgPositiveDelta,
    spikeThreshold,
    topSpikes,
    unboundedReadSteps,
    cacheDropSteps,
    drivers,
    levers: [...new Set(levers)],
  };
}

/**
 * Strip surrounding JSON-encoded quotes if transcript logged stringified args.
 * @param {unknown} value
 * @returns {string}
 */
function stripQuotes(value) {
  if (typeof value !== "string") return "";
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed = JSON.parse(value);
      return typeof parsed === "string" ? parsed : value;
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}
