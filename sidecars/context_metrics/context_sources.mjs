import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { estimateTokens } from "./transcript_parser.mjs";

export const ID_RE = /^[0-9a-f-]{8,}$/i;
const TTL_CACHE_MS = 30_000;

let appDataDirsCache = null;
const contextSourcesCache = new Map();

/**
 * Reset appDataDirs and contextSources caches (intended for unit tests).
 */
export function resetContextSourcesCaches() {
  appDataDirsCache = null;
  contextSourcesCache.clear();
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
