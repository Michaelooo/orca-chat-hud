const MIN_API_DUR_MS = 500;

function toSec(ts) {
  return typeof ts === 'string' ? Date.parse(ts) : Number(ts);
}

function isUserPrompt(d) {
  if (d.type !== 'user' || d.isMeta) return false;
  const c = d.message?.content;
  if (typeof c === 'string') return c.trim().length > 0;
  if (Array.isArray(c)) {
    return c.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim());
  }
  return false;
}

/**
 * Stateful aggregator over a Claude JSONL stream.
 * Groups assistant content blocks by `requestRef` (== api-request.id), so token usage
 * is taken as max per bucket and request timing comes from the exact api-request timestamp.
 */
export class SessionTracker {
  constructor() {
    this.reqs = new Map(); // requestId -> { id, ts, model }
    this.resps = new Map(); // requestRef or fallback msg id -> aggregate
    this.lastRealUserTs = null;
    this.lastAnyTs = null;
  }

  ingest(records) {
    for (const d of records) {
      if (!d || typeof d !== 'object') continue;
      if (d.timestamp) {
        const ts = toSec(d.timestamp);
        if (Number.isFinite(ts)) this.lastAnyTs = ts;
      }

      if (d.type === 'api-request' && d.id) {
        const ts = toSec(d.timestamp);
        if (Number.isFinite(ts)) {
          this.reqs.set(d.id, { id: d.id, ts, model: d.params?.model || null });
        }
        continue;
      }

      if (d.type === 'user' && isUserPrompt(d)) {
        const ts = toSec(d.timestamp);
        if (Number.isFinite(ts)) this.lastRealUserTs = ts;
        continue;
      }

      if (d.type !== 'assistant') continue;
      const m = d.message;
      const u = m?.usage;
      const ts = toSec(d.timestamp);
      if (!m || !Number.isFinite(ts)) continue;

      const reqRef = typeof d.requestRef === 'string' && d.requestRef ? d.requestRef : null;
      const key = reqRef || `msg:${m.id || d.uuid || ts}`;
      let a = this.resps.get(key);
      if (!a) {
        a = {
          key,
          reqId: reqRef,
          tFirst: ts,
          endTs: 0,
          done: false,
          out: 0,
          inp: 0,
          cr: 0,
          cc: 0,
          thinkMs: 0,
          thinkTs: 0,
          model: m.model || null,
          textChars: 0,
        };
        this.resps.set(key, a);
      }
      if (Array.isArray(m.content)) {
        for (const blk of m.content) {
          if (blk && blk.type === 'text' && typeof blk.text === 'string') a.textChars += blk.text.length;
        }
      }
      a.tFirst = Math.min(a.tFirst, ts);
      a.tLast = a.tLast ? Math.max(a.tLast, ts) : ts;
      if (u) {
        a.out = Math.max(a.out, u.output_tokens || 0);
        a.inp = Math.max(a.inp, u.input_tokens || 0);
        a.cr = Math.max(a.cr, u.cache_read_input_tokens || 0);
        a.cc = Math.max(a.cc, u.cache_creation_input_tokens || 0);
      }
      if (typeof d.thinkingDurationMs === 'number' && d.thinkingDurationMs > a.thinkMs) {
        a.thinkMs = d.thinkingDurationMs;
        a.thinkTs = ts;
      }
      if (m.stop_reason) {
        a.done = true;
        a.endTs = Math.max(a.endTs, ts);
      }
      if (!a.model && m.model) a.model = m.model;
    }

    // Bounded memory: keep latest 80 completed responses plus all pending ones.
    if (this.resps.size > 60) {
      const list = [...this.resps.values()].sort((x, y) => (x.endTs || x.tFirst) - (y.endTs || y.tFirst));
      let excess = list.length - 40;
      for (const item of list) {
        if (excess <= 0) break;
        if (!item.done) continue;
        this.resps.delete(item.key);
        excess -= 1;
      }
    }
    if (this.reqs.size > 1000) {
      const arr = [...this.reqs.values()].sort((x, y) => x.ts - y.ts);
      for (let i = 0; i < arr.length - 800; i++) this.reqs.delete(arr[i].id);
    }
  }

  #reqFor(a) {
    if (a.reqId && this.reqs.get(a.reqId)) return this.reqs.get(a.reqId);
    // Fallback: most recent api-request at or before the first block timestamp.
    let best = null;
    for (const r of this.reqs.values()) {
      if (r.ts <= a.tFirst + 50 && (!best || r.ts > best.ts)) best = r;
    }
    return best;
  }

  #enrich(a) {
    const req = this.#reqFor(a);
    const startTs = req?.ts ?? a.tFirst;
    const durMs = a.endTs > 0 ? a.endTs - startTs : 0;
    let ttftMs = null;
    if (a.thinkMs > 0 && a.thinkTs >= startTs) {
      const cand = a.thinkTs - a.thinkMs - startTs;
      if (cand >= 0 && cand < durMs) ttftMs = cand;
    }
    const decodeDurMs = ttftMs !== null ? durMs - ttftMs : null;
    const tot = a.inp + a.cr + a.cc;
    return {
      startTs,
      endTs: a.endTs || a.tLast || a.tFirst,
      lastBlockTs: a.tLast || a.endTs || a.tFirst,

      durMs,
      model: req?.model || a.model || null,
      out: a.out,
      inp: a.inp,
      cr: a.cr,
      cc: a.cc,
      hit: tot > 0 ? a.cr / tot : null,
      ttftMs,
      tps: a.done && a.out > 0 && durMs >= MIN_API_DUR_MS ? a.out / (durMs / 1000) : null,
      decodeTps: a.done && a.out > 0 && decodeDurMs !== null && decodeDurMs >= 300 ? a.out / (decodeDurMs / 1000) : null,
    };
  }

  computeSummary(contextInfo = null, working = false, modelHint = null, effortHint = null) {
    const all = [...this.resps.values()];
    // Track last update time from latest record even while blocks are still streaming.
    const withOut = all
      .filter((a) => a.out > 0 && a.endTs > 0)
      .map((a) => this.#enrich(a))
      .sort((a, b) => (a.endTs || a.lastBlockTs) - (b.endTs || b.lastBlockTs));

    const validSpeed = withOut.filter((s) => s.tps !== null);
    const latest = validSpeed[validSpeed.length - 1] || withOut[withOut.length - 1] || null;

    // Latest usage for context fallback (even if response is still streaming).
    let lastUsageAgg = null;
    for (const a of all) {
      if (a.inp + a.cr + a.cc > 0) {
        if (!lastUsageAgg || a.tFirst >= lastUsageAgg.tFirst) lastUsageAgg = a;
      }
    }

    let turnSamples = latest
      ? validSpeed.filter((s) => this.lastRealUserTs !== null && s.startTs >= this.lastRealUserTs - 50)
      : [];
    if (turnSamples.length === 0 && latest) turnSamples = validSpeed.slice(-5);

    let turnTps = null;
    let turnHit = null;
    let turnOut = 0;
    let turnCacheRead = 0;
    if (turnSamples.length > 0) {
      let sumDur = 0;
      let sumOut = 0;
      let sumCr = 0;
      let sumTot = 0;
      for (const s of turnSamples) {
        sumDur += s.durMs;
        sumOut += s.out;
        sumCr += s.cr;
        sumTot += s.inp + s.cr + s.cc;
        turnOut += s.out;
      }
      turnTps = sumDur >= MIN_API_DUR_MS ? sumOut / (sumDur / 1000) : null;
      turnHit = sumTot > 0 ? sumCr / sumTot : null;
      turnCacheRead = sumCr;
    }

    const recent5 = withOut.slice(-5);
    let recent5Hit = null;
    if (recent5.length) {
      const cr = recent5.reduce((acc, s) => acc + s.cr, 0);
      const tot = recent5.reduce((acc, s) => acc + s.inp + s.cr + s.cc, 0);
      recent5Hit = tot > 0 ? cr / tot : null;
    }

    let ctx = contextInfo;
    if (!ctx && lastUsageAgg) {
      const used = lastUsageAgg.inp + lastUsageAgg.cr + lastUsageAgg.cc;
      ctx = { usedTokens: used, windowTokens: null, percentage: null, source: 'estimate' };
    }

    const model = modelHint || latest?.model || (lastUsageAgg ? lastUsageAgg.model : null);
    return {
      agentType: 'claude',
      ratioSamples: [...this.resps.values()]
        .filter((a) => a.done && a.out > 0)
        .sort((x, y) => x.endTs - y.endTs)
        .map((a) => ({ out: a.out, chars: a.textChars || 0 })),
      model,
      effort: effortHint,
      working,
      context: ctx,
      latest,
      turn: turnSamples.length
        ? { tps: turnTps, hit: turnHit, requests: turnSamples.length, out: turnOut, cacheRead: turnCacheRead }
        : null,
      recent5Hit,
      lastEventTs: this.lastAnyTs,
      lastCallTs: latest?.endTs || lastUsageAgg?.tLast || null,
      lastCacheWrite: latest ? latest.cc : (lastUsageAgg ? lastUsageAgg.cc : 0),
      lastTtftMs: latest ? latest.ttftMs : null,
    };
  }
}

export function fmtTokens(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '--';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 2)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function fmtPct(ratio) {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '--';
  return `${(ratio * 100).toFixed(1)}%`;
}

export function contextTone(pct) {
  if (pct === null || pct === undefined) return 'neutral';
  if (pct >= 80) return 'danger';
  if (pct >= 60) return 'warning';
  return 'neutral';
}

export function cacheTone(pct01) {
  if (pct01 === null || pct01 === undefined || !Number.isFinite(pct01)) return 'neutral';
  const p = pct01 * 100;
  if (p >= 85) return 'success';
  if (p >= 50) return 'warning';
  return 'danger';
}

function shortModel(model) {
  if (!model) return '--';
  return String(model).split('/').pop().replace(/^claude-/, '').replace(/-flash$/, '-fl');
}

const AGENT_TAG = { claude: 'Claude', codex: 'Codex', antigravity: 'AGY', kimi: 'Kimi', grok: 'Grok', dsh: 'DSH', gemini: 'Gemini', opencode: 'OpenCode', opencode2: 'OpenCode', 'opencode-go': 'OpenCode', omp: 'OMP', pi: 'pi' };

function fmtSpeedVal(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '--';
  return v < 10 ? v.toFixed(1) : v.toFixed(0);
}

function clampText(text, max = 64) {
  const clean = String(text || '').replace(/[\r\n\t]+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max) : clean;
}

/**
 * Build the 3 status bar item patches and the shared single-line tooltip.
 * itemMode: 'standard' | 'detail' | 'minimal'
 * speedMode: 'last' | 'turn' | 'decode'
 */
export function ttftTone(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return 'neutral';
  if (sec < 2.5) return 'success';
  if (sec < 6) return 'neutral';
  if (sec < 12) return 'warning';
  return 'danger';
}

const CACHE_TTL_MS = 5 * 60 * 1000; // default 5-minute prompt cache TTL reference

export function formatTtl(lastCallTs, nowMs) {
  if (!lastCallTs) return { text: 'TTL --', tone: 'neutral', remSec: null };
  const remSec = Math.floor((lastCallTs + CACHE_TTL_MS - nowMs) / 1000);
  if (remSec <= 0) return { text: 'TTL 已过期', tone: 'neutral', remSec: 0 };
  if (remSec >= 60) {
    const m = Math.floor(remSec / 60);
    const sec = remSec % 60;
    return { text: `TTL ${m}m${String(sec).padStart(2, '0')}s`, tone: remSec > 120 ? 'success' : 'warning', remSec };
  }
  return { text: `TTL ${remSec}s`, tone: remSec > 30 ? 'warning' : 'danger', remSec };
}

/**
 * Build the 3 status bar item patches (ttft, tps, cache) and a shared single-line tooltip.
 */
export function buildHudView(summary, itemMode = 'standard', speedMode = 'last', cacheView = 'hit', nowMs = Date.now()) {
  const { latest, turn, recent5Hit, working, liveTps } = summary;

  // 1. TTFT: model-log exact TTFT first, Orca turn first-token delta fallback (filter bogus 0ms).
  let ttftSec = null;
  let ttftWaiting = false;
  if (working && !summary.hasTurnOutput && summary.turnRequestedAt) {
    ttftSec = Math.max(0, (nowMs - summary.turnRequestedAt) / 1000);
    ttftWaiting = true;
  } else if (summary.lastTtftMs != null && summary.lastTtftMs >= 30) {
    ttftSec = summary.lastTtftMs / 1000;
  } else if (summary.currentTurnTtftMs != null && summary.currentTurnTtftMs >= 30) {
    ttftSec = summary.currentTurnTtftMs / 1000;
  }

  const ttftVal = ttftSec !== null ? (ttftSec < 10 ? ttftSec.toFixed(1) : ttftSec.toFixed(0)) : null;
  let ttftText;
  if (ttftVal === null) ttftText = itemMode === 'minimal' ? '--' : 'TTFT --';
  else if (itemMode === 'minimal') ttftText = `${ttftVal}s`;
  else if (itemMode === 'detail') ttftText = `TTFT ${ttftSec.toFixed(2)}s`;
  else ttftText = `TTFT ${ttftVal}s${ttftWaiting ? '…' : ''}`;

  // 2. Speed (tok/s): live stream estimate while actively streaming text, else exact measured speed.
  let speedVal = null;
  let isLiveEstimate = false;
  if (working && typeof liveTps === 'number' && Number.isFinite(liveTps)) {
    speedVal = liveTps;
    isLiveEstimate = true;
  } else if (speedMode === 'turn' && turn?.tps != null) speedVal = turn.tps;
  else if (speedMode === 'decode' && latest?.decodeTps != null) speedVal = latest.decodeTps;
  else if (latest?.tps != null) speedVal = latest.tps;

  let tpsText;
  if (speedVal === null) {
    tpsText = itemMode === 'minimal' ? (working ? '…' : '--') : (working ? '…' : '-- tok/s');
  } else if (isLiveEstimate || summary.genericEstimated) {
    const v = fmtSpeedVal(speedVal);
    tpsText = itemMode === 'minimal' ? `≈${v}` : itemMode === 'detail' ? `≈${v} t/s` : `≈${v} tok/s`;
  } else if (itemMode === 'minimal') tpsText = `${fmtSpeedVal(speedVal)}`;
  else if (itemMode === 'detail') {
    const tag = speedMode === 'turn' ? '均' : '精';
    tpsText = `${fmtSpeedVal(speedVal)} t/s (${tag})`;
  } else {
    tpsText = `${fmtSpeedVal(speedVal)} tok/s${working ? '…' : ''}`;
  }

  // 3. Cache pill: 'hit' | 'ttl' | 'rw'
  const latestHit = latest?.hit ?? null;
  const hitPct = latestHit !== null ? `${(latestHit * 100).toFixed(1)}%` : null;
  let cacheText;
  let cacheToneVal = 'neutral';
  if (cacheView === 'ttl') {
    const t = formatTtl(summary.lastCallTs, nowMs);
    cacheText = itemMode === 'minimal' ? (t.remSec === null ? '--' : t.remSec <= 0 ? '0s' : t.text.replace(/^TTL /, '')) : t.text;
    cacheToneVal = t.tone;
  } else if (cacheView === 'rw') {
    if (!latest) cacheText = itemMode === 'minimal' ? 'R--' : 'R-- W--';
    else cacheText = `R${fmtTokens(latest.cr)} W${fmtTokens(summary.lastCacheWrite ?? latest.cc ?? 0)}`;
    cacheToneVal = 'neutral';
  } else {
    if (hitPct === null) cacheText = itemMode === 'minimal' ? '--' : 'cache --';
    else if (itemMode === 'minimal') cacheText = `${(latestHit * 100).toFixed(0)}%`;
    else cacheText = `cache ${hitPct}`;
    cacheToneVal = cacheTone(latestHit);
  }

  const agoSec = summary.lastEventTs ? Math.max(0, Math.round((nowMs - summary.lastEventTs) / 1000)) : null;
  const updatedLabel = agoSec === null ? '--' : agoSec < 60 ? `${agoSec}s前` : `${Math.floor(agoSec / 60)}m前`;
  const ttftMsLabel = ttftSec !== null ? `${(ttftSec * 1000).toFixed(0)}ms` : '--';
  const ttlInfo = formatTtl(summary.lastCallTs, nowMs);
  const speedLabel = isLiveEstimate
    ? `实时≈${fmtSpeedVal(liveTps)} / 上次精确 ${fmtSpeedVal(latest?.tps)}`
    : `上次 ${fmtSpeedVal(latest?.tps)} / 回合 ${fmtSpeedVal(turn?.tps)}`;
  const turnHitLabel = turn?.hit != null ? fmtPct(turn.hit) : '--';
  const r5Label = recent5Hit != null ? fmtPct(recent5Hit) : '--';
  const tokLabel = summary.genericEstimated
    ? (summary.liveTps != null || latest ? `速度为字符速率估算` : '--')
    : (latest ? `out ${fmtTokens(latest.out)} R${fmtTokens(latest.cr)} W${fmtTokens(summary.lastCacheWrite ?? latest.cc ?? 0)}` : '--');
  const agentLabel = AGENT_TAG[summary.agentType] || String(summary.agentType || '').slice(0, 12);

  const speedTipLabel = summary.genericEstimated
    ? (speedVal != null ? `估算 ${fmtSpeedVal(speedVal)}` : '--')
    : speedLabel;

  const tooltipParts = [
    `Chat HUD [${agentLabel}]${summary.title ? ' \u00b7 ' + summary.title.slice(0, 16) : ''}`,
    `${shortModel(summary.model)}${summary.effort ? ' ' + summary.effort : ''}${working ? (ttftWaiting ? ' [\u7b49\u9996\u5b57]' : ' [\u751f\u6210\u4e2d]') : ''}`,
    `TTFT ${ttftMsLabel}`,
    `TPS ${speedTipLabel}`,
    summary.hideCache ? `\u65e0\u672c\u5730\u7cbe\u786e\u7f13\u5b58\u65e5\u5fd7` : `cache ${hitPct ?? '--'} / \u56de\u5408 ${turnHitLabel} / \u8fd15 ${r5Label}`,
    `${tokLabel} ${summary.hideCache ? '' : '\u00b7 ' + ttlInfo.text} \u00b7 ${updatedLabel}`,
  ];
  const tooltip = clampText(tooltipParts.join('  |  '), 256);

  return [
    { id: 'ttft', text: clampText(ttftText), tone: ttftTone(ttftSec), visible: true, tooltip },
    { id: 'tps', text: clampText(tpsText), tone: working ? 'accent' : 'neutral', visible: true, tooltip },
    summary.hideCache
      ? { id: 'cache', visible: false }
      : { id: 'cache', text: clampText(cacheText), tone: cacheToneVal, visible: true, tooltip },
  ];
}

export function hiddenHudItems() {
  return ['ttft', 'tps', 'cache'].map((id) => ({ id, visible: false }));
}
