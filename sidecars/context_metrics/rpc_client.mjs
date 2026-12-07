const TTL_CACHE_MS = 30_000;
const EFFORT_SUFFIX_RE =
  /\s*\((?:low|medium|high|xhigh|extra\s*high|minimal|max)\)\s*$/i;

let userQuotaCache = null;

/**
 * Reset the user quota TTL cache (intended for unit tests).
 */
export function resetQuotaCache() {
  userQuotaCache = null;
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
