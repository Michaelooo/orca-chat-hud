import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MIN_DUR_MS = 500;

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * Sliding-window character growth sampler for live streaming speed.
 * Produces chars/sec over `windowMs` and converts to estimated tok/s using a measured ratio.
 */
export class StreamRateSampler {
  constructor(windowMs = 3500) {
    this.windowMs = windowMs;
    this.samples = []; // [{ t, chars }]
  }

  reset() {
    this.samples = [];
  }

  /** Returns estimated chars/sec (null when insufficient span or no growth). */
  push(nowMs, totalChars, active) {
    if (!active) {
      this.samples = [];
      return null;
    }
    const last = this.samples[this.samples.length - 1];
    // Guard against totalChars dropping mid-turn (compaction or new turn): reset window.
    if (last && totalChars < last.chars) {
      this.samples = [];
    }
    if (!last || last.chars !== totalChars || nowMs - last.t >= 400) {
      this.samples.push({ t: nowMs, chars: totalChars });
    } else {
      last.t = nowMs;
      last.chars = totalChars;
    }
    while (this.samples.length > 2 && nowMs - this.samples[0].t > this.windowMs * 1.5) {
      this.samples.shift();
    }
    if (this.samples.length < 2) return null;
    const first = this.samples[0];
    const spanSec = (nowMs - first.t) / 1000;
    if (spanSec < 1.2) return null;
    const deltaChars = totalChars - first.chars;
    if (deltaChars <= 0) return 0;
    return deltaChars / spanSec;
  }
}

function isTextCharSum(blocks) {
  if (!Array.isArray(blocks)) return 0;
  let n = 0;
  for (const b of blocks) {
    if (b && typeof b.text === 'string') n += b.text.length;
  }
  return n;
}

/**
 * Extract total streaming text characters for the latest turn from agentSession.history page.
 * Only counts reasoning and assistant message text (excludes tool inputs and tool outputs).
 */
export function measureTurnStreamChars(page) {
  if (!page || !Array.isArray(page.items)) return 0;
  const latestId = page.latestTurn?.itemId || null;
  let chars = 0;
  for (const it of page.items) {
    const b = it?.body;
    if (!b || b.kind !== 'message') continue;
    if (b.role !== 'assistant' && b.role !== 'reasoning') continue;
    const scopeId = it.turnScope?.turnItemId || null;
    if (latestId && scopeId && scopeId !== latestId) continue;
    chars += isTextCharSum(b.blocks);
  }
  return chars;
}

/** Estimate chars-per-token ratio from recent completed samples (fallback 3.5). */
export function estimateCharsPerToken(samples) {
  const recent = (samples || []).filter((s) => s.out > 0 && s.chars > 0).slice(-3);
  if (!recent.length) return 3.5;
  let out = 0;
  let chars = 0;
  for (const s of recent) {
    out += s.out;
    chars += s.chars;
  }
  const r = chars / out;
  return r >= 1 && r <= 12 ? r : 3.5;
}

// ---------------------------------------------------------------------------
// Codex rollout tracker
// Token rule: input_tokens INCLUDES cached_input_tokens. Context total = input + output.
// Precise generation timing from event_msg.item_completed (Reasoning/AgentMessage)
// bounded by tool-result lines so CommandExecution time never dilutes speed.
// ---------------------------------------------------------------------------

function isCodexToolResultRow(d) {
  if (d.type !== 'response_item') return false;
  const t = d.payload?.type;
  return t === 'function_call_output' || t === 'custom_tool_call_output' || t === 'tool_search_output';
}

function isCodexModelItemType(t) {
  return t === 'Reasoning' || t === 'AgentMessage' || t === 'Message';
}

export class CodexTracker {
  constructor() {
    this.completed = []; // { endTs, model, out, inp, cr, cc, hit, durMs, genMs, tps, decodeTps }
    this.lastBoundaryTs = 0;
    this.seg = null; // pending segment { genMs, lastItemEndMs, chars }
    this.lastAnyTs = 0;
    this.seenUsageRecord = false;
  }

  #closeSegment(rowTs, u, model) {
    const inp = num(u.input_tokens);
    const cr = num(u.cached_input_tokens);
    const cc = num(u.cache_write_input_tokens);
    const out = num(u.output_tokens);
    if (inp + out <= 0) {
      this.seg = null;
      this.lastBoundaryTs = Math.max(this.lastBoundaryTs, rowTs);
      return;
    }
    const seg = this.seg || { genMs: 0, lastItemEndMs: 0, chars: 0 };
    const startTs = this.lastBoundaryTs > 0 ? Math.min(this.lastBoundaryTs, rowTs) : rowTs;
    let durMs = seg.lastItemEndMs > startTs ? seg.lastItemEndMs - startTs : rowTs - startTs;
    if (durMs < 0) durMs = 0;
    const decodeMs = seg.genMs >= 300 ? seg.genMs : null;
    const rec = {
      endTs: Math.max(rowTs, seg.lastItemEndMs || 0),
      model: model || null,
      out,
      inp, // inclusive of cr in Codex
      cr,
      cc,
      hit: inp > 0 ? cr / inp : null,
      durMs,
      genMs: seg.genMs,
      chars: seg.chars,
      tps: durMs >= MIN_DUR_MS && out > 0 ? out / (durMs / 1000) : null,
      decodeTps: decodeMs !== null && out > 0 ? out / (decodeMs / 1000) : null,
      coarse: false,
    };
    const prev = this.completed[this.completed.length - 1];
    if (prev && prev.out === rec.out && prev.cr === rec.cr && prev.inp === rec.inp) {
      this.seg = null;
      this.lastBoundaryTs = Math.max(this.lastBoundaryTs, rowTs);
      return;
    }
    this.completed.push(rec);
    if (this.completed.length > 40) this.completed.splice(0, this.completed.length - 40);
    this.seg = null;
    this.lastBoundaryTs = Math.max(this.lastBoundaryTs, rowTs);
  }

  ingest(records) {
    for (const d of records) {
      if (!d || typeof d !== 'object') continue;
      const rowTs = d.timestamp ? Date.parse(d.timestamp) : NaN;
      if (Number.isFinite(rowTs)) this.lastAnyTs = Math.max(this.lastAnyTs, rowTs);

      if (d.type === 'token_usage_record' && d.payload?.usage) {
        this.seenUsageRecord = true;
        this.#closeSegment(Number.isFinite(rowTs) ? rowTs : Date.now(), d.payload.usage, d.payload.model);
        continue;
      }

      if (isCodexToolResultRow(d) && Number.isFinite(rowTs)) {
        this.lastBoundaryTs = Math.max(this.lastBoundaryTs, rowTs);
        continue;
      }

      if (d.type === 'event_msg' && d.payload?.type === 'item_completed') {
        const p = d.payload;
        const it = p.item || {};
        if (it.type === 'UserMessage') {
          if (Number.isFinite(rowTs)) this.lastBoundaryTs = Math.max(this.lastBoundaryTs, rowTs);
          continue;
        }
        if (isCodexModelItemType(it.type)) {
          const st = num(p.started_at_ms);
          const en = num(p.completed_at_ms);
          if (!this.seg) this.seg = { genMs: 0, lastItemEndMs: 0, chars: 0 };
          if (en > st && st > 0) this.seg.genMs += en - st;
          if (en > 0) this.seg.lastItemEndMs = Math.max(this.seg.lastItemEndMs, en);
          // Approximate item chars for ratio calibration from content when present:
          if (Array.isArray(it.content)) {
            for (const part of it.content) if (typeof part?.text === 'string') this.seg.chars += part.text.length;
          }
        }
        continue;
      }

      // Legacy fallback only for older Codex logs that never emit token_usage_record.
      if (d.type === 'event_msg' && d.payload?.type === 'token_count' && !this.seenUsageRecord) {
        const u = d.payload.info?.last_token_usage;
        if (u) this.#closeSegment(Number.isFinite(rowTs) ? rowTs : Date.now(), u, null);
      }
    }
  }

  computeSummary(contextInfo = null, working = false, modelHint = null, effortHint = null) {
    const latest = this.completed[this.completed.length - 1] || null;
    const lastUsage = this.completed[this.completed.length - 1] || null;

    let ctx = contextInfo;
    if (!ctx && lastUsage) {
      const used = lastUsage.inp + lastUsage.out; // Codex input includes cached
      ctx = { usedTokens: used, windowTokens: null, percentage: null, source: 'rollout' };
    }
    if (ctx && (!ctx.windowTokens || ctx.windowTokens <= 0)) {
      ctx = { ...ctx, windowTokens: null };
    }

    let turnTps = null;
    if (latest && this.completed.length) {
      const recent = this.completed.slice(-5);
      const sumDur = recent.reduce((a, s) => a + (s.durMs || 0), 0);
      const sumOut = recent.reduce((a, s) => a + (s.out || 0), 0);
      turnTps = sumDur >= MIN_DUR_MS ? sumOut / (sumDur / 1000) : null;
    }

    const recent5 = this.completed.slice(-5);
    let recent5Hit = null;
    if (recent5.length) {
      const cr = recent5.reduce((a, s) => a + s.cr, 0);
      const inp = recent5.reduce((a, s) => a + s.inp, 0);
      recent5Hit = inp > 0 ? cr / inp : null;
    }

    return {
      agentType: 'codex',
      model: modelHint || latest?.model || null,
      effort: effortHint,
      working,
      context: ctx ? { usedTokens: ctx.usedTokens, windowTokens: ctx.windowTokens || null, percentage: ctx.percentage ?? (ctx.windowTokens ? Math.round((ctx.usedTokens / ctx.windowTokens) * 100) : null), source: ctx.source } : null,
      latest: latest
        ? { tps: latest.tps, decodeTps: latest.decodeTps, ttftMs: latest.ttftMs ?? null, durMs: latest.durMs, out: latest.out, inp: latest.inp, cr: latest.cr, cc: latest.cc, hit: latest.hit, coarse: latest.coarse }
        : null,
      turn: latest ? { tps: turnTps, hit: latest.hit, out: latest.out } : null,
      recent5Hit,
      lastEventTs: this.lastAnyTs || null,
      ratioSamples: this.completed.map((s) => ({ out: s.out, chars: s.chars })),
      lastCallTs: latest?.endTs || null,
      lastCacheWrite: latest ? latest.cc : 0,
      lastTtftMs: null,
      ttftOverrideMs: null,
    };
  }
}

export function findCodexRollout(providerId, homeDir = os.homedir()) {
  if (!providerId) return null;
  const udir = process.env.ORCA_USER_DATA_PATH || path.join(homeDir, 'Library', 'Application Support', 'orca');
  const roots = [
    path.join(homeDir, '.codex', 'sessions'),
    path.join(udir, 'codex-runtime-home', 'sessions'),
  ];
  const dateDirs = [];
  for (const root of roots) {
    // Scan up to recent 45 day dirs (YYYY/MM/DD structure) in descending date order.
    const years = safeDirs(root).sort().reverse().slice(0, 2);
    for (const y of years) {
      const months = safeDirs(path.join(root, y)).sort().reverse().slice(0, 4);
      for (const m of months) {
        const days = safeDirs(path.join(root, y, m)).sort().reverse().slice(0, 45);
        for (const d of days) dateDirs.push(path.join(root, y, m, d));
      }
    }
  }
  const suffix = `-${providerId}.jsonl`;
  for (const dir of dateDirs) {
    let files = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (f.endsWith(suffix) || f === `${providerId}.jsonl`) {
        const full = path.join(dir, f);
        try {
          if (fs.statSync(full).isFile()) return full;
        } catch {
          // Continue.
        }
      }
    }
  }
  return null;
}

function safeDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Antigravity transcript.jsonl tracker
// Token rule: PLANNER_RESPONSE input_tokens is UNcached (fresh input); cache_read_tokens is cache read.
// Context total input = input_tokens + cache_read_tokens. Window from agentSession.options.
// Timing: step created_at is start time (1s resolution); next step's created_at (incl. GENERIC tool step)
// is completion time. Last open planner step closes with turn completedAt when available.
// ---------------------------------------------------------------------------

export class AntigravityTracker {
  constructor() {
    this.steps = new Map(); // step_index -> { step, ts, type, out, inpFresh, cr, model }
    this.order = []; // sorted step indices cache
    this.lastAnyTs = 0;
  }

  ingest(records) {
    for (const d of records) {
      if (!d || typeof d !== 'object') continue;
      const st = d.step_index;
      if (typeof st !== 'number' || !Number.isFinite(st)) continue;
      const ts = d.created_at ? Date.parse(d.created_at) : NaN;
      const prev = this.steps.get(st);
      const rec = {
        step: st,
        ts: Number.isFinite(ts) ? ts : prev?.ts || 0,
        type: d.type || prev?.type || null,
        out: d.type === 'PLANNER_RESPONSE' ? num(d.output_tokens) : prev?.out || 0,
        inpFresh: d.type === 'PLANNER_RESPONSE' ? num(d.input_tokens) : prev?.inpFresh || 0,
        cr: d.type === 'PLANNER_RESPONSE' ? num(d.cache_read_tokens) : prev?.cr || 0,
        model: d.model || prev?.model || null,
      };
      this.steps.set(st, rec);
      if (rec.ts > this.lastAnyTs) this.lastAnyTs = rec.ts;
    }
    this.order = [...this.steps.keys()].sort((a, b) => a - b);
    if (this.order.length > 200) {
      for (const k of this.order.slice(0, this.order.length - 200)) this.steps.delete(k);
      this.order = [...this.steps.keys()].sort((a, b) => a - b);
    }
  }

  computeSummary(contextInfo = null, working = false, modelHint = null, effortHint = null, turnCompletedAt = null, nowMs = Date.now()) {
    const turnDoneMs = turnCompletedAt
      ? (typeof turnCompletedAt === 'number' ? turnCompletedAt : Date.parse(turnCompletedAt))
      : null;
    const planners = [];
    for (let i = 0; i < this.order.length; i++) {
      const r = this.steps.get(this.order[i]);
      if (!r || r.type !== 'PLANNER_RESPONSE') continue;
      // Find next step with strictly later timestamp as end marker.
      let endTs = null;
      for (let j = i + 1; j < this.order.length; j++) {
        const nx = this.steps.get(this.order[j]);
        if (nx && nx.ts > r.ts) {
          endTs = nx.ts;
          break;
        }
      }
      if (!endTs) {
        if (!working && turnDoneMs && turnDoneMs > r.ts) endTs = turnDoneMs;
        else if (!working && this.lastAnyTs > r.ts + 2000) endTs = Math.min(nowMs, this.lastAnyTs + 1000);
      }
      planners.push({ r, endTs });
    }

    const completed = planners
      .filter((p) => p.endTs && p.r.out > 0)
      .map(({ r, endTs }) => {
        const durMs = Math.max(1000, endTs - r.ts);
        const inpTotal = r.inpFresh + r.cr;
        return {
          model: r.model,
          endTs,
          out: r.out,
          inp: inpTotal,
          cr: r.cr,
          cc: 0,
          hit: inpTotal > 0 ? r.cr / inpTotal : null,
          durMs,
          tps: durMs >= 1000 ? r.out / (durMs / 1000) : null,
          decodeTps: null,
          ttftMs: null,
          coarse: true,
          chars: 0,
        };
      });

    const lastPlanner = planners[planners.length - 1];
    const latest = completed[completed.length - 1] || null;
    const ctxFromTokens = lastPlanner && lastPlanner.r.inpFresh + lastPlanner.r.cr > 0
      ? {
          usedTokens: lastPlanner.r.inpFresh + lastPlanner.r.cr,
          windowTokens: contextInfo?.windowTokens || null,
          percentage: contextInfo?.windowTokens ? Math.round(((lastPlanner.r.inpFresh + lastPlanner.r.cr) / contextInfo.windowTokens) * 100) : (contextInfo?.percentage ?? null),
          source: 'transcript',
        }
      : contextInfo;

    const recent5 = completed.slice(-5);
    const recent5Hit = recent5.length
      ? recent5.reduce((a, s) => a + s.cr, 0) / Math.max(1, recent5.reduce((a, s) => a + s.inp, 0))
      : null;

    return {
      agentType: 'antigravity',
      model: modelHint || latest?.model || null,
      effort: effortHint,
      working,
      context: ctxFromTokens,
      latest: latest ? { ...latest, ttftMs: null } : null,
      turn: latest ? { tps: latest.tps, hit: latest.hit, out: latest.out } : null,
      recent5Hit,
      lastEventTs: this.lastAnyTs || null,
      ratioSamples: [],
      coarse: true,
      lastCallTs: latest?.endTs || null,
      lastCacheWrite: 0,
      lastTtftMs: null,
      ttftOverrideMs: null,
    };
  }
}

export function findAgyTranscript(providerId, homeDir = os.homedir()) {
  if (!providerId) return null;
  const udir = process.env.ORCA_USER_DATA_PATH || path.join(homeDir, 'Library', 'Application Support', 'orca');
  const brainRoots = [
    ...safeDirs(path.join(udir, 'agy-sessions')).map((d) => path.join(udir, 'agy-sessions', d, 'brain')),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'brain'),
    path.join(homeDir, '.gemini', 'antigravity', 'brain'),
  ];
  for (const root of brainRoots) {
    const p = path.join(root, providerId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // Continue.
    }
  }
  return null;
}


// ---------------------------------------------------------------------------
// Kimi Code wire.jsonl tracker (~/.kimi-code/sessions/<wd>/session_<id>/agents/main/wire.jsonl)
// step.end carries official llmFirstTokenLatencyMs, llmStreamDurationMs and precise usage.
// Token rule: inputOther is fresh (uncached) input; inputCacheRead and inputCacheCreation separate.
// ---------------------------------------------------------------------------

export class KimiTracker {
  constructor() {
    this.steps = []; // { ts, model, out, inp, cr, cc, hit, tps, decodeTps, ttftMs, chars }
    this.lastRecord = null; // fallback usage.record
    this.lastAnyTs = 0;
  }

  ingest(records) {
    for (const d of records) {
      if (!d || typeof d !== 'object') continue;
      const time = typeof d.time === 'number' ? d.time : (d.time ? Date.parse(d.time) : NaN);
      if (Number.isFinite(time)) this.lastAnyTs = Math.max(this.lastAnyTs, time);

      if (d.type === 'usage.record' && d.usage) {
        this.lastRecord = { time: time || Date.now(), model: d.model || null, u: d.usage };
        continue;
      }

      if (d.type === 'context.append_loop_event' && d.event?.type === 'step.end') {
        const ev = d.event;
        const u = ev.usage || this.lastRecord?.u;
        if (!u) continue;
        const streamMs = num(ev.llmStreamDurationMs);
        const ttftMs = typeof ev.llmFirstTokenLatencyMs === 'number' ? ev.llmFirstTokenLatencyMs : null;
        const decodeMs = typeof ev.llmServerDecodeMs === 'number' && ev.llmServerDecodeMs >= 300 ? ev.llmServerDecodeMs : (streamMs - (ttftMs || 0));
        const inp = num(u.inputOther);
        const cr = num(u.inputCacheRead);
        const cc = num(u.inputCacheCreation);
        const out = num(u.output);
        const tot = inp + cr + cc;
        if (tot + out <= 0) continue;
        const ts = time || this.lastRecord?.time || this.lastAnyTs || Date.now();
        this.steps.push({
          ts,
          model: d.model || ev.model || this.lastRecord?.model || null,
          out,
          inp: inp + cr + cc,
          cr,
          cc,
          hit: tot > 0 ? cr / tot : null,
          durMs: streamMs,
          tps: streamMs >= MIN_DUR_MS && out > 0 ? out / (streamMs / 1000) : null,
          decodeTps: decodeMs >= 300 && out > 0 ? out / (decodeMs / 1000) : null,
          ttftMs,
          chars: 0,
        });
      }
    }
    if (this.steps.length > 40) this.steps.splice(0, this.steps.length - 40);
  }

  computeSummary(_ctx = null, working = false, modelHint = null, effortHint = null) {
    const latest = this.steps[this.steps.length - 1] || null;
    const recent5 = this.steps.slice(-5);
    const recent5Hit = recent5.length
      ? recent5.reduce((a, s) => a + s.cr, 0) / Math.max(1, recent5.reduce((a, s) => a + s.inp, 0))
      : null;
    return {
      agentType: 'kimi',
      model: modelHint || latest?.model || null,
      effort: effortHint,
      working,
      context: null,
      latest: latest ? { ...latest } : null,
      turn: latest ? { tps: latest.tps, hit: latest.hit, out: latest.out } : null,
      recent5Hit,
      lastEventTs: this.lastAnyTs || null,
      ratioSamples: [],
      lastCallTs: latest?.ts || null,
      lastCacheWrite: latest ? latest.cc : 0,
      lastTtftMs: latest ? latest.ttftMs : null,
    };
  }
}

export function findKimiWire(providerId, homeDir = os.homedir()) {
  if (!providerId) return null;
  const root = path.join(homeDir, '.kimi-code', 'sessions');
  const wds = safeDirs(root);
  const dirNames = providerId.startsWith('session_') ? [providerId] : [`session_${providerId}`, providerId];
  for (const wd of wds) {
    for (const dn of dirNames) {
      const p = path.join(root, wd, dn, 'agents', 'main', 'wire.jsonl');
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch {
        // Continue.
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Grok Build updates.jsonl tracker (~/.grok/sessions/<encCwd>/<id>/updates.jsonl)
// turn_completed usage carries precise apiDurationMs (excludes tools) and token buckets.
// Stream chunks carry params._meta.streamStartMs and agentTimestampMs for exact per-call TTFT.
// Token rule: inputTokens includes cachedReadTokens (fresh = inputTokens - cachedReadTokens).
// ---------------------------------------------------------------------------

export class GrokTracker {
  constructor() {
    this.completed = []; // { ts, model, out, inp, cr, cc, hit, durMs, tps }
    this.streams = new Map(); // streamStartMs -> { firstTs, lastTs, chars }
    this.streamOrder = [];
    this.lastTtftMs = null;
    this.lastAnyTs = 0;
  }

  ingest(records) {
    for (const d of records) {
      if (!d || typeof d !== 'object' || d.method !== 'session/update' && d.method !== '_x.ai/session/update') {
        if (!d?.params?.update) continue;
      }
      const p = d.params || {};
      const upd = p.update || {};
      const meta = p._meta || {};
      const ts = typeof d.timestamp_us === 'number' ? Math.floor(d.timestamp_us / 1000) : (d.timestamp ? num(d.timestamp) * 1000 : (meta.agentTimestampMs || 0));
      if (ts) this.lastAnyTs = Math.max(this.lastAnyTs, ts);

      const kind = upd.sessionUpdate;
      if ((kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') && typeof meta.streamStartMs === 'number' && meta.streamStartMs > 0) {
        const at = meta.agentTimestampMs || ts || meta.streamStartMs;
        let g = this.streams.get(meta.streamStartMs);
        if (!g) {
          g = { firstTs: at, lastTs: at, chars: 0 };
          this.streams.set(meta.streamStartMs, g);
          this.streamOrder.push(meta.streamStartMs);
        }
        g.firstTs = Math.min(g.firstTs, at);
        g.lastTs = Math.max(g.lastTs, at);
        if (upd.content && typeof upd.content.text === 'string') g.chars += upd.content.text.length;
      }

      if (kind === 'turn_completed' && upd.usage) {
        const u = upd.usage;
        const inp = num(u.inputTokens);
        const cr = num(u.cachedReadTokens);
        const cc = num(u.cacheCreationTokens);
        const out = num(u.outputTokens);
        const durMs = num(u.apiDurationMs);
        const models = u.modelUsage && typeof u.modelUsage === 'object' ? Object.keys(u.modelUsage) : [];
        this.completed.push({
          ts: ts || this.lastAnyTs || Date.now(),
          model: models[0] || null,
          out,
          inp, // includes cachedReadTokens
          cr,
          cc,
          hit: inp > 0 ? cr / inp : null,
          durMs,
          tps: durMs >= MIN_DUR_MS && out > 0 ? out / (durMs / 1000) : null,
          decodeTps: null,
          chars: 0,
        });
      }
    }

    if (this.completed.length > 40) this.completed.splice(0, this.completed.length - 40);
    // Compute latest stream TTFT for tooltip fallback.
    if (this.streamOrder.length) {
      const lastKey = this.streamOrder[this.streamOrder.length - 1];
      const g = this.streams.get(lastKey);
      if (g && g.firstTs >= lastKey) this.lastTtftMs = g.firstTs - lastKey;
      // Prune old streams.
      while (this.streamOrder.length > 40) {
        const k = this.streamOrder.shift();
        this.streams.delete(k);
      }
    }
  }

  computeSummary(_ctx = null, working = false, modelHint = null, effortHint = null) {
    const latest = this.completed[this.completed.length - 1] || null;
    const recent5 = this.completed.slice(-5);
    const recent5Hit = recent5.length
      ? recent5.reduce((a, s) => a + s.cr, 0) / Math.max(1, recent5.reduce((a, s) => a + s.inp, 0))
      : null;
    return {
      agentType: 'grok',
      model: modelHint || latest?.model || null,
      effort: effortHint,
      working,
      context: null,
      latest: latest ? { ...latest } : null,
      turn: latest ? { tps: latest.tps, hit: latest.hit, out: latest.out } : null,
      recent5Hit,
      lastEventTs: this.lastAnyTs || null,
      ratioSamples: [],
      lastCallTs: latest?.ts || null,
      lastCacheWrite: latest ? latest.cc : 0,
      lastTtftMs: this.lastTtftMs,
      coarseNote: 'TPS 为回合纯 API 耗时均值',
    };
  }
}

export function findGrokUpdates(providerId, homeDir = os.homedir()) {
  if (!providerId) return null;
  const root = path.join(homeDir, '.grok', 'sessions');
  for (const sub of safeDirs(root)) {
    const p = path.join(root, sub, providerId, 'updates.jsonl');
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // Continue.
    }
  }
  return null;
}
