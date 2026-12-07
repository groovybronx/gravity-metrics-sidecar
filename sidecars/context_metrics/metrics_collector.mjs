import { readFileSync, statSync } from "node:fs";
import {
  ID_RE,
  collectContextSources,
  findAppDataDirs,
  listBrainConversations,
  locateTranscript,
  parseSkillFrontmatter,
  resetContextSourcesCaches,
  resolveWorkspacePath,
} from "./context_sources.mjs";
import {
  callConversationService,
  callLanguageServerService,
  collectUserQuota,
  normalizeModelLabel,
  parseUserQuota,
  resetQuotaCache,
} from "./rpc_client.mjs";
import {
  estimateTokens,
  extractTaggedInjections,
  inferContextLimit,
  isKnownContextLimit,
  parseTranscriptMetrics,
} from "./transcript_parser.mjs";

export {
  ID_RE,
  callConversationService,
  callLanguageServerService,
  collectContextSources,
  collectUserQuota,
  estimateTokens,
  extractTaggedInjections,
  findAppDataDirs,
  inferContextLimit,
  isKnownContextLimit,
  listBrainConversations,
  locateTranscript,
  normalizeModelLabel,
  parseSkillFrontmatter,
  parseTranscriptMetrics,
  parseUserQuota,
  resolveWorkspacePath,
};

const TRANSCRIPT_CACHE_MAX = 50;
const CHILD_CACHE_MAX = 100;

const transcriptMetricsCache = new Map();
const childSummaryCache = new Map();
const inFlightMetrics = new Map();

/**
 * Reset all module-level caches (intended for unit tests).
 */
export function resetCachesForTest() {
  transcriptMetricsCache.clear();
  childSummaryCache.clear();
  inFlightMetrics.clear();
  resetQuotaCache();
  resetContextSourcesCaches();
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
 * Build a complete metrics snapshot for a conversation.
 * @param {string} conversationId
 * @param {{ contextLimitOverride?: number, forceRefresh?: boolean, workspacePath?: string }} [options]
 * @returns {Promise<object>}
 */
export async function collectConversationMetrics(conversationId, options = {}) {
  const inFlightKey = `${conversationId || ""}\0${options.contextLimitOverride ?? ""}\0${options.workspacePath ?? ""}`;
  if (!options.forceRefresh && inFlightMetrics.has(inFlightKey)) {
    return inFlightMetrics.get(inFlightKey);
  }

  const promise = collectConversationMetricsInternal(
    conversationId,
    options,
  ).finally(() => {
    if (inFlightMetrics.get(inFlightKey) === promise) {
      inFlightMetrics.delete(inFlightKey);
    }
  });
  inFlightMetrics.set(inFlightKey, promise);
  return promise;
}

/**
 * Internal implementation of collectConversationMetrics without in-flight deduplication.
 * @param {string} conversationId
 * @param {{ contextLimitOverride?: number, forceRefresh?: boolean, workspacePath?: string }} [options]
 * @returns {Promise<object>}
 */
async function collectConversationMetricsInternal(
  conversationId,
  options = {},
) {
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