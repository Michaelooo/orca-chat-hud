# Chat HUD — Orca 聊天轻量状态栏插件

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Orca](https://img.shields.io/badge/Orca-%E2%89%A51.4.300-blue)](https://github.com/stablyai/orca)

[English](./README.md)

给 [Orca](https://github.com/stablyai/orca) 聊天模式补上最实用的实时调试指标：**首字延迟（TTFT）**、**生成速度（tok/s）** 和 **Prompt 缓存命中率**。只在底部状态栏显示 2–3 个小胶囊，严格跟随你当前正在看的聊天标签。

- **零 hooks**（无 Orca 插件 hooks、无 Claude Code hooks、不改 `settings.json`）
- **零事件订阅**（纯定时器轮询更新）
- **零额外权限申请**（`capabilities: []`）
- **不开侧边栏、不开浮窗、不拉外部浏览器进程**
- **纯 `.mjs` 零依赖、免 `npm install`、免构建**

![三个胶囊速查图](./assets/preview-zh.png)

---

## 一、安装与卸载

前置要求：**Orca ≥ 1.4.300**。

### 方式 A：从 Git 地址安装（最推荐，可自动更新）

在 Orca 里打开 **Settings → Plugins → Add plugin → From a Git URL…**，粘贴：

```text
https://github.com/Michaelooo/orca-chat-hud#v1.1.0
```

或用 Orca CLI：

```bash
orca plugin install https://github.com/Michaelooo/orca-chat-hud#v1.1.0
```

首次弹出权限确认（不申请任何数据类 capability），确认后即生效。

### 方式 B：从本地文件夹安装

下载/克隆本仓库到本地目录（例如 `~/orca-chat-hud`）：

- **图形界面**：**Settings → Plugins → Add plugin** → 选择本地文件夹。
- **命令行**：
  ```bash
  # macOS 若 orca 不在 PATH 中，可用全路径 /Applications/Orca.app/Contents/Resources/bin/orca
  orca plugin install /绝对路径/orca-chat-hud
  ```

### 方式 C：开发者模式（改代码自动热重载）

```bash
orca plugin dev load /绝对路径/orca-chat-hud
```
开发目录与正式安装同 key 时会覆盖正式安装实例；调试完执行 `orca plugin dev unload /绝对路径/orca-chat-hud` 移除。

### 卸载与停用

- 本地正式安装：`orca plugin uninstall local.chat-hud`
- 或直接在 **Settings → Plugins** 禁用/移除，状态栏胶囊立即消失。

---

## 二、胶囊说明与交互

默认在状态栏**左侧**显示（把 `orca-plugin.json` 里 `statusBarItems[].alignment` 改为 `"right"` 可移到右边）。

| 胶囊 | 默认内容 | 颜色 | 点击切换 |
|---|---|---|---|
| **TTFT** | 最近一次模型请求首字延迟；等首 token 时实时跳秒计时（如 `TTFT 7.3s…`） | `<2.5s` 绿、`2.5–6s` 中性、`6–12s` 黄、`>12s` 红 | 显示模式：标准 / 详细 / 极简纯数字 |
| **tok/s** | 流式输出中显示 `≈xxx tok/s`（每秒实时估算）；响应结束后换成精确速度（无 `≈`） | 生成中橙色高亮 | 空闲时速度口径：最近精确 / 多步均值 |
| **cache** | 最近一次模型调用的缓存命中率 | `≥85%` 绿、`50–84%` 黄、`<50%` 红 | **命中率 → TTL 倒计时 → 缓存读写量 R/W** |

### 鼠标悬停 tooltip

把鼠标放在任意一个胶囊上，不用点开任何面板就能看到一行汇总：当前 agent 类型与会话标题、模型与 effort、精确 TTFT（毫秒）、实时与精确速度、本次/回合/近 5 次缓存命中率、`out / R / W` token 数、TTL 剩余与更新时间。

### 点 `cache` 切换出的两个实用视图

- **`TTL 4m12s`（缓存保鲜倒计时）**：从最后一次模型 API 调用起算 5 分钟默认保鲜期剩余时间（超过 2 分钟绿、30 秒–2 分钟黄、30 秒内红，过期显示 `TTL 已过期`）。用来判断下一次发消息会不会触发缓存重写。若服务商配置了 1 小时等自定义 TTL，按实际策略理解此参考值。
- **`R221k W768`（缓存读写量）**：`R` 缓存读、`W` 缓存写 token 数。命中率看着还行但 `W` 突然暴涨，往往说明提示词前缀被改动打穿了缓存（例如 system 消息位置变化）。

### 命令面板补充命令（搜 `Chat HUD`）

- **手动锁定会话**（`cycle-target`）：在多个打开的聊天会话间循环锁定查看，末项恢复「严格跟随当前聚焦会话」。想同时盯一个后台跑的会话时，建议去 **Settings → Keybindings** 给它绑个快捷键。
- **立即刷新**（`refresh`）：强制重算，并回显当前 3 个胶囊的实际读数文本。

---

## 支持范围与维护边界（请先读）

**只有下方精适配表中的 9 个工具家族（12 个 Orca agent key）属于正式承诺支持的范围。** 对于其他 Orca 聊天标签，本插件仅提供尽力而为的通用估算兜底（基于 Orca 流式文本速度估算和 turn 首字时间，自动隐藏缓存胶囊），属于附带便利而非全量维护承诺。欢迎大家提 Issue 或 PR 申请新增精确适配，但是否纳入由维护者精力决定，不保证全部支持。

## 三、支持的工具（两层架构）

**严格只看当前聚焦聊天标签**（当前聚焦 Orca 窗口 → 当前工作区 → 快照 `activeTabId`），切标签约 1 秒内自动跟上；切到终端、文件、浏览器等非聊天标签时自动隐藏胶囊（除非你手动锁定过会话），绝不回退显示同工作区其他会话的数据。

### 精适配层（9 个工具家族 / 12 个 key，读本地精确 token 日志）

| Agent（Orca 内 key） | 本地日志来源 | TPS 计算口径 | 缓存命中率公式 |
|---|---|---|---|
| Claude (`claude`) | `~/.claude/projects/**/<id>.jsonl`（支持 `CLAUDE_CONFIG_DIR`） | `requestRef` 配 `api-request` 起止（排除工具间隔） | `cache_read/(input+cache_read+cache_write)` |
| Codex (`codex`) | `~/.codex/sessions/**/rollout-*<id>.jsonl`（含 Orca `codex-runtime-home`） | `token_usage_record` + `item_completed` 毫秒耗时（排除命令执行） | `cached_input_tokens / input_tokens` |
| Antigravity (`antigravity`) | Orca `agy-sessions` 或 `~/.gemini` `brain/<id>/.../transcript.jsonl` | `PLANNER_RESPONSE` 步耗时（1s 精度） | `cache_read/(input+cache_read)` |
| Kimi Code (`kimi`) | `~/.kimi-code/sessions/*/<session_*>/agents/main/wire.jsonl` | 官方 `llmStreamDurationMs` + `output` | `inputCacheRead / (inputOther+Read+Creation)` |
| Grok Build (`grok`) | `~/.grok/sessions/*/<id>/updates.jsonl` | `turn_completed` 纯 `apiDurationMs`（排除工具） | `cachedReadTokens / inputTokens` |
| DSH / DeepSeek Harness (`dsh`) | `~/.dsh/sessions/**/session.v*.jsonl[.zstd]`（支持 `DSH_HOME`、`DSH_SESSIONS_DIR`） | `step/start` 到 `assistant/message`（排除 step 间工具） | `cacheRead / (inputTokens+cacheRead+cacheWrite)` |
| Gemini CLI (`gemini`) | `~/.gemini/tmp/*/chats/session-*.{json,jsonl}`（按内部 `sessionId` 建索引） | 相邻消息时间差（过滤 >3 分钟异常） | `cached / input`（输出含 `thoughts`） |
| OpenCode (`opencode`、`opencode2`、`opencode-go`) | OpenCode SQLite 库（`~/.local/share/opencode/opencode*.db` 或 `$XDG_DATA_HOME/opencode`），用 Node 内置 `node:sqlite` 只读按 `session_id` 精确查询 | 单条消息 `time.created` 到 `time.completed` | `cache.read / (input+cache.read+cache.write)`（输出含 `reasoning`） |
| pi / OMP (`omp`、`pi`) | `~/.omp/agent/sessions/**/*.jsonl` 与 `~/.pi/agent/sessions/**/*.jsonl` | `message.timestamp`（调用开始）到落盘时间戳 | `cacheRead / (input+cacheRead+cacheWrite)` |

细节说明：
- **DSH 多帧 zstd**：用 Node 内置 `zlib` 按帧头切分多帧解压，无需装第三方库；仅文件大小/修改时间变化时重读（间隔 ≥1.2s），按 `(turn, step)` 幂等去重。
- **Gemini 按内部 ID 索引**：文件名是短 ID，与内部 `sessionId` 不同；只读文件头 4KB 建轻量索引精确定位文件，不全量解析全部历史日志。
- **大文件保护**：超过 16MB 的单会话日志跳过解析以保护内存（显示 `no log`）。

### 通用兜底层（其余所有聊天标签）

任何其他 agent 的聊天标签也能显示 **`TTFT` + `tok/s`（`≈` 估算速度）**；因为没有精确本地缓存数据源，**`cache` 胶囊自动隐藏**（只留前两个胶囊），绝不编造缓存率。首 token 时间为 0ms 的假值（如部分接入层 `startedAt == requestedAt`）会自动过滤。

---

## 四、实现原理、隐私与资源占用

### 零 hooks、零配置改动

`contributes` 只声明 `statusBarItems` 和 `commands`。按 Orca 官方宿主机制，带 `main` 和 `statusBarItems` 的 `trusted-worker` 插件启用后 worker 常驻，用定时器 + `statusBar.update` 即可刷新状态栏，不需要注册任何事件或 hook。从不写 `~/.claude/settings.json` 或任何会话文件，不做网络拦截。

### 只读数据来源

1. **本地日志文件**（只读 `fs`）。
2. **Orca 本地 Unix socket 只读查询 RPC**：与 `orca` CLI 相同的换行 JSON 协议，读取 Orca 自己的 `orca-runtime.json` 获取本机 socket 地址与令牌，仅发送 `window.list`、`session.tabs.list`、`agentSession.history` 三个只读查询，全部带超时保护。

> **兼容性边界说明**：这三个 socket 方法属于 Orca 内部只读接口，而非插件 `HostApi` 稳定契约。若未来 Orca 大版本改名，严格聚焦会按「查不到就不显示」安全降级（隐藏胶囊而不乱显示别的会话），届时只需适配 `src/locator.mjs` 与 `src/runtime-rpc.mjs`。

### 资源占用实测（macOS 24GB 内存机型）

- **CPU**：`top` 稳态间隔采样约 **0.1%–0.2%**（1 秒 tick 只做几 KB 的单工作区切标签检测；空闲时 history 降为每 4 秒拉一次；模型元数据每 20 秒拉一次；数值不变不重绘）。
- **内存**：`top` MEM 稳定在 **37MB** 左右（普通 JSONL 冷启动只读尾部 256KB、按字节偏移增量读；每个会话只保留最近 40 条纯数字聚合、不存消息原文；最多缓存 8 个会话）。
- **进程与 I/O**：单 worker 进程，**0 子进程、0 外网请求、0 文件写入**。

---

## 五、开发与测试

纯 `.mjs` ESM 原生运行，零依赖（Node ≥ 22.18）。测试自适应环境（未安装的 agent 的真实日志用例自动跳过，本机与 CI 均可直接跑）：

```bash
node --test tests/*.test.mjs   # 或 npm test

# 安装了 Orca 的环境：
orca plugin validate .
orca plugin test .
```

代码目录说明见 [英文 README 的 Code layout](./README.md#code-layout)。

## License

[MIT](./LICENSE)
