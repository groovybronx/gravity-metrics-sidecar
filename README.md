# Context & Metrics Sidecar for Antigravity

An Antigravity `AUX_PANE` sidecar (`has_web_ui: true`) that collects and displays real-time conversation metrics:

- **Context Window & Tokens**: Current context size (`input_tokens + cache_read_tokens`), context usage percentage, cache hit rate, color-coded KPI metric cards, and per-step context growth chart with color legend (`Cache read` / `Uncached input`) and interactive hover tooltips.
- **Usage Quota Gauges**: Live `LanguageServerService` (`GetUserStatus`) semi-circular gauges showing remaining model quotas (grouped by model family without effort-level duplication, highlighting the active model) along with Prompt & Flow credits and reset countdowns.
- **Conversation Metadata**: Live `ConversationService` (`GetConversation`, `ListConversations`) status, title, `runState`, and quick conversation switching.
- **Tool Activity**: Breakdown of tool calls across the session.
- **Subagents**: Child conversations and `invoke_subagent` invocations with drill-down inspection.
- **System & Metadata Sources**: Initial context footprint estimate, active rules, skills, MCP servers, and color-coded collapsible system/metadata injections (`SYSTEM_MESSAGE`, `ADDITIONAL_METADATA`, `USER_SETTINGS_CHANGE`) with persistent expand/collapse state across polling refreshes.

## Files

- `./sidecar.json` — Antigravity sidecar manifest (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`).
- `./main.mjs` — `SidecarApp` (`sidecar_sdk`) backend with standalone HTTP fallback (`--standalone`).
- `./metrics_collector.mjs` — Transcript parser, `brain/` scanner, `ConversationService` client, and `LanguageServerService` (`GetUserStatus`) quota collector.
- `./test/metrics_collector.test.mjs`, `./test/main.test.mjs` — Unit and standalone HTTP integration tests.
- `./index.html`, `./styles.css`, `./app.js` — Theme-aware web UI for the Antigravity side pane.

## Installation as an Antigravity Sidecar

1. Symlink this directory into `~/.gemini/config/sidecars/context_metrics`:

   ```bash
   mkdir -p ~/.gemini/config/sidecars
   ln -sfn "$(pwd)" ~/.gemini/config/sidecars/context_metrics
   ```

2. Enable the sidecar in `~/.gemini/config/config.json`:

   ```json
   {
     "sidecars": {
       "context_metrics": {
         "enabled": true
       }
     }
   }
   ```

## Local Testing

Run unit tests:

```bash
npm test
```

Run standalone HTTP server for local preview:

```bash
node main.mjs --standalone
```
