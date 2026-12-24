import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const MIN_DUR_MS = 500;
const MAX_FILE_BYTES = 16 * 1024 * 1024; // skip absurdly large files to protect memory
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Decompress concatenated multi-frame zstd buffers using built-in Node zlib (zero deps). */
export function decompressConcatenatedZstd(raw) {
  if (!raw || raw.length < 4) return null;
  const zstdSync = zlib.zstdDecompressSync;
  if (typeof zstdSync !== 'function') return null;

  const offsets = [];
  let idx = 0;
  while ((idx = raw.indexOf(ZSTD_MAGIC, idx)) !== -1) {
    offsets.push(idx);
    idx += 4;
  }
  if (!offsets.length) return null;
  if (offsets.length === 1 && offsets[0] === 0) {
    try {
      return zstdSync(raw);
    } catch {
      return null;
    }
  }

  const chunks = [];
  let i = 0;
  while (i < offsets.length) {
    const start = offsets[i];
    let decoded = null;
    for (let j = i + 1; j <= offsets.length; j++) {
      const end = j < offsets.length ? offsets[j] : raw.length;
      try {
        decoded = zstdSync(raw.subarray(start, end));
        i = j;
        break;
      } catch {
        // Magic sequence inside payload; extend to next magic boundary.
      }
    }
    if (decoded) chunks.push(decoded);
    else i++;
  }
  return chunks.length ? Buffer.concat(chunks) : null;
}

// ---------------------------------------------------------------------------
// DSH (DeepSeek Harness) session.vN.jsonl[.zstd]
// Token rule: inputTokens is fresh uncached input; cacheReadTokens is cache read;
// totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens.
// One assistant/message per (turn, step) carries precise usage; step/start gives call start.
// Idempotent per-step map so full re-decompression never double-counts.
// ---------------------------------------------------------------------------

export class DshTracker {
  constructor() {
    this.startByKey = new Map(); // `${turn}:${step}` -> startMs
    this.steps = new Map(); // `${turn}:${step}` -> aggregated step record
    this.lastAnyTs = 0;
  }

  ingestDshText(text) {
    const startMap = new Map();
    const stepMap = new Map();

    for (const line of text.split('\n')) {
      if (!line || line[0] !== '{') continue;
      let d;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      const time = num(d.time);
      if (time > this.lastAnyTs) this.lastAnyTs = time;
      if (d.type === 'step/start' && d.data && d.data.turn !== undefined && d.data.step !== undefined) {
        startMap.set(`${d.data.turn}:${d.data.step}`, time);
      } else if (d.type === 'assistant/message' && d.data?.usage && d.data.turn !== undefined && d.data.step !== undefined) {
        const u = d.data.usage;
        const inpFresh = num(u.inputTokens);
        const cr = num(u.cacheReadTokens);
        const cc = num(u.cacheWriteTokens);
        const out = num(u.outputTokens);
        const tot = inpFresh + cr + cc;
        if (tot + out <= 0) continue;
        const key = `${d.data.turn}:${d.data.step}`;
        stepMap.set(key, {
          key, ts: time, startTs: startMap.get(key) || time, out,
          inp: inpFresh + cr + cc, // total prompt tokens (for consistency)
          cr, cc,
          hit: tot > 0 ? cr / tot : null,
          model: d.data.message?.source?.model || d.data.model || d.model || null,
        });
      }
    }

    // Merge with persisted startMap so incremental boundary start times survive re-ingest.
    for (const [k, v] of startMap) this.startByKey.set(k, v);
    const merged = [];
    for (const [k, s] of stepMap) {
      const st = this.startByKey.get(k);
      const startTs = st && st <= s.ts ? st : s.startTs;
      const durMs = s.ts - startTs;
      merged.push({
        ...s,
        startTs,
        endTs: s.ts,
        durMs,
        tps: durMs >= MIN_DUR_MS && s.out > 0 ? s.out / (durMs / 1000) : null,
        decodeTps: null,
        ttftMs: null,
        coarse: false,
      });
    }
    merged.sort((a, b) => a.ts - b.ts);
    this.steps = new Map(merged.slice(-40).map((s) => [s.key, s]));
    this.startByKey = new Map([...this.startByKey.entries()].slice(-200));
  }

  computeSummary(_ctx = null, working = false, modelHint = null, effortHint = null) {
    const list = [...this.steps.values()].sort((a, b) => a.ts - b.ts);
    const latest = list[list.length - 1] || null;
    const recent5 = list.slice(-5);
    const recent5Hit = recent5.length
      ? recent5.reduce((a, s) => a + s.cr, 0) / Math.max(1, recent5.reduce((a, s) => a + s.inp, 0))
      : null;
    return {
      agentType: 'dsh',
      model: modelHint || latest?.model || null,
      effort: effortHint,
      working,
      context: null,
      latest: latest ? { ...latest } : null,
      turn: latest ? { tps: latest.tps, hit: latest.hit, out: latest.out } : null,
      recent5Hit,
      lastEventTs: this.lastAnyTs || null,
      ratioSamples: [],
      lastCallTs: latest?.endTs || null,
      lastCacheWrite: latest ? latest.cc : 0,
      lastTtftMs: null,
    };
  }
}

function dshRoots(homeDir = os.homedir()) {
  const roots = [];
  if (process.env.DSH_SESSIONS_DIR) roots.push(process.env.DSH_SESSIONS_DIR);
  if (process.env.DSH_HOME) roots.push(path.join(process.env.DSH_HOME, 'sessions'));
  roots.push(path.join(homeDir, '.dsh', 'sessions'));
  return roots;
}

function findDshSessionDir(providerId, homeDir = os.homedir()) {
  const names = providerId.startsWith('session-') ? [providerId] : [`session-${providerId}`, providerId];
  for (const root of dshRoots(homeDir)) {
    let wds = [];
    try {
      wds = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const wd of wds) {
      if (!wd.isDirectory()) continue;
      for (const name of names) {
        const p = path.join(root, wd.name, name);
        try {
          if (fs.statSync(p).isDirectory()) return p;
        } catch {
          // Continue.
        }
      }
    }
  }
  return null;
}

function findDshBestLogInDir(dir) {
  let files = [];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return null;
  }
  let best = null;
  for (const f of files) {
    const m = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/i.exec(f);
    if (!m) continue;
    const version = m[1] ? Number(m[1]) : 0;
    const compressed = Boolean(m[2]);
    if (!best || version > best.version || (version === best.version && compressed)) {
      best = { file: path.join(dir, f), version, compressed };
    }
  }
  return best ? best.file : null;
}

/**
 * DSH source adapter (custom read cycle due to whole-file zstd decompression).
 * Caches by file mtime/size so unchanged logs cost only one statSync per poll.
 */
export function createDshSource(providerId, homeDir = os.homedir()) {
  const dir = findDshSessionDir(providerId, homeDir);
  const initialFile = dir ? findDshBestLogInDir(dir) : null;
  if (!initialFile) return null;
  const tracker = new DshTracker();
  let lastSig = '';
  let lastCheckAt = 0;

  return {
    agentType: 'dsh',
    providerId,
    jsonlPath: initialFile,
    tracker,
    sampler: null,
    ingestTail() {
      const now = Date.now();
      if (now - lastCheckAt < 1200) return; // throttle decompression at most once per 1.2s
      lastCheckAt = now;
      let file = findDshBestLogInDir(dir) || initialFile;
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        return;
      }
      if (!st.isFile() || st.size <= 0 || st.size > MAX_FILE_BYTES) return;
      const sig = `${file}:${st.size}:${Math.round(st.mtimeMs)}`;
      if (sig === lastSig) return;
      try {
        const raw = fs.readFileSync(file);
        const buf = file.toLowerCase().endsWith('.zstd') ? decompressConcatenatedZstd(raw) : raw;
        if (buf) {
          tracker.ingestDshText(buf.toString('utf8'));
          lastSig = sig;
        }
      } catch {
        // Keep last known metrics on transient read/decompress errors.
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Gemini CLI ~/.gemini/tmp/<project>/chats/session-*.{json,jsonl}
// Token rule: tokens.input includes cached; thoughts is separate and added to output.
// Hit rate = cached / input. File lookup indexes internal sessionId via header scan.
// ---------------------------------------------------------------------------

const geminiIdIndex = { map: new Map(), builtAt: 0 };

function readSessionIdFromGeminiFile(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(4096);
      const n = fs.readSync(fd, buf, 0, 4096, 0);
      const head = buf.subarray(0, n).toString('utf8');
      const m = /"sessionId"\s*:\s*"([^"]+)"/.exec(head);
      if (m) return m[1];
      // Fallback for .jsonl where first line is a user message without sessionId: search slightly more
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  return null;
}

export function findGeminiChatFile(sessionId, homeDir = os.homedir()) {
  if (!sessionId) return null;
  const now = Date.now();
  if (now - geminiIdIndex.builtAt < 15000 && geminiIdIndex.map.has(sessionId)) {
    const p = geminiIdIndex.map.get(sessionId);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // Rebuild below.
    }
  }

  const root = path.join(homeDir, '.gemini', 'tmp');
  let projs = [];
  try {
    projs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }

  const freshMap = new Map();
  for (const pr of projs) {
    if (!pr.isDirectory()) continue;
    const chatsDir = path.join(root, pr.name, 'chats');
    let files = [];
    try {
      files = fs.readdirSync(chatsDir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!/^session-.*\.(json|jsonl)$/i.test(f)) continue;
      const full = path.join(chatsDir, f);
      const sid = readSessionIdFromGeminiFile(full) || f.replace(/\.(json|jsonl)$/i, '');
      if (sid) freshMap.set(sid, full);
    }
  }
  geminiIdIndex.map = freshMap;
  geminiIdIndex.builtAt = now;
  return freshMap.get(sessionId) || null;
}

export class GeminiTracker {
  constructor() {
    this.msgs = new Map(); // message id or index -> { key, ts, out, inp, cr, cc, hit, durMs, tps, model }
    this.lastAnyTs = 0;
  }

  ingestGeminiMessages(messages, startTimeMs = 0) {
    const outList = [];
    let prevTs = startTimeMs || 0;
    messages.forEach((m, idx) => {
      if (!m || typeof m !== 'object') return;
      const ts = m.timestamp ? Date.parse(m.timestamp) : 0;
      const effTs = ts || prevTs;
      if (effTs > this.lastAnyTs) this.lastAnyTs = effTs;
      const mType = String(m.type || m.role || '');

      const tokens = m.tokens || m.usageMetadata || m.message?.usageMetadata;
      if (mType !== 'user' && tokens && typeof tokens === 'object') {
        const rawInput = Math.max(0, num(tokens.input ?? tokens.promptTokenCount));
        const cr = Math.max(0, num(tokens.cached ?? tokens.cachedContentTokenCount));
        const cc = Math.max(0, num(tokens.cacheCreation ?? 0));
        const out = Math.max(0, num(tokens.output ?? tokens.candidatesTokenCount)) + Math.max(0, num(tokens.thoughts ?? tokens.thoughtsTokenCount));
        if (rawInput + out > 0) {
          const durMs = prevTs && effTs > prevTs && effTs - prevTs < 180000 ? effTs - prevTs : 0;
          outList.push({
            key: m.id ? String(m.id) : `i:${idx}:${effTs}`,
            ts: effTs,
            endTs: effTs,
            out,
            inp: rawInput,
            cr,
            cc,
            hit: rawInput > 0 ? cr / rawInput : null,
            durMs,
            tps: durMs >= MIN_DUR_MS && out > 0 ? out / (durMs / 1000) : null,
            decodeTps: null,
            ttftMs: null,
            model: m.model || m.message?.model || null,
            coarse: false,
          });
        }
      }
      if (effTs) prevTs = effTs;
    });

    for (const item of outList) this.msgs.set(item.key, item);
    if (this.msgs.size > 40) {
      const sorted = [...this.msgs.values()].sort((a, b) => a.ts - b.ts);
      this.msgs = new Map(sorted.slice(-40).map((s) => [s.key, s]));
    }
  }

  computeSummary(_ctx = null, working = false, modelHint = null, effortHint = null) {
    const list = [...this.msgs.values()].sort((a, b) => a.ts - b.ts);
    const latest = list[list.length - 1] || null;
    const recent5 = list.slice(-5);
    const recent5Hit = recent5.length
      ? recent5.reduce((a, s) => a + s.cr, 0) / Math.max(1, recent5.reduce((a, s) => a + s.inp, 0))
      : null;
    return {
      agentType: 'gemini',
      model: modelHint || latest?.model || null,
      effort: effortHint,
      working,
      context: null,
      latest: latest ? { ...latest } : null,
      turn: latest ? { tps: latest.tps, hit: latest.hit, out: latest.out } : null,
      recent5Hit,
      lastEventTs: this.lastAnyTs || null,
      ratioSamples: [],
      lastCallTs: latest?.endTs || null,
      lastCacheWrite: latest ? latest.cc : 0,
      lastTtftMs: null,
    };
  }
}

export function createGeminiSource(sessionId, homeDir = os.homedir()) {
  const file = findGeminiChatFile(sessionId, homeDir);
  if (!file) return null;
  const tracker = new GeminiTracker();
  let lastSig = '';
  const isJsonl = file.endsWith('.jsonl');

  return {
    agentType: 'gemini',
    providerId: sessionId,
    jsonlPath: file,
    tracker,
    sampler: null,
    ingestTail() {
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        return;
      }
      if (!st.isFile() || st.size <= 0 || st.size > MAX_FILE_BYTES) return;
      const sig = `${st.size}:${Math.round(st.mtimeMs)}`;
      if (sig === lastSig) return;
      try {
        const raw = fs.readFileSync(file, 'utf8');
        if (isJsonl) {
          const msgs = [];
          let startMs = 0;
          for (const line of raw.split('\n')) {
            if (!line.trim()) continue;
            try {
              const d = JSON.parse(line);
              if (d && typeof d === 'object') msgs.push(d);
            } catch {
              // Skip partial line.
            }
          }
          tracker.ingestGeminiMessages(msgs, startMs);
        } else {
          const doc = JSON.parse(raw);
          const startMs = doc.startTime ? Date.parse(doc.startTime) : 0;
          if (Array.isArray(doc.messages)) tracker.ingestGeminiMessages(doc.messages, startMs);
        }
        lastSig = sig;
      } catch {
        // Keep previous state on partial JSON write.
      }
    },
  };
}

/** Generic fallback summary for chat agents without a local precise log adapter. */
export function buildGenericSummary(agentType, working, meta, liveTps, lastLiveTps, ttftMs) {
  const summary = {
    agentType,
    model: meta?.model || null,
    effort: meta?.effort || null,
    working,
    context: null,
    latest: lastLiveTps != null
      ? { tps: lastLiveTps, out: 0, cr: 0, cc: 0, hit: null, ttftMs }
      : null,
    turn: null,
    recent5Hit: null,
    liveTps,
    genericEstimated: true, // tps values are character-rate estimates
    hideCache: true,        // no precise local cache log -> hide cache pill honestly
    lastCallTs: null,
    lastCacheWrite: 0,
    lastTtftMs: ttftMs,
    lastEventTs: Date.now(),
  };
  return summary;
}
