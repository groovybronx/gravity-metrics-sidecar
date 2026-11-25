import assert from "node:assert/strict";
import test from "node:test";
import {
  extractTaggedInjections,
  inferContextLimit,
  parseSkillFrontmatter,
  parseTranscriptMetrics,
  parseUserQuota,
} from "../metrics_collector.mjs";

test("inferContextLimit detects known model families", () => {
  assert.equal(inferContextLimit("gemini-4-hydrogen-medium"), 1_000_000);
  assert.equal(inferContextLimit("claude-3.7-sonnet"), 200_000);
  assert.equal(inferContextLimit("gpt-4o"), 128_000);
  assert.equal(inferContextLimit(null), 1_000_000);
});

test("extractTaggedInjections isolates system and metadata blocks", () => {
  const text = [
    "<USER_REQUEST>hello</USER_REQUEST>",
    "<ADDITIONAL_METADATA>Time: now</ADDITIONAL_METADATA>",
    "<SYSTEM_MESSAGE>Reminder: verify</SYSTEM_MESSAGE>",
    "<USER_SETTINGS_CHANGE>Model changed</USER_SETTINGS_CHANGE>",
  ].join("\n");

  const items = extractTaggedInjections(text, 0, "2026-11-25T01:00:00Z");
  assert.equal(items.length, 3);
  assert.deepEqual(
    items.map((i) => i.tag),
    ["ADDITIONAL_METADATA", "SYSTEM_MESSAGE", "USER_SETTINGS_CHANGE"],
  );
  assert.equal(items[1].content, "Reminder: verify");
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

test("parseTranscriptMetrics computes context, cache hit rate, tools, and subagents", () => {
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
      cache_read_tokens: 0,
      output_tokens: 500,
      tool_calls: [
        { name: "read_file", args: { Path: '"a.txt"' } },
        { name: "read_file", args: { Path: '"b.txt"' } },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-25T01:00:25Z",
      model: "gemini-4-hydrogen-medium",
      input_tokens: 5000,
      cache_read_tokens: 15000,
      output_tokens: 700,
      tool_calls: [
        {
          name: "invoke_subagent",
          args: {
            Role: '"Code Researcher"',
            TypeName: '"research"',
            Model: '"flash"',
          },
        },
      ],
    }),
    '{"partial_corrupted_line":',
  ].join("\n");

  const res = parseTranscriptMetrics(sample);

  assert.equal(res.model, "gemini-4-hydrogen-medium");
  assert.equal(res.context.currentInputTokens, 5000);
  assert.equal(res.context.currentCacheReadTokens, 15000);
  assert.equal(res.context.currentContextTokens, 20000);
  assert.equal(res.context.currentOutputTokens, 700);
  assert.equal(res.context.contextLimit, 1_000_000);
  assert.equal(res.context.contextUsagePercent, 2);

  assert.equal(res.totals.inputTokens, 15000);
  assert.equal(res.totals.cacheReadTokens, 15000);
  assert.equal(res.totals.outputTokens, 1200);
  assert.equal(res.totals.cacheHitRate, 50);
  assert.equal(res.totals.userTurns, 1);
  assert.equal(res.totals.plannerTurns, 2);
  assert.equal(res.totals.toolCallsCount, 3);
  assert.equal(res.timing.durationMs, 25000);

  assert.equal(res.systemPromptEstimate.firstStepInputTokens, 10000);
  assert.equal(res.systemInjections.length, 1);
  assert.equal(res.systemInjections[0].tag, "SYSTEM_MESSAGE");

  assert.deepEqual(res.tools, [
    { name: "read_file", count: 2 },
    { name: "invoke_subagent", count: 1 },
  ]);
  assert.equal(res.invokedSubagents.length, 1);
  assert.equal(res.invokedSubagents[0].role, "Code Researcher");
  assert.equal(res.invokedSubagents[0].typeName, "research");
  assert.equal(res.invokedSubagents[0].model, "flash");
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
