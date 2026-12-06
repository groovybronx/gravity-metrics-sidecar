<div align="center">

<img src="assets/icon.png" alt="Context & Metrics Icon" width="128" height="128" />

# Context & Metrics

**See every token, catch every context spike, and stay ahead of your quotas — live inside Antigravity.**

[![License](https://img.shields.io/badge/license-MIT-blue.svg?style=for-the-badge)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-ESM-339933.svg?style=for-the-badge&logo=nodedotjs&logoColor=white)](package.json)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Plugin%20%2B%20AUX__PANE-6366f1.svg?style=for-the-badge)](plugin.json)

</div>

## Why Context & Metrics?

Long AI coding sessions fail silently when the context window bloats, prompt caching breaks, or model quotas run dry mid-task. Without live visibility, you are flying blind—unable to tell which `read_file` call triggered a token snowball, why cache hit rates dropped, or how much runway remains.

**Context & Metrics** brings real-time observability directly into Antigravity's `AUX_PANE` (`has_web_ui: true`)—or any browser via `--standalone`—turning raw transcripts, `LanguageServerService` quotas, and `ConversationService` state into an actionable, four-tab telemetry console.

### Contents

- [Four Focused Views](#four-focused-views)
- [Designed Differently](#designed-differently)
- [Telemetry Workflow](#telemetry-workflow)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Usage](#usage)
- [Configuration](#configuration)
- [Testing](#testing)
- [Project Structure](#project-structure)
- [Contributing](#contributing)
- [License](#license)

## Four Focused Views

### 1. Overview — Session Health at a Glance

- **Live Context Window Gauge**: Track current context size (`input_tokens + cache_read_tokens`), saturation alerts, cache hit rate, and a segmented bar breaking down `Cache read`, `Uncached input`, `Last output`, and `Thinking` tokens.
- **Session KPIs**: Monitor total tokens (in/out), cumulative cache reads, user/model turns, planner steps, tool calls, and elapsed time.
- **Usage Quota Gauges**: View live `LanguageServerService` (`GetUserStatus`) semi-circular gauges grouped cleanly by model family (no effort-level clutter, with your active model highlighted), alongside Prompt & Flow credits and reset countdowns.
- **Conversation Switching & Overrides**: Switch between discovered conversations, inspect `ConversationService` metadata (`GetConversation`, `ListConversations`), copy raw metrics JSON, or override the context limit (`Auto`, `128k`, `200k`, `1M`, `2M`).

<p align="center">
  <img src="assets/tab-overview.png" alt="Overview tab showing context window gauge, session KPIs, usage quota gauges, and session metadata" width="440" />
</p>

### 2. Steps — Pinpoint Context Growth & Optimize

- **Per-Step Context Growth Chart**: Interactive SVG stacked bar chart (`Cache read` vs `Uncached input`) with `Compaction` and `Model switch` markers and hover tooltips.
- **Growth Drivers & Recommendations**: Automatic root-cause analysis detects high initial context floors, full `SKILL.md` reads, unbounded `read_file` calls, large step spikes (with snowball token estimates), and prompt cache invalidations—paired with concrete optimization levers.
- **Filterable Step Breakdown**: Filter steps by `All`, `Spikes`, `Cache drops`, or `Unbounded reads`, expand steps to inspect token deltas, and trace the exact incoming tool results (`read_file` line ranges vs full-file reads) that caused each jump.

<p align="center">
  <img src="assets/tab-steps.png" alt="Steps tab showing context growth chart, growth drivers, and optimization recommendations" width="440" />
</p>

<details>
<summary><strong>See how Steps isolates spikes, cache drops, and tool attribution</strong></summary>

<p align="center">
  <img src="assets/steps-spikes.png" alt="Steps filtered by Spikes highlighting CACHE MISS and model SWITCH badges" width="620" />
  <br />
  <em>Filter by <strong>Spikes</strong> or <strong>Cache drops</strong> to spot exact steps where prompt caching broke (<code>CACHE MISS</code>) or a model <code>SWITCH</code> occurred.</em>
</p>

<p align="center">
  <img src="assets/steps-tool-attribution.png" alt="Expanded step breakdown showing per-step token deltas and incoming tool results" width="620" />
  <br />
  <em>Expand any step to inspect <code>Cache</code>, <code>Uncached</code>, <code>Out</code>, and <code>Tool out</code> tokens alongside the exact <code>read_file</code> ranges or commands that triggered the growth.</em>
</p>

</details>

### 3. Subagents — Trace Delegated Work

- **Child Conversations & `invoke_subagent` Calls**: View live child conversations (`Running` / `Idle`, model, context size, tool count) alongside transcript-level `invoke_subagent` invocations.
- **One-Click Drill-Down**: Click any child conversation to inspect its own metrics, then jump right back with `← Back to parent`.

### 4. System — Audit Initial Footprint & Injections

- **Initial Context Footprint**: Estimate your Step 1 baseline across base system & tool schemas, initial user prompt, and Step 1 input tokens.
- **System & Metadata Injections**: Filter and inspect collapsible injections (`SYSTEM_MESSAGE`, `ADDITIONAL_METADATA`, `USER_SETTINGS_CHANGE`, and more) with token estimates, persistent expand/collapse state across refreshes, and configuration/JSON warning banners.

<p align="center">
  <img src="assets/tab-system.png" alt="System tab showing initial context footprint and color-coded metadata injections" width="440" />
</p>

## Designed Differently

- **Zero External Runtime Dependencies**: Built purely on Node.js built-in modules (`node:fs`, `node:http`, `node:path`, `node:url`) in standalone mode and `sidecar_sdk` inside Antigravity, with automatic fallback to the standalone HTTP server when `sidecar_sdk` is absent.
- **Read-Only & Local-First**: Reads local transcripts, `brain/` directories, and local Antigravity services without mutating conversation state.
- **Fast, Adaptive & Hardened**: Features adaptive polling, in-place DOM updates, theme-aware styling, static asset caching (`mtimeMs` + size), `conversationId` validation, and strict `/api/*` headers (`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`).

## Telemetry Workflow

Telemetry flows strictly locally from your workspace and Antigravity runtime to the browser UI without mutating conversation state:

1. **Data Sources** — Reads local `brain/` artifacts and session transcripts in read-only mode, while querying `LanguageServerService` (quotas) and `ConversationService` (active conversations and metadata).
2. **Metrics Collector (`metrics_collector.mjs`)** — Aggregates per-step token deltas, prompt cache hit/miss events, context spikes, tool attribution, and child subagent runs with `mtimeMs`/TTL caching.
3. **Local Server (`main.mjs`)** — Exposes `/api/metrics` and `/api/conversations` through Antigravity's `AUX_PANE` sidecar runtime or the standalone HTTP server (`:43210`).
4. **4-Tab Web UI** — Polls the local JSON API adaptively and updates the **Overview**, **Steps**, **Subagents**, and **System** views in place.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/workflow-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/workflow-light.svg" />
    <img alt="Context & Metrics telemetry workflow" src="assets/workflow-dark.svg" />
  </picture>
</p>

## Prerequisites

- **Git** (to clone the repository)
- **Node.js** with native ES modules (`"type": "module"`) and `node:test` runner support (no `npm install` required)
- **Antigravity** (required for `AUX_PANE` sidecar mode; optional for `--standalone` local preview)

## Installation

### 1. Install as an Antigravity Plugin

**Option A — Direct install from GitHub (recommended):**

Clone the repository directly into Antigravity's global plugins directory (`~/.gemini/config/plugins/context-metrics`):

```bash
mkdir -p ~/.gemini/config/plugins
git clone https://github.com/groovybronx/gravity-metrics-sidecar.git ~/.gemini/config/plugins/context-metrics
```

**Option B — Install via Antigravity CLI:**

```bash
agy plugin install https://github.com/groovybronx/gravity-metrics-sidecar
```

**Option C — Local development (clone + symlink):**

If you plan to modify the code or run tests from your own workspace, clone anywhere and symlink into `~/.gemini/config/plugins/context-metrics`:

```bash
git clone https://github.com/groovybronx/gravity-metrics-sidecar.git
cd gravity-metrics-sidecar
mkdir -p ~/.gemini/config/plugins
ln -sfn "$(pwd)" ~/.gemini/config/plugins/context-metrics
```

### 2. Reload Antigravity

Discovered plugins are **enabled by default** (no manual `config.json` edit required). Restart Antigravity—or manage the plugin from the **Customizations** page—to start **Context & Metrics** and open the **Metrics** tab in `AUX_PANE`.

### Updating

Pull the latest changes at any time:

```bash
git -C ~/.gemini/config/plugins/context-metrics pull
```

## Usage

Run the standalone HTTP server for local preview (listens on `http://127.0.0.1:43210` by default):

```bash
npm start
# or: node sidecars/context_metrics/main.mjs --standalone
```

Available HTTP endpoints in standalone and sidecar modes:

- `GET /` (or `/index.html`): Theme-aware web UI for the Antigravity side pane.
- `GET /api/metrics`: Returns collected metrics for the active or requested `conversationId` (supports `contextLimit` override and `refresh=1`).
- `GET /api/conversations`: Lists discovered conversations across `brain/` and `ConversationService`.

## Configuration

| Variable                          | Description                                                       | Default       |
| --------------------------------- | ----------------------------------------------------------------- | ------------- |
| `PORT`                            | HTTP port for `--standalone` mode                                 | `43210`       |
| `ANTIGRAVITY_CONVERSATION_ID`     | Default conversation ID in `--standalone` mode                    | `""`          |
| `ANTIGRAVITY_EXECUTABLE_DATA_DIR` | Sidecar data directory injected by Antigravity to locate `brain/` | Auto-detected |
| `ANTIGRAVITY_LS_ADDRESS`          | Language Server Connect endpoint injected by Antigravity          | —             |
| `ANTIGRAVITY_CSRF_TOKEN`          | Language Server CSRF token injected by Antigravity                | —             |

## Testing

Run the unit and standalone HTTP integration test suite:

```bash
npm test
```

## Project Structure

```text
gravity-metrics-sidecar/
├── assets/
│   ├── icon.png                      # Plugin identification icon
│   ├── workflow-dark.svg            # Archify telemetry workflow (dark)
│   ├── workflow-light.svg           # Archify telemetry workflow (light)
│   ├── tab-overview.png              # Overview tab screenshot
│   ├── tab-steps.png                 # Steps tab screenshot
│   ├── steps-spikes.png              # Spikes & cache miss filter screenshot
│   ├── steps-tool-attribution.png    # Expanded step tool attribution screenshot
│   └── tab-system.png                # System tab screenshot
├── plugin.json               # Antigravity plugin manifest
├── sidecars/
│   └── context_metrics/
│       ├── sidecar.json              # Antigravity sidecar manifest (AUX_PANE)
│       ├── main.mjs                  # SidecarApp backend and standalone HTTP server
│       ├── metrics_collector.mjs     # Transcript parser, brain/ scanner, and service clients
│       ├── index.html                # Sidecar web UI markup
│       ├── styles.css                # Theme-aware sidecar styles
│       └── app.js                    # Client-side dashboard, charts, and polling logic
├── package.json              # ESM manifest and npm scripts
├── LICENSE                   # MIT license
├── README.md                 # Project documentation
└── test/                     # Unit and HTTP integration tests
    ├── main.test.mjs
    └── metrics_collector.test.mjs
```

## Contributing

Contributions are welcome. Open an issue or submit a pull request, and run `npm test` before pushing to verify all unit and HTTP integration tests pass.

## License

Distributed under the MIT license. See [LICENSE](LICENSE) for details.

<div align="center">

**[Get Started](#installation)** · **[Configuration](#configuration)** · **[License](LICENSE)**

</div>
