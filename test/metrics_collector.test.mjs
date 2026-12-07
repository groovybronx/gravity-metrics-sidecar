import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  collectChildSummary,
  collectContextSources,
  collectConversationMetrics,
  collectUserQuota,
  extractTaggedInjections,
  findAppDataDirs,
  inferContextLimit,
  isKnownContextLimit,
  listBrainConversations,
  parseSkillFrontmatter,
  parseTranscriptMetrics,
  parseUserQuota,
  resetCachesForTest,
  resolveWorkspacePath,
} from "../sidecars/context_metrics/metrics_collector.mjs";

test("inferContextLimit detects known model families", () => {
  assert.equal(inferContextLimit("gemini-4-hydrogen-medium"), 1_000_000);
  assert.equal(inferContextLimit("gemini-2.5-pro"), 1_000_000);
  assert.equal(inferContextLimit("gemini-1.5-flash"), 1_000_000);
  assert.equal(inferContextLimit("claude-3.7-sonnet"), 200_000);
  assert.equal(inferContextLimit("claude-opus-4"), 200_000);
  assert.equal(inferContextLimit("gpt-4.1"), 1_047_576);
  assert.equal(inferContextLimit("gpt-4.1-mini"), 1_047_576);
  assert.equal(inferContextLimit("o1"), 200_000);
  assert.equal(inferContextLimit("o3-mini"), 200_000);
  assert.equal(inferContextLimit("o4-mini"), 200_000);
  assert.equal(inferContextLimit("gpt-4o"), 128_000);
  // Ensure \b prevents false positives on substrings like "foo1" or "pro3"
  assert.equal(inferContextLimit("custom-foo1-model"), 1_000_000);
  assert.equal(inferContextLimit("custom-pro3-model"), 1_000_000);
  assert.equal(inferContextLimit(null), 1_000_000);
});

test("extractTaggedInjections isolates system/metadata blocks, strips USER_REQUEST, and truncates at 4000 chars", () => {
  const longBody = "x".repeat(4500);
  const text = [
    "<USER_REQUEST><SYSTEM_MESSAGE>Inside user request</SYSTEM_MESSAGE></USER_REQUEST>",
    "<ADDITIONAL_METADATA>Time: now</ADDITIONAL_METADATA>",
    "<SYSTEM_MESSAGE>Reminder: verify</SYSTEM_MESSAGE>",
    `<USER_SETTINGS_CHANGE>${longBody}</USER_SETTINGS_CHANGE>`,
  ].join("\n");

  const items = extractTaggedInjections(text, 0, "2026-11-25T01:00:00Z");
  assert.equal(items.length, 3);
  assert.deepEqual(
    items.map((i) => i.tag),
    ["ADDITIONAL_METADATA", "SYSTEM_MESSAGE", "USER_SETTINGS_CHANGE"],
  );
  assert.equal(items[1].content, "Reminder: verify");
  assert.equal(items[1].truncated, false);
  assert.equal(items[1].originalLength, "Reminder: verify".length);
  assert.equal(items[2].truncated, true);
  assert.equal(items[2].originalLength, 4500);
  assert.equal(items[2].content.length, 4000);
});

test("parseSkillFrontmatter extracts name and description", () => {
  const md = `---
name: my-skill
description: >-
  Does something useful.
---
# Body`;
  assert.deepEqual(parseSkillFrontmatter(md), {
    name: "my-skill",
    description: "Does something useful.",
  });
});

test("parseTranscriptMetrics computes context, timeline deltas, compaction, model switch, subagents, and timing", () => {
  const sample = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-11-25T01:00:00Z",
      content:
        "<USER_REQUEST>hi</USER_REQUEST><SYSTEM_MESSAGE>Note</SYSTEM_MESSAGE>",
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-25T01:00:05Z",
      model: "gemini-4-hydrogen-medium",
      input_tokens: 10000,
      cache_read_tokens: 2000,
      output_tokens: 500,
      thinking_tokens: 120,
      content:
        "<SYSTEM_MESSAGE>Should be ignored in PLANNER_RESPONSE</SYSTEM_MESSAGE>",
      tool_calls: [
        { name: "read_file", args: { Path: '"a.txt"' } },
        { name: "read_file", args: { Path: '"b.txt"' } },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      // 10-minute gap should be capped at 300_000 ms for activeDurationMs
      created_at: "2026-11-25T01:10:05Z",
      model: "claude-3.7-sonnet",
      input_tokens: 5000,
      cache_read_tokens: 15000,
      output_tokens: 700,
      thinking_tokens: 80,
      tool_calls: [
        {
          name: "invoke_subagent",
          args: {
            Role: '"Code Researcher"',
            TypeName: '"research"',
            Model: '"flash"',
          },
        },
        {
          name: "swarm",
          args: {
            action: "add",
            name: "backend",
            model: "gemini-4",
          },
        },
        {
          name: "swarm",
          args: { action: "status" },
        },
        {
          name: "run_workflow",
          args: {
            Description: "Analyze files",
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-25T01:10:15Z",
      model: "claude-3.7-sonnet",
      // Compaction drop: 20000 -> 4000 (-16000 < -max(5000, 5000))
      input_tokens: 1000,
      cache_read_tokens: 3000,
      output_tokens: 100,
      thinking_tokens: 50,
      tool_calls: [],
    }),
    '{"partial_corrupted_line":',
  ].join("\n");

  const res = parseTranscriptMetrics(sample, { contextLimitOverride: 3000 });

  assert.equal(res.model, "claude-3.7-sonnet");
  assert.equal(res.context.currentInputTokens, 1000);
  assert.equal(res.context.currentCacheReadTokens, 3000);
  assert.equal(res.context.currentContextTokens, 4000);
  assert.equal(res.context.currentOutputTokens, 100);
  assert.equal(res.context.currentThinkingTokens, 50);
  assert.equal(res.context.contextLimit, 3000);
  assert.equal(res.context.isOverLimit, true);
  // Not clamped at 100
  assert.equal(res.context.contextUsagePercent, 133.33);

  assert.equal(res.totals.inputTokens, 16000);
  assert.equal(res.totals.cacheReadTokens, 20000);
  assert.equal(res.totals.outputTokens, 1300);
  assert.equal(res.totals.thinkingTokens, 250);
  assert.equal(res.totals.skippedLines, 1);
  assert.equal(res.totals.userTurns, 1);
  assert.equal(res.totals.plannerTurns, 3);
  assert.equal(res.totals.toolCallsCount, 6);
  // Deltas: step 1->2 = +8000, step 2->3 = -16000 => avg = -4000
  assert.equal(res.totals.avgContextDeltaPerStep, -4000);

  // Total duration = 10m 15s = 615_000ms; active = 5_000 + 300_000 + 10_000 = 315_000ms
  assert.equal(res.timing.durationMs, 615_000);
  assert.equal(res.timing.activeDurationMs, 315_000);

  // firstStepInputTokens = 10000 + 2000 = 12000; initialUserTokensEst = ceil("hi".length / 4) = 1
  assert.equal(res.systemPromptEstimate.firstStepInputTokens, 12000);
  assert.equal(res.systemPromptEstimate.initialUserTokensEst, 1);
  assert.equal(res.systemPromptEstimate.baseSystemTokensEst, 11999);

  // PLANNER_RESPONSE system message is excluded
  assert.equal(res.systemInjectionsTotal, 1);
  assert.equal(res.systemInjections.length, 1);
  assert.equal(res.systemInjections[0].tag, "SYSTEM_MESSAGE");

  assert.equal(res.timeline.length, 3);
  assert.equal(res.timeline[0].contextDelta, 0);
  assert.equal(res.timeline[0].isCompaction, false);
  assert.equal(res.timeline[0].isModelSwitch, false);
  assert.deepEqual(res.timeline[0].tools, ["read_file", "read_file"]);

  assert.equal(res.timeline[1].contextDelta, 8000);
  assert.equal(res.timeline[1].isCompaction, false);
  assert.equal(res.timeline[1].isModelSwitch, true);

  assert.equal(res.timeline[2].contextDelta, -16000);
  assert.equal(res.timeline[2].isCompaction, true);
  assert.equal(res.timeline[2].isModelSwitch, false);

  assert.equal(res.invokedSubagents.length, 3);
  assert.deepEqual(res.invokedSubagents[0], {
    stepIndex: 2,
    createdAt: "2026-11-25T01:10:05Z",
    role: "Code Researcher",
    typeName: "research",
    model: "flash",
    sourceTool: "invoke_subagent",
  });
  assert.deepEqual(res.invokedSubagents[1], {
    stepIndex: 2,
    createdAt: "2026-11-25T01:10:05Z",
    role: "backend",
    typeName: "swarm",
    model: "gemini-4",
    sourceTool: "swarm",
  });
  assert.deepEqual(res.invokedSubagents[2], {
    stepIndex: 2,
    createdAt: "2026-11-25T01:10:05Z",
    role: "Analyze files",
    typeName: "workflow",
    model: "inherit",
    sourceTool: "run_workflow",
  });
});

test("parseTranscriptMetrics guards NaN dates and caps systemInjections to last 100", () => {
  const lines = [];
  for (let i = 0; i < 120; i++) {
    lines.push(
      JSON.stringify({
        step_index: i,
        type: "USER_INPUT",
        created_at: "not-a-valid-date",
        content: `<SYSTEM_MESSAGE>msg-${i}</SYSTEM_MESSAGE>`,
      }),
    );
  }
  const res = parseTranscriptMetrics(lines.join("\n"));
  assert.equal(res.timing.durationMs, 0);
  assert.equal(res.timing.activeDurationMs, 0);
  assert.equal(res.systemInjectionsTotal, 120);
  assert.equal(res.systemInjections.length, 100);
  assert.equal(res.systemInjections[0].content, "msg-20");
  assert.equal(res.systemInjections[99].content, "msg-119");
});

test("parseUserQuota extracts plan, credits, and groups model effort variants", () => {
  const res = parseUserQuota({
    userStatus: {
      planStatus: {
        planInfo: {
          planName: "Pro",
          monthlyPromptCredits: 50000,
          monthlyFlowCredits: 150000,
        },
        availablePromptCredits: 500,
        availableFlowCredits: 100,
      },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: "Gemini 4 Neon (High)",
            modelId: "gemini-4-neon-high",
            modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" },
            quotaInfo: {
              remainingFraction: 0.16623266,
              resetTime: "2026-11-25T03:03:52Z",
            },
          },
          {
            label: "Gemini 4 Neon (XHigh)",
            modelId: "gemini-4-neon-xhigh",
            modelOrAlias: { model: "MODEL_PLACEHOLDER_M535" },
            quotaInfo: {
              remainingFraction: 0.16623266,
              resetTime: "2026-11-25T03:03:52Z",
            },
          },
          {
            label: "No Quota Model",
            modelId: "no-quota",
          },
          {
            label: "Clamped Over (Low)",
            modelId: "over-low",
            quotaInfo: { remainingFraction: 1.5 },
          },
        ],
      },
    },
  });

  assert.equal(res.planName, "Pro");
  assert.deepEqual(res.promptCredits, { available: 500, monthly: 50000 });
  assert.deepEqual(res.flowCredits, { available: 100, monthly: 150000 });
  assert.equal(res.models.length, 2);
  assert.equal(res.models[0].label, "Gemini 4 Neon");
  assert.deepEqual(res.models[0].modelIds, [
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
  ]);
  assert.deepEqual(res.models[0].modelAliases, [
    "MODEL_PLACEHOLDER_M532",
    "MODEL_PLACEHOLDER_M535",
  ]);
  assert.equal(res.models[0].remainingPercent, 16.6);
  assert.equal(res.models[0].resetTime, "2026-11-25T03:03:52Z");
  assert.equal(res.models[1].label, "Clamped Over");
  assert.equal(res.models[1].remainingFraction, 1);
  assert.equal(res.models[1].remainingPercent, 100);
});

test("resolveWorkspacePath extracts file:// URI, path-like projectId, or returns null", () => {
  assert.equal(
    resolveWorkspacePath({
      conversation: {
        metadata: { workspaceUris: ["file:///tmp/my-project"] },
      },
    }),
    "/tmp/my-project",
  );
  assert.equal(
    resolveWorkspacePath({
      metadata: { projectId: "/Users/dev/repo" },
    }),
    "/Users/dev/repo",
  );
  assert.equal(
    resolveWorkspacePath({
      metadata: { projectId: "non-path-project-id" },
    }),
    null,
  );
  assert.equal(resolveWorkspacePath(null), null);
});

test("collectContextSources scans .agent/, .agents/, appData mcp_config.json, records malformed JSON warnings, and caches with 30s TTL", () => {
  resetCachesForTest();
  const root = mkdtempSync(join(tmpdir(), "gp-ctx-"));
  try {
    const appData = join(root, "appdata");
    const ws = join(root, "workspace");
    mkdirSync(join(appData, "builtin", "skills", "built-skill"), {
      recursive: true,
    });
    mkdirSync(join(ws, ".agent", "rules"), { recursive: true });
    mkdirSync(join(ws, ".agents", "skills", "ws-skill"), { recursive: true });

    writeFileSync(join(ws, "AGENTS.md"), "# Workspace Agents", "utf-8");
    writeFileSync(
      join(ws, ".agent", "rules", "style.md"),
      "# Style rule",
      "utf-8",
    );
    writeFileSync(
      join(ws, ".agents", "skills", "ws-skill", "SKILL.md"),
      "---\nname: ws-skill\ndescription: WS\n---\n",
      "utf-8",
    );
    writeFileSync(
      join(appData, "builtin", "skills", "built-skill", "SKILL.md"),
      "---\nname: built-skill\ndescription: Builtin\n---\n",
      "utf-8",
    );
    writeFileSync(
      join(appData, "mcp_config.json"),
      JSON.stringify({
        mcpServers: { localMcp: { command: "node", disabled: false } },
      }),
      "utf-8",
    );
    writeFileSync(
      join(ws, ".agent", "mcp_config.json"),
      "{ malformed json",
      "utf-8",
    );

    const first = collectContextSources(appData, ws);
    assert.equal(first.workspacePath, ws);
    assert.ok(first.rules.some((r) => r.path === "./AGENTS.md"));
    assert.ok(first.rules.some((r) => r.path === "./.agent/rules/style.md"));
    assert.ok(
      first.skills.some(
        (s) => s.name === "ws-skill" && s.scope === "workspace",
      ),
    );
    assert.ok(
      first.skills.some(
        (s) => s.name === "built-skill" && s.scope === "builtin",
      ),
    );
    assert.ok(first.mcpServers.some((m) => m.name === "localMcp"));
    assert.ok(
      first.warnings.some((w) => w.includes("Malformed JSON")),
      "Expected malformed JSON warning",
    );

    // Mutate file and verify TTL cache returns stale result until forceRefresh
    writeFileSync(
      join(ws, ".agent", "mcp_config.json"),
      JSON.stringify({ mcpServers: { recoveredMcp: { url: "http://x" } } }),
      "utf-8",
    );
    const cached = collectContextSources(appData, ws);
    assert.equal(cached, first);

    const refreshed = collectContextSources(appData, ws, {
      forceRefresh: true,
    });
    assert.ok(refreshed.mcpServers.some((m) => m.name === "recoveredMcp"));
  } finally {
    resetCachesForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test("listBrainConversations deduplicates ids across appDataDirs keeping latest mtime", () => {
  const root = mkdtempSync(join(tmpdir(), "gp-brain-"));
  try {
    const dirA = join(root, "a");
    const dirB = join(root, "b");
    const convId = "12345678-1234-1234-1234-1234567890ab";
    const tA = join(dirA, "brain", convId, ".system_generated", "logs");
    const tB = join(dirB, "brain", convId, ".system_generated", "logs");
    mkdirSync(tA, { recursive: true });
    mkdirSync(tB, { recursive: true });
    const fileA = join(tA, "transcript.jsonl");
    const fileB = join(tB, "transcript.jsonl");
    writeFileSync(fileA, "{}\n", "utf-8");
    writeFileSync(fileB, "{}\n{}\n", "utf-8");
    utimesSync(fileA, new Date(1000), new Date(1000));
    utimesSync(fileB, new Date(5000), new Date(5000));

    const items = listBrainConversations([dirA, dirB]);
    assert.equal(items.length, 1);
    assert.equal(items[0].id, convId);
    assert.equal(items[0].sizeBytes, Buffer.byteLength("{}\n{}\n", "utf-8"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collectChildSummary scans child transcript and caches by mtimeMs/size", () => {
  resetCachesForTest();
  const root = mkdtempSync(join(tmpdir(), "gp-child-"));
  const prevEnv = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    const appData = join(root, "app");
    const sidecarData = join(appData, "sidecar_data", "metrics");
    const convId = "abcdef12-3456-7890-abcd-ef1234567890";
    const logsDir = join(appData, "brain", convId, ".system_generated", "logs");
    mkdirSync(sidecarData, { recursive: true });
    mkdirSync(logsDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = sidecarData;

    const transcriptPath = join(logsDir, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4",
          input_tokens: 100,
          cache_read_tokens: 200,
          output_tokens: 50,
          tool_calls: [{ name: "a" }, { name: "b" }],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4",
          input_tokens: 50,
          cache_read_tokens: 300,
          output_tokens: 25,
          tool_calls: [{ name: "c" }],
        }),
      ].join("\n"),
      "utf-8",
    );

    assert.deepEqual(findAppDataDirs(), [appData]);
    const summary1 = collectChildSummary(convId);
    assert.deepEqual(summary1, {
      model: "gemini-4",
      currentContextTokens: 350,
      totalTokens: 725,
      toolCallsCount: 3,
    });
    const summary2 = collectChildSummary(convId);
    assert.equal(summary2, summary1);
  } finally {
    if (prevEnv === undefined)
      delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevEnv;
    resetCachesForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test("collectConversationMetrics validates ID before RPCs, handles http:// LS address, and caches userQuota", async () => {
  resetCachesForTest();
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const origFetch = globalThis.fetch;

  const fetchUrls = [];
  globalThis.fetch = async (url) => {
    fetchUrls.push(String(url));
    return new Response(
      JSON.stringify({
        userStatus: { planStatus: {}, cascadeModelConfigData: {} },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  try {
    process.env.ANTIGRAVITY_LS_ADDRESS = "http://127.0.0.1:9999/";
    process.env.ANTIGRAVITY_CSRF_TOKEN = "test-token";

    const res = await collectConversationMetrics("invalid!id");
    assert.equal(res.transcriptAvailable, false);
    assert.equal(res.conversationService.available, false);
    assert.equal(res.conversationService.error, "Invalid conversationId");
    // Only GetUserStatus should be called; GetConversation and ListConversations must NOT be called
    assert.deepEqual(fetchUrls, [
      "http://127.0.0.1:9999/exa.language_server_pb.LanguageServerService/GetUserStatus",
    ]);

    // Second call uses 30s TTL cache for userQuota
    await collectUserQuota();
    assert.equal(fetchUrls.length, 1);

    // forceRefresh bypasses cache
    await collectUserQuota({ forceRefresh: true });
    assert.equal(fetchUrls.length, 2);
  } finally {
    globalThis.fetch = origFetch;
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevToken;
    resetCachesForTest();
  }
});

test("collectContextSources ignores .DS_Store and regular files in skill directories without ENOTDIR warnings", () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-dsstore-"));
  try {
    const skillsDir = join(dir, ".agents", "skills");
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(join(skillsDir, ".DS_Store"), "binary-junk", "utf-8");
    writeFileSync(join(skillsDir, "README.txt"), "not a skill dir", "utf-8");

    resetCachesForTest();
    const sources = collectContextSources(null, dir, { forceRefresh: true });
    assert.equal(
      sources.warnings.some(
        (w) => w.includes("ENOTDIR") || w.includes(".DS_Store"),
      ),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseTranscriptMetrics builds growthAnalysis drivers, levers, and per-step tool attribution", () => {
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      content: "Analyze this project",
      created_at: "2026-12-06T10:00:00Z",
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      input_tokens: 21000,
      cache_read_tokens: 0,
      output_tokens: 200,
      tool_calls: [
        {
          name: "read_file",
          args: { Path: '"/Users/dev/.gemini/skills/chronicle/SKILL.md"' },
        },
        {
          name: "read_file",
          args: { Path: '"/src/bigFile.ts"' },
        },
      ],
      created_at: "2026-12-06T10:00:05Z",
    }),
    JSON.stringify({
      step_index: 2,
      type: "GENERIC",
      content: "x".repeat(24000),
      created_at: "2026-12-06T10:00:06Z",
    }),
    JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      input_tokens: 8000,
      cache_read_tokens: 21000,
      output_tokens: 150,
      tool_calls: [
        {
          name: "read_file",
          args: {
            Path: '"/src/targeted.ts"',
            StartLine: 10,
            EndLine: 80,
          },
        },
      ],
      created_at: "2026-12-06T10:00:10Z",
    }),
    JSON.stringify({
      step_index: 4,
      type: "GENERIC",
      content: "y".repeat(800),
      created_at: "2026-12-06T10:00:11Z",
    }),
    JSON.stringify({
      step_index: 5,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-hydrogen-medium",
      input_tokens: 30000,
      cache_read_tokens: 0,
      output_tokens: 100,
      tool_calls: [],
      created_at: "2026-12-06T10:00:15Z",
    }),
  ].join("\n");

  const m = parseTranscriptMetrics(lines);
  assert.equal(m.timeline.length, 3);

  // Step 3 was caused by Step 1's unbounded reads (chronicle/SKILL.md + bigFile.ts)
  const step3 = m.timeline[1];
  assert.equal(step3.contextDelta, 8000);
  assert.equal(step3.hasUnboundedRead, true);
  assert.equal(step3.hasSkillRead, true);
  assert.equal(step3.toolOutputTokens, 6000);
  assert.equal(step3.causedByTools.length, 2);
  assert.equal(step3.causedByTools[0].bounded, false);

  // Step 5 had bounded read from Step 3, plus model switch (not counted as cache miss)
  const step5 = m.timeline[2];
  assert.equal(step5.hasUnboundedRead, false);
  assert.equal(step5.isModelSwitch, true);
  assert.equal(step5.isCacheMiss, false);

  const driverIds = m.growthAnalysis.drivers.map((d) => d.id);
  assert.ok(driverIds.includes("initial-floor"));
  assert.ok(driverIds.includes("skill-reads"));
  assert.ok(driverIds.includes("unbounded-reads"));
  assert.ok(driverIds.includes("model-switches"));
  assert.equal(driverIds.includes("cache-drops"), false);
  assert.ok(m.growthAnalysis.levers.length >= 3);
  assert.equal(m.growthAnalysis.topSpikes[0].snowballTokens, 8000);
});

test("isKnownContextLimit and contextLimitKnown flag unknown models without silent 1M certainty", () => {
  assert.equal(isKnownContextLimit("gemini-4-hydrogen-medium"), true);
  assert.equal(isKnownContextLimit("claude-3.7-sonnet"), true);
  assert.equal(isKnownContextLimit("custom-unknown-model"), false);
  assert.equal(isKnownContextLimit(null), false);

  const makeLog = (model) =>
    JSON.stringify({
      step_index: 0,
      type: "PLANNER_RESPONSE",
      model,
      input_tokens: 5000,
      cache_read_tokens: 0,
      output_tokens: 100,
    });

  const unknownRes = parseTranscriptMetrics(makeLog("custom-unknown-model"));
  assert.equal(unknownRes.context.contextLimit, 1_000_000);
  assert.equal(unknownRes.context.contextLimitKnown, false);

  const overrideRes = parseTranscriptMetrics(makeLog("custom-unknown-model"), {
    contextLimitOverride: 128_000,
  });
  assert.equal(overrideRes.context.contextLimit, 128_000);
  assert.equal(overrideRes.context.contextLimitKnown, true);
});

test("parseTranscriptMetrics triggers isCacheMiss only on same-model non-compaction cache drops", () => {
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      input_tokens: 12000,
      cache_read_tokens: 0,
      output_tokens: 100,
    }),
    // Compaction drop (>25% and >5000): should NOT be flagged as isCacheMiss
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      input_tokens: 5000,
      cache_read_tokens: 0,
      output_tokens: 100,
    }),
    // Grow back >= 10000 with cache
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      input_tokens: 2000,
      cache_read_tokens: 12000,
      output_tokens: 100,
    }),
    // Genuine cache miss on same model without compaction
    JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      input_tokens: 15000,
      cache_read_tokens: 0,
      output_tokens: 100,
    }),
  ].join("\n");

  const m = parseTranscriptMetrics(lines);
  assert.equal(m.timeline[1].isCompaction, true);
  assert.equal(m.timeline[1].isCacheMiss, false);
  assert.equal(m.timeline[3].isCompaction, false);
  assert.equal(m.timeline[3].isModelSwitch, false);
  assert.equal(m.timeline[3].isCacheMiss, true);
  assert.ok(m.growthAnalysis.drivers.some((d) => d.id === "cache-drops"));
});

test("collectConversationMetrics deduplicates concurrent in-flight calls unless forceRefresh is true", async () => {
  const origFetch = globalThis.fetch;
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  let userStatusCalls = 0;

  globalThis.fetch = async (url) => {
    if (String(url).includes("GetUserStatus")) {
      userStatusCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
    }
    return new Response(JSON.stringify({ userStatus: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  process.env.ANTIGRAVITY_LS_ADDRESS = "http://127.0.0.1:9999";
  process.env.ANTIGRAVITY_CSRF_TOKEN = "tok";
  resetCachesForTest();

  try {
    const [a, b] = await Promise.all([
      collectConversationMetrics("", {}),
      collectConversationMetrics("", {}),
    ]);
    assert.strictEqual(a, b);
    assert.equal(userStatusCalls, 1);

    // forceRefresh bypasses both userQuotaCache and in-flight sharing
    await collectConversationMetrics("", { forceRefresh: true });
    assert.equal(userStatusCalls, 2);
  } finally {
    globalThis.fetch = origFetch;
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevToken;
    resetCachesForTest();
  }
});

test("parseTranscriptMetrics separates measured delta, estimated tool/injection tokens, and unattributedTokens", () => {
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      input_tokens: 10000,
      cache_read_tokens: 0,
      output_tokens: 100,
      tool_calls: [
        {
          name: "read_file",
          args: { Path: '"/src/app.ts"' },
        },
      ],
    }),
    // 8000 chars = 2000 estimated tool output tokens
    JSON.stringify({
      step_index: 1,
      type: "GENERIC",
      content: "a".repeat(8000),
    }),
    // 6000 chars = 1500 estimated injection tokens
    JSON.stringify({
      step_index: 2,
      type: "SYSTEM_MESSAGE",
      content: "b".repeat(6000),
    }),
    // Total delta = +7000 (2000 tool + 1500 injection + 3500 unattributed)
    JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      input_tokens: 17000,
      cache_read_tokens: 0,
      output_tokens: 100,
      tool_calls: [],
    }),
  ].join("\n");

  const m = parseTranscriptMetrics(lines);
  const step3 = m.timeline[1];
  assert.equal(step3.contextDelta, 7000);
  assert.equal(step3.unattributedTokens, 3500);
  assert.deepEqual(step3.attribution, {
    measuredDelta: 7000,
    estimatedToolOutputTokens: 2000,
    estimatedInjectionTokens: 1500,
    estimatedUserTokens: 0,
    unattributedTokens: 3500,
    confidence: "medium",
  });

  const unboundedDriver = m.growthAnalysis.drivers.find(
    (d) => d.id === "unbounded-reads",
  );
  assert.ok(unboundedDriver);
  assert.equal(unboundedDriver.tokensImpact, 2000);
});
