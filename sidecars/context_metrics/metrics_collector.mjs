import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ID_RE = /^[0-9a-f-]{8,}$/i;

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
const EFFORT_SUFFIX_RE =
  /\s*\((?:low|medium|high|xhigh|extra\s*high|minimal|max)\)\s*$/i;

let appDataDirsCache = null;
const transcriptMetricsCache = new Map();
const childSummaryCache = new Map();
let userQuotaCache = null;
const contextSourcesCache = new Map();

/**
 * Reset all module-level caches (intended for unit tests).
 */
export function resetCachesForTest() {
  appDataDirsCache = null;
  transcriptMetricsCache.clear();
  childSummaryCache.clear();
  userQuotaCache = null;
  contextSourcesCache.clear();
}

/**
 * Insert or update an entry in a bounded LRU Map.
 * @param {Map<string, unknown>} cache
 * @param {string} key
 * @param {unknown} value
 * @param {number} maxSize
 */
function setBoundedCache(cache, key, value, maxSize) {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxSize) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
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
 * Safely list directory entries without throwing on missing/unreadable dirs.
 * @param {string} dirPath
 * @param {string[] | null} [warnings]
 * @param {{ dirsOnly?: boolean }} [options]
 * @returns {string[]}
 */
function safeReaddir(dirPath, warnings = null, options = {}) {
  try {
    if (options.dirsOnly) {
      return readdirSync(dirPath, { withFileTypes: true })
        .filter(
          (entry) =>
            !entry.name.startsWith(".") &&
            (entry.isDirectory() || entry.isSymbolicLink()),
        )
        .map((entry) => entry.name);
    }
    return readdirSync(dirPath);
  } catch (err) {
    if (warnings && err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
      warnings.push(
        `Failed to read directory ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return [];
  }
}

/**
 * Read an optional UTF-8 file, ignoring ENOENT/ENOTDIR and recording other errors as warnings.
 * @param {string} filePath
 * @param {string[]} warnings
 * @returns {string | null}
 */
function readOptionalFile(filePath, warnings) {
  try {
    return readFileSync(filePath, "utf-8");
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
      warnings.push(
        `Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }
}

/**
 * Locate Antigravity app data directories containing a `brain/` folder.
 * Uses ANTIGRAVITY_EXECUTABLE_DATA_DIR when running under a language server.
 * Memoized per ANTIGRAVITY_EXECUTABLE_DATA_DIR value.
 * @returns {string[]}
 */
export function findAppDataDirs() {
  const envKey = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ?? "";
  if (appDataDirsCache && appDataDirsCache.envKey === envKey) {
    return appDataDirsCache.dirs;
  }

  let dirs;
  if (envKey) {
    dirs = [];
    for (let d = envKey; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== "sidecar_data") continue;
      const appData = dirname(d);
      if (existsSync(join(appData, "brain"))) {
        dirs = [appData];
      }
      break;
    }
  } else {
    const root = join(homedir(), ".gemini");
    dirs = safeReaddir(root)
      .sort()
      .map((name) => join(root, name))
      .filter((candidate) => existsSync(join(candidate, "brain")));
  }

  appDataDirsCache = { envKey, dirs };
  return dirs;
}

/**
 * Find the transcript.jsonl path for a given conversation ID across appDataDirs.
 * @param {string} conversationId
 * @param {string[]} [appDataDirs]
 * @returns {{ appData: string, transcriptPath: string } | null}
 */
export function locateTranscript(
  conversationId,
  appDataDirs = findAppDataDirs(),
) {
  if (!conversationId || !ID_RE.test(conversationId)) return null;
  for (const appData of appDataDirs) {
    const transcriptPath = join(
      appData,
      "brain",
      conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    if (existsSync(transcriptPath)) {
      return { appData, transcriptPath };
    }
  }
  return null;
}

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
        prev.contextTotal >= 10000 &&
        ((cacheReadTokens === 0 && inputTokens > 0) ||
          (prev.cacheHitRate >= 50 && stepCacheHitRate < 35)),
      );
      const causedByTools = prev ? pendingTools : [];
      const hasUnboundedRead = causedByTools.some(
        (t) => t.name === "read_file" && !t.bounded,
      );
      const hasSkillRead = causedByTools.some((t) => t.isSkillRead);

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
        toolOutputTokens: prev ? pendingToolOutputTokens : 0,
        injectionTokens: prev ? pendingInjectionTokens : 0,
        userTokens: prev ? pendingUserTokens : 0,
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

  const contextLimit =
    Number.isFinite(options.contextLimitOverride) &&
    options.contextLimitOverride > 0
      ? options.contextLimitOverride
      : inferContextLimit(model);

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
      unboundedReadSteps.push({
        stepIndex: step.stepIndex,
        contextDelta: step.contextDelta,
        snowballTokens: Math.max(0, step.contextDelta * remainingSteps),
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
      (sum, s) => sum + s.contextDelta,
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
      (sum, s) => sum + s.contextDelta,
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
    const hadModelSwitch = cacheDropSteps.some((s) => s.isModelSwitch);
    drivers.push({
      id: "cache-drops",
      severity: "high",
      title: hadModelSwitch
        ? "Cache invalidation & model switch"
        : "Prompt cache invalidation",
      summary: `${cacheDropSteps.length} step(s) lost prompt cache (${totalUncached.toLocaleString("en-US")} uncached input tokens)${hadModelSwitch ? ", including a model switch" : ""}.`,
      tokensImpact: totalUncached,
      stepIndices: cacheDropSteps.map((s) => s.stepIndex),
    });
    if (hadModelSwitch) {
      levers.push(
        "Avoid switching models mid-session once context is large, as it forces a full 0%-cache recomputation.",
      );
    }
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

/**
 * Call an Antigravity Connect HTTP+JSON service on ANTIGRAVITY_LS_ADDRESS.
 * @param {string} service
 * @param {string} method
 * @param {object} payload
 * @param {string} csrfHeader
 * @returns {Promise<{ ok: boolean, data?: object, error?: string }>}
 */
async function callConnectService(service, method, payload, csrfHeader) {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || !csrfToken) {
    return {
      ok: false,
      error:
        "ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN not available in sidecar environment",
    };
  }

  const baseUrl = /^https?:\/\//i.test(address)
    ? address.replace(/\/+$/, "")
    : `http://${address}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);

  try {
    const res = await fetch(`${baseUrl}/${service}/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        [csrfHeader]: csrfToken,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return {
        ok: false,
        error: `HTTP ${res.status}: ${text || res.statusText}`,
      };
    }

    const data = await res.json();
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Call Antigravity ConversationService over Connect HTTP+JSON when env vars are present.
 * @param {string} method
 * @param {object} payload
 * @returns {Promise<{ ok: boolean, data?: object, error?: string }>}
 */
export async function callConversationService(method, payload) {
  return callConnectService(
    "product.v1.ConversationService",
    method,
    payload,
    "x-antigravity-csrf-token",
  );
}

/**
 * Call Antigravity LanguageServerService over Connect HTTP+JSON when env vars are present.
 * @param {string} method
 * @param {object} payload
 * @returns {Promise<{ ok: boolean, data?: object, error?: string }>}
 */
export async function callLanguageServerService(method, payload) {
  return callConnectService(
    "exa.language_server_pb.LanguageServerService",
    method,
    payload,
    "x-codeium-csrf-token",
  );
}

/**
 * Strip trailing effort level suffix (e.g. "(High)", "(Medium)") from a model label.
 * @param {string} label
 * @returns {string}
 */
export function normalizeModelLabel(label) {
  return String(label || "Unknown")
    .replace(EFFORT_SUFFIX_RE, "")
    .trim();
}

/**
 * Parse user quota & credits from a LanguageServerService/GetUserStatus payload,
 * grouping model variants that differ only by effort level.
 * @param {object | null | undefined} data
 * @returns {{
 *   planName: string | null,
 *   promptCredits: { available: number, monthly: number } | null,
 *   flowCredits: { available: number, monthly: number } | null,
 *   models: Array<{
 *     label: string,
 *     modelIds: string[],
 *     modelAliases: string[],
 *     remainingFraction: number,
 *     remainingPercent: number,
 *     resetTime: string | null,
 *   }>,
 * }}
 */
export function parseUserQuota(data) {
  const us = data?.userStatus || {};
  const planStatus = us.planStatus || {};
  const planInfo = planStatus.planInfo || {};

  const promptCredits =
    planStatus.availablePromptCredits != null ||
    planInfo.monthlyPromptCredits != null
      ? {
          available: Number(planStatus.availablePromptCredits) || 0,
          monthly: Number(planInfo.monthlyPromptCredits) || 0,
        }
      : null;

  const flowCredits =
    planStatus.availableFlowCredits != null ||
    planInfo.monthlyFlowCredits != null
      ? {
          available: Number(planStatus.availableFlowCredits) || 0,
          monthly: Number(planInfo.monthlyFlowCredits) || 0,
        }
      : null;

  const configs = us.cascadeModelConfigData?.clientModelConfigs || [];
  const grouped = new Map();
  for (const cfg of configs) {
    if (!cfg?.quotaInfo || cfg.quotaInfo.remainingFraction == null) continue;
    const rawFrac = Number(cfg.quotaInfo.remainingFraction);
    const remainingFraction = Number.isFinite(rawFrac)
      ? Math.max(0, Math.min(1, rawFrac))
      : 0;
    const baseLabel = normalizeModelLabel(
      cfg.label || cfg.modelId || "Unknown",
    );
    const key = baseLabel.toLowerCase();

    if (!grouped.has(key)) {
      grouped.set(key, {
        label: baseLabel,
        modelIds: [],
        modelAliases: [],
        remainingFraction,
        remainingPercent: Math.round(remainingFraction * 1000) / 10,
        resetTime: cfg.quotaInfo.resetTime || null,
      });
    }

    const entry = grouped.get(key);
    if (cfg.modelId && !entry.modelIds.includes(cfg.modelId)) {
      entry.modelIds.push(cfg.modelId);
    }
    const alias = cfg.modelOrAlias?.model;
    if (alias && !entry.modelAliases.includes(alias)) {
      entry.modelAliases.push(alias);
    }
    if (remainingFraction < entry.remainingFraction) {
      entry.remainingFraction = remainingFraction;
      entry.remainingPercent = Math.round(remainingFraction * 1000) / 10;
    }
    if (!entry.resetTime && cfg.quotaInfo.resetTime) {
      entry.resetTime = cfg.quotaInfo.resetTime;
    }
  }

  return {
    planName: planInfo.planName || null,
    promptCredits,
    flowCredits,
    models: Array.from(grouped.values()),
  };
}

/**
 * Fetch current user quota from LanguageServerService/GetUserStatus (30s TTL cache).
 * @param {{ forceRefresh?: boolean }} [options]
 */
export async function collectUserQuota(options = {}) {
  const now = Date.now();
  if (
    !options.forceRefresh &&
    userQuotaCache &&
    now - userQuotaCache.ts < TTL_CACHE_MS
  ) {
    return userQuotaCache.value;
  }

  const res = await callLanguageServerService("GetUserStatus", {});
  const value = res.ok
    ? {
        available: true,
        error: null,
        ...parseUserQuota(res.data),
      }
    : {
        available: false,
        error: res.error || "LanguageServerService unavailable",
        planName: null,
        promptCredits: null,
        flowCredits: null,
        models: [],
      };

  userQuotaCache = { ts: now, value };
  return value;
}

/**
 * List local brain conversation IDs sorted by transcript mtime descending, deduplicated by id.
 * @param {string[]} [appDataDirs]
 * @param {number} [limit]
 * @returns {Array<{ id: string, updatedAt: string, sizeBytes: number }>}
 */
export function listBrainConversations(
  appDataDirs = findAppDataDirs(),
  limit = 25,
) {
  const byId = new Map();
  for (const appData of appDataDirs) {
    const brainDir = join(appData, "brain");
    for (const entry of safeReaddir(brainDir)) {
      if (!ID_RE.test(entry)) continue;
      const transcriptPath = join(
        brainDir,
        entry,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      try {
        const st = statSync(transcriptPath);
        const updatedAt = st.mtime.toISOString();
        const existing = byId.get(entry);
        if (!existing || updatedAt > existing.updatedAt) {
          byId.set(entry, {
            id: entry,
            updatedAt,
            sizeBytes: st.size,
          });
        }
      } catch (err) {
        if (err?.code !== "ENOENT") {
          // Ignore unreadable conversation dir during listing.
        }
      }
    }
  }
  const items = Array.from(byId.values());
  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return items.slice(0, limit);
}

/**
 * Convert a URI or path-like string to a local filesystem path if valid.
 * @param {unknown} candidate
 * @returns {string | null}
 */
function normalizePathCandidate(candidate) {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Resolve workspacePath from GetConversation response metadata or explicit override.
 * Never falls back to process.cwd().
 * @param {object | null | undefined} convData
 * @param {string | null} [explicitWorkspacePath]
 * @returns {string | null}
 */
export function resolveWorkspacePath(convData, explicitWorkspacePath = null) {
  if (
    typeof explicitWorkspacePath === "string" &&
    explicitWorkspacePath.trim()
  ) {
    return explicitWorkspacePath.trim();
  }
  const conv = convData?.conversation || convData;
  if (!conv || typeof conv !== "object") return null;

  const uriLists = [
    conv.metadata?.workspaceUris,
    conv.workspaceUris,
    conv.state?.workspaceUris,
    conv.annotations?.workspaceUris,
  ];
  for (const list of uriLists) {
    if (!Array.isArray(list)) continue;
    for (const uri of list) {
      const resolved = normalizePathCandidate(uri);
      if (resolved) return resolved;
    }
  }

  const projectIds = [
    conv.metadata?.projectId,
    conv.projectId,
    conv.state?.projectId,
  ];
  for (const pid of projectIds) {
    const resolved = normalizePathCandidate(pid);
    if (resolved) return resolved;
  }

  return null;
}

/**
 * Build a complete metrics snapshot for a conversation.
 * @param {string} conversationId
 * @param {{ contextLimitOverride?: number, forceRefresh?: boolean, workspacePath?: string }} [options]
 * @returns {Promise<object>}
 */
export async function collectConversationMetrics(conversationId, options = {}) {
  const isValidId = Boolean(conversationId && ID_RE.test(conversationId));
  const located = isValidId ? locateTranscript(conversationId) : null;
  let transcriptMetrics = null;
  let transcriptError = null;

  if (located) {
    try {
      const st = statSync(located.transcriptPath);
      const cacheKey = `${located.transcriptPath}\0${st.mtimeMs}\0${st.size}\0${options.contextLimitOverride ?? ""}`;
      const cached = transcriptMetricsCache.get(cacheKey);
      if (cached) {
        setBoundedCache(
          transcriptMetricsCache,
          cacheKey,
          cached,
          TRANSCRIPT_CACHE_MAX,
        );
        transcriptMetrics = cached;
      } else {
        const raw = readFileSync(located.transcriptPath, "utf-8");
        transcriptMetrics = parseTranscriptMetrics(raw, options);
        setBoundedCache(
          transcriptMetricsCache,
          cacheKey,
          transcriptMetrics,
          TRANSCRIPT_CACHE_MAX,
        );
      }
    } catch (err) {
      transcriptError = err instanceof Error ? err.message : String(err);
    }
  } else {
    transcriptError = conversationId
      ? "Transcript not found for this conversation yet"
      : "No conversationId provided";
  }

  const [convRes, childrenRes, userQuota] = await Promise.all([
    isValidId
      ? callConversationService("GetConversation", { conversationId })
      : Promise.resolve({
          ok: false,
          error: conversationId
            ? "Invalid conversationId"
            : "No conversationId",
        }),
    isValidId
      ? callConversationService("ListConversations", {
          parentConversationId: conversationId,
          pageSize: 20,
        })
      : Promise.resolve({
          ok: false,
          error: conversationId
            ? "Invalid conversationId"
            : "No conversationId",
        }),
    collectUserQuota({ forceRefresh: Boolean(options.forceRefresh) }),
  ]);

  const workspacePath = resolveWorkspacePath(
    convRes.ok ? convRes.data : null,
    options.workspacePath ?? null,
  );

  const childConversations =
    childrenRes.ok && Array.isArray(childrenRes.data?.conversations)
      ? childrenRes.data.conversations.map((c) => ({
          id: c.id,
          title: c.annotations?.title || c.state?.summary || c.id,
          runState: c.state?.runState || "RUN_STATE_IDLE",
          updateTime: c.state?.updateTime || null,
          metrics: collectChildSummary(c.id),
        }))
      : [];

  return {
    conversationId: conversationId || null,
    collectedAt: new Date().toISOString(),
    transcriptAvailable: Boolean(transcriptMetrics),
    transcriptError,
    metrics: transcriptMetrics,
    userQuota,
    contextSources: collectContextSources(
      located?.appData || null,
      workspacePath,
      { forceRefresh: Boolean(options.forceRefresh) },
    ),
    conversationService: {
      available: convRes.ok,
      error: convRes.ok ? null : convRes.error,
      conversation: convRes.ok ? convRes.data : null,
    },
    childConversations,
  };
}

/**
 * Parse YAML frontmatter name & description from a SKILL.md file.
 * @param {string} markdown
 * @returns {{ name: string, description: string }}
 */
export function parseSkillFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return { name: "", description: "" };
  const fm = match[1];
  const nameMatch = /^name:\s*(.+)$/m.exec(fm);
  const name = nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, "") : "";

  let description = "";
  const descBlock = /^description:\s*[>-]+\r?\n((?:[ \t]+.*\r?\n?)*)/m.exec(fm);
  if (descBlock) {
    description = descBlock[1]
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" ");
  } else {
    const descInline = /^description:\s*(.+)$/m.exec(fm);
    if (descInline) {
      description = descInline[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  return { name, description };
}

/**
 * Collect local context sources: rules, skills frontmatter, and configured MCP server names.
 * Cached for 30s per (appDataDir, workspacePath) unless forceRefresh is true.
 * @param {string | null} [appDataDir]
 * @param {string | null} [workspacePath]
 * @param {{ forceRefresh?: boolean }} [options]
 * @returns {{ workspacePath: string | null, rules: object[], skills: object[], mcpServers: object[], warnings: string[] }}
 */
export function collectContextSources(
  appDataDir = null,
  workspacePath = null,
  options = {},
) {
  const normalizedWorkspace =
    typeof workspacePath === "string" && workspacePath.trim()
      ? workspacePath.trim()
      : null;
  const cacheKey = `${appDataDir || ""}\0${normalizedWorkspace || ""}`;
  const now = Date.now();

  if (!options.forceRefresh) {
    const cached = contextSourcesCache.get(cacheKey);
    if (cached && now - cached.ts < TTL_CACHE_MS) {
      return cached.value;
    }
  }

  const home = homedir();
  const geminiRoot = join(home, ".gemini");
  const configRoot = join(geminiRoot, "config");
  const pluginsRoot = join(configRoot, "plugins");
  const warnings = [];

  const pluginDirs = safeReaddir(pluginsRoot, warnings, { dirsOnly: true });

  const rules = [];
  const ruleCandidates = [
    [join(geminiRoot, "GEMINI.md"), "~/.gemini/GEMINI.md", "global"],
    [join(geminiRoot, "AGENTS.md"), "~/.gemini/AGENTS.md", "global"],
    [join(configRoot, "GEMINI.md"), "~/.gemini/config/GEMINI.md", "global"],
  ];

  if (normalizedWorkspace) {
    ruleCandidates.push(
      [join(normalizedWorkspace, "GEMINI.md"), "./GEMINI.md", "workspace"],
      [join(normalizedWorkspace, "AGENTS.md"), "./AGENTS.md", "workspace"],
    );
  }

  for (const [absPath, displayPath, scope] of ruleCandidates) {
    const content = readOptionalFile(absPath, warnings);
    if (content !== null) {
      rules.push({
        path: displayPath,
        scope,
        bytes: Buffer.byteLength(content, "utf-8"),
        estimatedTokens: estimateTokens(content),
      });
    }
  }

  const ruleDirCandidates = [
    [join(configRoot, "rules"), "~/.gemini/config/rules", "global"],
  ];
  if (normalizedWorkspace) {
    ruleDirCandidates.push(
      [
        join(normalizedWorkspace, ".agents", "rules"),
        "./.agents/rules",
        "workspace",
      ],
      [
        join(normalizedWorkspace, ".agent", "rules"),
        "./.agent/rules",
        "workspace",
      ],
    );
  }
  for (const pluginName of pluginDirs) {
    ruleDirCandidates.push([
      join(pluginsRoot, pluginName, "rules"),
      `~/.gemini/config/plugins/${pluginName}/rules`,
      "plugin",
    ]);
  }

  for (const [dirPath, prefix, scope] of ruleDirCandidates) {
    for (const file of safeReaddir(dirPath, warnings)) {
      if (!file.endsWith(".md")) continue;
      const content = readOptionalFile(join(dirPath, file), warnings);
      if (content !== null) {
        rules.push({
          path: `${prefix}/${file}`,
          scope,
          bytes: Buffer.byteLength(content, "utf-8"),
          estimatedTokens: estimateTokens(content),
        });
      }
    }
  }

  const skills = [];
  const seenSkills = new Set();
  const skillRoots = [];
  if (normalizedWorkspace) {
    skillRoots.push(
      [join(normalizedWorkspace, ".agents", "skills"), "workspace"],
      [join(normalizedWorkspace, ".agent", "skills"), "workspace"],
    );
  }
  skillRoots.push([join(configRoot, "skills"), "global"]);
  for (const pluginName of pluginDirs) {
    skillRoots.push([join(pluginsRoot, pluginName, "skills"), "plugin"]);
  }
  if (appDataDir) {
    skillRoots.push([join(appDataDir, "builtin", "skills"), "builtin"]);
  }

  for (const [rootDir, scope] of skillRoots) {
    for (const dirName of safeReaddir(rootDir, warnings, { dirsOnly: true })) {
      const skillFile = join(rootDir, dirName, "SKILL.md");
      const md = readOptionalFile(skillFile, warnings);
      if (md === null) continue;
      const meta = parseSkillFrontmatter(md);
      const skillName = meta.name || dirName;
      const key = `${scope}:${skillName}`;
      if (seenSkills.has(key)) continue;
      seenSkills.add(key);
      skills.push({
        name: skillName,
        scope,
        description: meta.description,
      });
    }
  }

  const mcpServers = [];
  const mcpCandidates = [[join(configRoot, "mcp_config.json"), "global"]];
  if (appDataDir) {
    mcpCandidates.push([join(appDataDir, "mcp_config.json"), "global"]);
  }
  if (normalizedWorkspace) {
    mcpCandidates.push(
      [join(normalizedWorkspace, ".agents", "mcp_config.json"), "workspace"],
      [join(normalizedWorkspace, ".agent", "mcp_config.json"), "workspace"],
    );
  }
  for (const pluginName of pluginDirs) {
    mcpCandidates.push([
      join(pluginsRoot, pluginName, "mcp_config.json"),
      "plugin",
    ]);
  }

  for (const [mcpPath, scope] of mcpCandidates) {
    const raw = readOptionalFile(mcpPath, warnings);
    if (raw === null) continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      warnings.push(
        `Malformed JSON in ${mcpPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    const servers = parsed?.mcpServers || {};
    for (const [name, cfg] of Object.entries(servers)) {
      if (!cfg || typeof cfg !== "object") continue;
      mcpServers.push({
        name,
        scope,
        transport: cfg.url || cfg.serverUrl ? "http" : "stdio",
        disabled: Boolean(cfg.disabled),
      });
    }
  }

  const value = {
    workspacePath: normalizedWorkspace,
    rules,
    skills,
    mcpServers,
    warnings,
  };
  contextSourcesCache.set(cacheKey, { ts: now, value });
  return value;
}

/**
 * Lightweight fast line scanner for child/subagent transcript summary.
 * Cached by (path, mtimeMs, size).
 * @param {string} conversationId
 * @returns {{ model: string | null, currentContextTokens: number, totalTokens: number, toolCallsCount: number } | null}
 */
export function collectChildSummary(conversationId) {
  const located = locateTranscript(conversationId);
  if (!located) return null;
  try {
    const st = statSync(located.transcriptPath);
    const cacheKey = `${located.transcriptPath}\0${st.mtimeMs}\0${st.size}`;
    const cached = childSummaryCache.get(cacheKey);
    if (cached) {
      setBoundedCache(childSummaryCache, cacheKey, cached, CHILD_CACHE_MAX);
      return cached;
    }

    const raw = readFileSync(located.transcriptPath, "utf-8");
    const lines = raw.split(/\r?\n/);
    let model = null;
    let currentContextTokens = 0;
    let totalTokens = 0;
    let toolCallsCount = 0;

    for (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.type !== "PLANNER_RESPONSE") continue;
      if (typeof entry.model === "string" && entry.model) {
        model = entry.model;
      }
      const inputTokens = Number(entry.input_tokens) || 0;
      const cacheReadTokens = Number(entry.cache_read_tokens) || 0;
      const outputTokens = Number(entry.output_tokens) || 0;
      currentContextTokens = inputTokens + cacheReadTokens;
      totalTokens += inputTokens + cacheReadTokens + outputTokens;
      if (Array.isArray(entry.tool_calls)) {
        toolCallsCount += entry.tool_calls.length;
      }
    }

    const summary = {
      model,
      currentContextTokens,
      totalTokens,
      toolCallsCount,
    };
    setBoundedCache(childSummaryCache, cacheKey, summary, CHILD_CACHE_MAX);
    return summary;
  } catch {
    return null;
  }
}

/**
 * List conversations from ConversationService with fallback to local brain/ scan.
 * @returns {Promise<{ source: string, serviceError: string | null, conversations: object[] }>}
 */
export async function listAllConversations() {
  const res = await callConversationService("ListConversations", {
    pageSize: 30,
    includeArchived: false,
  });
  if (res.ok && Array.isArray(res.data?.conversations)) {
    return {
      source: "ConversationService",
      serviceError: null,
      conversations: res.data.conversations.map((c) => ({
        id: c.id,
        title: c.annotations?.title || c.state?.summary || c.id,
        runState: c.state?.runState || "RUN_STATE_IDLE",
        updateTime: c.state?.updateTime || null,
        pinned: Boolean(c.annotations?.pinned),
        starred: Boolean(c.annotations?.starred),
        tags: Array.isArray(c.annotations?.tags) ? c.annotations.tags : [],
      })),
    };
  }

  const brainItems = listBrainConversations();
  return {
    source: "brain_fs",
    serviceError: res.error || "ConversationService unavailable",
    conversations: brainItems.map((item) => ({
      id: item.id,
      title: item.id,
      runState: null,
      updateTime: item.updatedAt,
      sizeBytes: item.sizeBytes,
    })),
  };
}
