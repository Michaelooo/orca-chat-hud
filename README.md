# Chat HUD — Status-Bar HUD for [Orca](https://github.com/stablyai/orca) Chats

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Orca](https://img.shields.io/badge/Orca-%E2%89%A51.4.300-blue)](https://github.com/stablyai/orca)
[![Zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](./package.json)

[简体中文](./README.zh-CN.md)

Orca chat mode has a great context ring in the composer, but it does not show **time to first token (TTFT)**, **output tokens per second (TPS)**, or **prompt cache hit rate**.

**Chat HUD** puts those exact metrics right on Orca's bottom status bar — just 2–3 small pills that follow whichever chat tab you are currently looking at.

- **Zero hooks** (no Orca plugin `hooks`, no Claude Code hooks, no `settings.json` changes)
- **Zero event subscriptions** (pure lightweight timer polling)
- **Zero extra permissions requested** (`capabilities: []`)
- **Zero sidebars, popups, or external browser processes**
- **Pure `.mjs`, zero npm dependencies, no build step**

![Three pills overview](./assets/preview.png)

---

## Quick install

Requires **Orca ≥ 1.4.300**. No `npm install` and no build step needed.

### Option A — From a Git URL (recommended)

In Orca: **Settings → Plugins → Add plugin → From a Git URL…**, paste:

```text
https://github.com/Michaelooo/orca-chat-hud
```

Or run via the Orca CLI:

```bash
orca plugin install https://github.com/Michaelooo/orca-chat-hud#v1.1.0
```

After the initial approval prompt, the three pills appear on the bottom-left of Orca's status bar whenever you are in a supported chat tab. Updates arrive through **Settings → Plugins** or `orca plugin update`.

### Option B — From a local folder

Download or clone this repo to any local directory (for example `~/orca-chat-hud`), then either:

- Click **Settings → Plugins → Add plugin** → choose local folder, or
- Run:

```bash
# macOS / Linux (note: on macOS the bundled CLI lives at /Applications/Orca.app/Contents/Resources/bin/orca if orca is not on PATH)
orca plugin install /path/to/orca-chat-hud
```

### Option C — Developer mode (hot reload while editing)

```bash
orca plugin dev load /path/to/orca-chat-hud
```

Development folders override an installed plugin with the same key; unload afterwards with `orca plugin dev unload /path/to/orca-chat-hud`.

### Uninstall / disable

- Local folder install: `orca plugin uninstall local.chat-hud`
- Or disable/remove directly under **Settings → Plugins** — the status-bar pills disappear immediately.

---

## What the pills show

All pills sit on the status bar's **left** side by default (set `"alignment": "right"` in `orca-plugin.json` to move them).

| Pill | Default display | Color coding | Click action |
|---|---|---|---|
| **TTFT** | Last model request's time to first token. While waiting for the first token, shows a **live running wait timer** (e.g. `TTFT 7.3s…`). | `<2.5s` green, `2.5–6s` neutral, `6–12s` yellow, `>12s` red | Cycles layout (standard / detailed / minimal digits-only) |
| **tok/s** | While streaming text: `≈xxx tok/s` (live per-second estimate). Once a model response finishes: exact measured speed without `≈`. | Highlighted accent color while generating | Cycles idle speed metric (last exact response / multi-step average) |
| **cache** | Last model call's prompt cache hit rate. | `≥85%` green, `50–84%` yellow, `<50%` red | Cycles **Hit rate → TTL countdown → Cache R/W** |

### Hover tooltip

Hovering over any pill shows a single-line summary with everything: agent type & session title, model & effort, exact TTFT in ms, live vs exact speed, current/turn/recent-5 cache hit rates, `output / cache-read / cache-write` tokens, remaining cache TTL, and last update time.

### Two extra cache views (click the `cache` pill)

- **`TTL 4m12s` — Prompt cache TTL countdown**: time remaining inside a default 5-minute cache freshness window measured from the last model API call (green >2m, yellow 30s–2m, red <30s, `TTL expired` after). Useful to anticipate expensive cache writes. (Treat as a reference estimate if a provider is configured with a custom TTL such as 1 hour.)
- **`R221k W768` — Cache read/write tokens**: if cache hit rate still looks okay but `W` (cache write) suddenly spikes, your prompt prefix likely changed and invalidated the cache.

### Extra commands (Command Palette → search `Chat HUD`)

- **`Cycle target session`** (`cycle-target`): manually lock onto a specific session and cycle through open chat sessions (last step returns to strict auto-follow). **Tip**: bind a keybinding to this in Orca's Settings → Keybindings if you like watching a background session while working in another tab.
- **`Refresh now`** (`refresh`): force recompute and return the exact text currently shown on the three pills.

---

## Support scope (please read)

**Only the 9 tool families (12 Orca agent keys) in the precise-adapter table below are under committed support.** For any other Orca chat tab, Chat HUD provides a best-effort generic estimate (live character-rate speed and Orca turn TTFT, hiding the cache pill) as a convenience — this generic fallback is not a maintenance guarantee for every agent. Issues requesting new precise adapters are welcome, but are evaluated on maintainer bandwidth.

## Supported agents (two-layer architecture)

**Strictly follows the focused chat tab** (active Orca window → active workspace → snapshot `activeTabId`). Switch tabs and it updates within ~1s. When you switch to a non-chat tab (terminal, file, browser, etc.), the pills **hide automatically** rather than showing numbers from some other session in the same workspace (unless you explicitly locked a target session).

### Layer 1 — Generic fallback (every Orca chat tab)

Works for **any** chat tab (`type === 'agent-session'`): shows `TTFT` and live streaming `≈tok/s`. When there is no precise local token log for that agent, the **`cache` pill hides itself automatically** instead of fabricating numbers.

### Layer 2 — Precise local-log adapters (9 tool families / 12 Orca keys)

| Agent (`agent` key) | Local source read | TPS measurement | Cache hit-rate formula |
|---|---|---|---|
| Claude Code (`claude`) | `~/.claude/projects/**/<id>.jsonl` (honors `CLAUDE_CONFIG_DIR`) | `requestRef` paired with `api-request` timing (excludes tool runs) | `cache_read/(input+cache_read+cache_write)` |
| Codex (`codex`) | `~/.codex/sessions/**/rollout-*<id>.jsonl` (plus Orca `codex-runtime-home`) | `token_usage_record` + `item_completed` ms timing (excludes command exec) | `cached_input_tokens / input_tokens` |
| Antigravity (`antigravity`) | Orca `agy-sessions` or `~/.gemini` `brain/<id>/.../transcript.jsonl` | `PLANNER_RESPONSE` step duration (1s resolution) | `cache_read/(input+cache_read)` |
| Kimi Code (`kimi`) | `~/.kimi-code/sessions/*/<session_*>/agents/main/wire.jsonl` | Official `llmStreamDurationMs` and `output` | `inputCacheRead / (inputOther+Read+Creation)` |
| Grok Build (`grok`) | `~/.grok/sessions/*/<id>/updates.jsonl` | `turn_completed` pure `apiDurationMs` (excludes tools) | `cachedReadTokens / inputTokens` |
| DSH / DeepSeek Harness (`dsh`) | `~/.dsh/sessions/**/session.v*.jsonl[.zstd]` (honors `DSH_HOME`, `DSH_SESSIONS_DIR`) | `step/start` to `assistant/message` (excludes inter-step tool runs) | `cacheRead / (inputTokens+cacheRead+cacheWrite)` |
| Gemini CLI (`gemini`) | `~/.gemini/tmp/*/chats/session-*.{json,jsonl}` (indexed by internal `sessionId`) | Adjacent message timestamps (filters >3 min gaps) | `cached / input` (`output` includes `thoughts`) |
| OpenCode (`opencode`, `opencode2`, `opencode-go`) | OpenCode SQLite DB (`~/.local/share/opencode/opencode*.db` or `$XDG_DATA_HOME/opencode`), read-only via built-in `node:sqlite` scoped by `session_id` | `time.created` to `time.completed` per assistant message | `cache.read / (input+cache.read+cache.write)` (`output` includes `reasoning`) |
| pi / OMP (`omp`, `pi`) | `~/.omp/agent/sessions/**/*.jsonl` and `~/.pi/agent/sessions/**/*.jsonl` | `message.timestamp` (call start) to entry flush timestamp | `cacheRead / (input+cacheRead+cacheWrite)` |

Notes on specific sources:
- **DSH multi-frame zstd**: decompressed using Node's built-in `zlib` per frame (splitting on the zstd frame magic bytes). Only re-read when mtime/size changes (throttled to ≥1.2s). Idempotent per `(turn, step)` map.
- **Gemini internal ID index**: filenames contain a short slug rather than the full session UUID, so a lightweight header-only index maps internal `sessionId` to the exact file.
- **Size guard**: individual log files larger than 16 MB are skipped to protect memory (shown as `no log`).

---

## How it works, privacy, and resource footprint

### Zero hooks by design

- `contributes` declares only `statusBarItems` and `commands` (`capabilities: []`).
- Per Orca's documented host behavior, a `trusted-worker` plugin with `main` and `statusBarItems` keeps its worker alive; we use a lightweight timer + `statusBar.update` without registering a single event or hook.
- Never writes to `~/.claude/settings.json`, Codex config, or any session transcript. Never intercepts network traffic.

### Read-only data channels

1. **Local agent log files** (JSONL / JSON / multi-frame zstd, read-only `fs`).
2. **Orca local runtime socket — read-only RPC queries** over the Unix domain socket (same newline-delimited JSON protocol as the `orca` CLI): `window.list`, `session.tabs.list`, and `agentSession.history`. Credentials are read from Orca's own `orca-runtime.json` in its user-data directory.

> **Compatibility note**: those three local socket methods are Orca *internal* read-only RPCs rather than stable plugin `HostApi` contracts. All socket calls have strict timeouts and response ID matching. If a future Orca release renames them, strict focus fails safe (hides the pills rather than showing another session); adapting only requires touching `src/locator.mjs` and `src/runtime-rpc.mjs`.

### Measured footprint (macOS, 24 GB RAM laptop)

- **CPU**: `top` interval sampling ~**0.1%–0.2%** steady-state.
- **Memory**: `top` MEM steady at ~**37 MB**.
- **Processes & I/O**: one worker process, **zero subprocesses, zero outbound network requests, zero file writes**. Only one timer; idle sessions throttle history reads to once every 4s; metadata every 20s; status-bar updates only pushed on text/tone changes.

---

## Development and tests

Pure `.mjs`, ESM native, zero dependencies. Tests are environment-aware (real-log smoke cases for agents not installed on the machine are automatically skipped, so they run cleanly on any laptop or CI runner):

```bash
node --test tests/*.test.mjs   # or: npm test

# With the Orca CLI installed:
orca plugin validate .
orca plugin test .
```

### Code layout

- `src/worker.mjs` — `activate`/`deactivate` lifecycle, adaptive polling, command registration, diff-based `statusBar.update`.
- `src/engine.mjs` — per-target metric engine bridging generic fallback and precise adapters.
- `src/locator.mjs` — strict window → workspace → `activeTabId` targeting.
- `src/runtime-rpc.mjs` — read-only Unix socket JSON-lines RPC client with timeouts.
- `src/jsonl.mjs` — incremental byte-offset JSONL tail reader.
- `src/metrics.mjs` — Claude tracker and pill formatting/color rules.
- `src/agent-trackers.mjs` — Codex, Antigravity, Kimi, Grok trackers and live stream rate sampler.
- `src/extra-trackers.mjs` — DSH (multi-frame zstd), Gemini CLI trackers, and generic summary builder.
- `src/more-trackers.mjs` — OpenCode (built-in `node:sqlite` read-only) and pi/OMP JSONL trackers.

## License

[MIT](./LICENSE)
