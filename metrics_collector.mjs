import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const ID_RE = /^[0-9a-f-]{8,}$/i;

const MODEL_CONTEXT_LIMITS = [
  [/gemini-4|gemini-3|gemini-2\.5|gemini-2\.0|gemini-1\.5/i, 1_000_000],
  [
    /claude-3\.5|claude-3\.7|claude-4|claude-sonnet|claude-opus|claude-haiku/i,
    200_000,
  ],
  [/gpt-4o|gpt-4\.1|o1|o3|o4/i, 128_000],
];

const DEFAULT_CONTEXT_LIMIT = 1_000_000;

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
 * @returns {string[]}
 */
function safeReaddir(dirPath) {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

/**
 * Locate Antigravity app data directories containing a `brain/` folder.
 * Uses ANTIGRAVITY_EXECUTABLE_DATA_DIR when running under a language server.
 * @returns {string[]}
 */
export function findAppDataDirs() {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== "sidecar_data") continue;
      const appData = dirname(d);
      return existsSync(join(appData, "brain")) ? [appData] : [];
    }
    return [];
  }
  const root = join(homedir(), ".gemini");
  return safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((candidate) => existsSync(join(candidate, "brain")));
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
 * from a transcript step content string.
 * @param {string} content
 * @param {number | null} stepIndex
 * @param {string | null} createdAt
 * @returns {Array<{ tag: string, stepIndex: number | null, createdAt: string | null, content: string, estimatedTokens: number }>}
 */
export function extractTaggedInjections(content, stepIndex, createdAt) {
  if (!content || typeof content !== "string") return [];
  const tags = [
    "SYSTEM_MESSAGE",
    "ADDITIONAL_METADATA",
    "USER_SETTINGS_CHANGE",
  ];
  const results = [];
  const pattern = new RegExp(`<(${tags.join("|")})>([\\s\\S]*?)<\\/\\1>`, "g");
  for (const match of content.matchAll(pattern)) {
    const body = match[2].trim();
    if (!body) continue;
    results.push({
      tag: match[1],
      stepIndex,
      createdAt,
      content: body,
      estimatedTokens: estimateTokens(body),
    });
  }
  return results;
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
  let firstStepAt = null;
  let lastStepAt = null;
  let firstUserContent = "";
  let firstPlannerInputTokens = null;

  let currentInputTokens = 0;
  let currentCacheReadTokens = 0;
  let currentOutputTokens = 0;

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // Skip partially written trailing line during active writes.
      continue;
    }

    stepsCount += 1;
    if (entry.created_at) {
      if (!firstStepAt) firstStepAt = entry.created_at;
      lastStepAt = entry.created_at;
    }

    if (typeof entry.content === "string" && entry.content) {
      const extracted = extractTaggedInjections(
        entry.content,
        entry.step_index ?? null,
        entry.created_at ?? null,
      );
      systemInjections.push(...extracted);
    }

    if (entry.type === "USER_INPUT") {
      userTurns += 1;
      if (!firstUserContent && typeof entry.content === "string") {
        firstUserContent = entry.content;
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
        firstPlannerInputTokens = inputTokens;
      }

      totalInputTokens += inputTokens;
      totalCacheReadTokens += cacheReadTokens;
      totalOutputTokens += outputTokens;
      totalThinkingTokens += thinkingTokens;

      currentInputTokens = inputTokens;
      currentCacheReadTokens = cacheReadTokens;
      currentOutputTokens = outputTokens;

      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      totalToolCalls += calls.length;

      for (const call of calls) {
        const name =
          typeof call?.name === "string" && call.name ? call.name : "unknown";
        toolCounts.set(name, (toolCounts.get(name) || 0) + 1);

        if (
          name === "invoke_subagent" &&
          call.args &&
          typeof call.args === "object"
        ) {
          subagents.push({
            stepIndex: entry.step_index ?? null,
            createdAt: entry.created_at ?? null,
            role: stripQuotes(call.args.Role),
            typeName: stripQuotes(call.args.TypeName),
            model: stripQuotes(call.args.Model) || "inherit",
          });
        }
      }

      timeline.push({
        stepIndex: entry.step_index ?? timeline.length,
        createdAt: entry.created_at ?? null,
        model: entry.model ?? model,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        contextTotal: inputTokens + cacheReadTokens,
        toolCount: calls.length,
      });
    }
  }

  const contextLimit =
    Number.isFinite(options.contextLimitOverride) &&
    options.contextLimitOverride > 0
      ? options.contextLimitOverride
      : inferContextLimit(model);

  const currentContextTokens = currentInputTokens + currentCacheReadTokens;
  const contextUsagePercent =
    contextLimit > 0
      ? Math.min(100, (currentContextTokens / contextLimit) * 100)
      : 0;

  const totalPromptTokens = totalInputTokens + totalCacheReadTokens;
  const cacheHitRate =
    totalPromptTokens > 0
      ? (totalCacheReadTokens / totalPromptTokens) * 100
      : 0;

  const durationMs =
    firstStepAt && lastStepAt
      ? Math.max(0, Date.parse(lastStepAt) - Date.parse(firstStepAt))
      : 0;

  const tools = [...toolCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const initialUserTokensEst = estimateTokens(firstUserContent);
  const baseSystemTokensEst =
    firstPlannerInputTokens !== null
      ? Math.max(0, firstPlannerInputTokens - initialUserTokensEst)
      : null;

  return {
    model,
    context: {
      currentInputTokens,
      currentCacheReadTokens,
      currentContextTokens,
      currentOutputTokens,
      contextLimit,
      contextUsagePercent: Number(contextUsagePercent.toFixed(2)),
    },
    totals: {
      inputTokens: totalInputTokens,
      cacheReadTokens: totalCacheReadTokens,
      outputTokens: totalOutputTokens,
      thinkingTokens: totalThinkingTokens,
      totalTokens: totalPromptTokens + totalOutputTokens,
      cacheHitRate: Number(cacheHitRate.toFixed(1)),
      stepsCount,
      userTurns,
      plannerTurns,
      toolCallsCount: totalToolCalls,
    },
    timing: {
      firstStepAt,
      lastStepAt,
      durationMs,
    },
    systemPromptEstimate: {
      firstStepInputTokens: firstPlannerInputTokens,
      initialUserTokensEst,
      baseSystemTokensEst,
    },
    systemInjections,
    timeline,
    tools,
    invokedSubagents: subagents,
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

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);

  try {
    const res = await fetch(`http://${address}/${service}/${method}`, {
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

const EFFORT_SUFFIX_RE =
  /\s*\((?:low|medium|high|xhigh|extra\s*high|minimal|max)\)\s*$/i;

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
 * Fetch current user quota from LanguageServerService/GetUserStatus.
 */
export async function collectUserQuota() {
  const res = await callLanguageServerService("GetUserStatus", {});
  if (!res.ok) {
    return {
      available: false,
      error: res.error || "LanguageServerService unavailable",
      planName: null,
      promptCredits: null,
      flowCredits: null,
      models: [],
    };
  }
  return {
    available: true,
    error: null,
    ...parseUserQuota(res.data),
  };
}

/**
 * List local brain conversation IDs sorted by transcript mtime descending.
 * @param {string[]} [appDataDirs]
 * @param {number} [limit]
 * @returns {Array<{ id: string, updatedAt: string, sizeBytes: number }>}
 */
export function listBrainConversations(
  appDataDirs = findAppDataDirs(),
  limit = 25,
) {
  const items = [];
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
        items.push({
          id: entry,
          updatedAt: st.mtime.toISOString(),
          sizeBytes: st.size,
        });
      } catch {
        // Conversation directory without transcript.jsonl yet.
      }
    }
  }
  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return items.slice(0, limit);
}

/**
 * Build a complete metrics snapshot for a conversation.
 * @param {string} conversationId
 * @param {{ contextLimitOverride?: number }} [options]
 * @returns {Promise<object>}
 */
export async function collectConversationMetrics(conversationId, options = {}) {
  const located = locateTranscript(conversationId);
  let transcriptMetrics = null;
  let transcriptError = null;

  if (located) {
    try {
      const raw = readFileSync(located.transcriptPath, "utf-8");
      transcriptMetrics = parseTranscriptMetrics(raw, options);
    } catch (err) {
      transcriptError = err instanceof Error ? err.message : String(err);
    }
  } else {
    transcriptError = conversationId
      ? "Transcript not found for this conversation yet"
      : "No conversationId provided";
  }

  const [convRes, childrenRes, userQuota] = await Promise.all([
    conversationId
      ? callConversationService("GetConversation", { conversationId })
      : Promise.resolve({ ok: false, error: "No conversationId" }),
    conversationId
      ? callConversationService("ListConversations", {
          parentConversationId: conversationId,
          pageSize: 20,
        })
      : Promise.resolve({ ok: false, error: "No conversationId" }),
    collectUserQuota(),
  ]);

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
    contextSources: collectContextSources(located?.appData || null),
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
 * Collect local context sources: rules (GEMINI.md, AGENTS.md, .agents/rules),
 * skills frontmatter, and configured MCP server names (without secret env values).
 * @param {string | null} appDataDir
 * @returns {{ rules: object[], skills: object[], mcpServers: object[] }}
 */
export function collectContextSources(appDataDir = null) {
  const home = homedir();
  const geminiRoot = join(home, ".gemini");
  const configRoot = join(geminiRoot, "config");
  const cwd = process.cwd();

  const rules = [];
  const ruleCandidates = [
    [join(geminiRoot, "GEMINI.md"), "~/.gemini/GEMINI.md", "global"],
    [join(geminiRoot, "AGENTS.md"), "~/.gemini/AGENTS.md", "global"],
    [join(configRoot, "GEMINI.md"), "~/.gemini/config/GEMINI.md", "global"],
    [join(cwd, "GEMINI.md"), "./GEMINI.md", "workspace"],
    [join(cwd, "AGENTS.md"), "./AGENTS.md", "workspace"],
  ];

  for (const [absPath, displayPath, scope] of ruleCandidates) {
    try {
      const content = readFileSync(absPath, "utf-8");
      rules.push({
        path: displayPath,
        scope,
        bytes: Buffer.byteLength(content, "utf-8"),
        estimatedTokens: estimateTokens(content),
      });
    } catch {
      // Rule file not present.
    }
  }

  for (const [dirPath, prefix, scope] of [
    [join(configRoot, "rules"), "~/.gemini/config/rules", "global"],
    [join(cwd, ".agents", "rules"), "./.agents/rules", "workspace"],
  ]) {
    for (const file of safeReaddir(dirPath)) {
      if (!file.endsWith(".md")) continue;
      try {
        const content = readFileSync(join(dirPath, file), "utf-8");
        rules.push({
          path: `${prefix}/${file}`,
          scope,
          bytes: Buffer.byteLength(content, "utf-8"),
          estimatedTokens: estimateTokens(content),
        });
      } catch {
        // Ignore unreadable rule file.
      }
    }
  }

  const skills = [];
  const seenSkills = new Set();
  const skillRoots = [
    [join(cwd, ".agents", "skills"), "workspace"],
    [join(configRoot, "skills"), "global"],
    ...(appDataDir ? [[join(appDataDir, "builtin", "skills"), "builtin"]] : []),
  ];

  for (const [rootDir, scope] of skillRoots) {
    for (const dirName of safeReaddir(rootDir)) {
      const skillFile = join(rootDir, dirName, "SKILL.md");
      try {
        const md = readFileSync(skillFile, "utf-8");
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
      } catch {
        // Not a skill folder.
      }
    }
  }

  const mcpServers = [];
  for (const [mcpPath, scope] of [
    [join(configRoot, "mcp_config.json"), "global"],
    [join(cwd, ".agents", "mcp_config.json"), "workspace"],
  ]) {
    try {
      const parsed = JSON.parse(readFileSync(mcpPath, "utf-8"));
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
    } catch {
      // No MCP config at this path.
    }
  }

  return { rules, skills, mcpServers };
}

/**
 * Collect lightweight context/token summary for a child/subagent conversation.
 * @param {string} conversationId
 * @returns {object | null}
 */
function collectChildSummary(conversationId) {
  const located = locateTranscript(conversationId);
  if (!located) return null;
  try {
    const raw = readFileSync(located.transcriptPath, "utf-8");
    const parsed = parseTranscriptMetrics(raw);
    return {
      model: parsed.model,
      currentContextTokens: parsed.context.currentContextTokens,
      totalTokens: parsed.totals.totalTokens,
      toolCallsCount: parsed.totals.toolCallsCount,
    };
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
