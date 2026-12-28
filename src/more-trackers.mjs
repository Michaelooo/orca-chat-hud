import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { JsonlTail } from './jsonl.mjs';

const MIN_DUR_MS = 500;

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function summaryFromList(list, agentType, working, modelHint, effortHint, lastAnyTs, extra = {}) {
  const latest = list[list.length - 1] || null;
  const recent5 = list.slice(-5);
  const recent5Hit = recent5.length
    ? recent5.reduce((a, s) => a + s.cr, 0) / Math.max(1, recent5.reduce((a, s) => a + s.inp, 0))
    : null;
  return {
    agentType,
    model: modelHint || latest?.model || null,
    effort: effortHint,
    working,
    context: null,
    latest: latest ? { ...latest } : null,
    turn: latest ? { tps: latest.tps, hit: latest.hit, out: latest.out } : null,
    recent5Hit,
    lastEventTs: lastAnyTs || null,
    ratioSamples: [],
    lastCallTs: latest?.endTs || null,
    lastCacheWrite: latest ? latest.cc : 0,
    lastTtftMs: latest ? latest.ttftMs : null,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// OpenCode SQLite (~/.local/share/opencode/opencode*.db or XDG_DATA_HOME/opencode)
// Token rule: tokens.input is fresh uncached input; cache.read/write separate;
// output = tokens.output + tokens.reasoning (per reference field semantics).
// Timing: time.created -> time.completed per assistant message (exact ms).
// Uses built-in node:sqlite read-only connection, scoped strictly by session_id.
// ---------------------------------------------------------------------------

export class OpenCodeTracker {
  constructor(agentTag = 'opencode') {
    this.agentTag = agentTag;
    this.rows = new Map(); // message id -> normalized step record
    this.lastAnyTs = 0;
  }

  ingestMessages(msgs) {
    for (const m of msgs) {
      if (!m || m.role !== 'assistant') continue;
      const u = m.tokens;
      const t = m.time || {};
      const created = num(t.created);
      const completed = num(t.completed);
      if (!u || created <= 0) continue;
      const inpFresh = Math.max(0, num(u.input));
      const cr = Math.max(0, num(u.cache?.read));
      const cc = Math.max(0, num(u.cache?.write));
      const out = Math.max(0, num(u.output)) + Math.max(0, num(u.reasoning));
      const inpTotal = inpFresh + cr + cc;
      if (inpTotal + out <= 0) continue;
      const done = completed > created;
      const durMs = done ? completed - created : 0;
      if (created > this.lastAnyTs) this.lastAnyTs = created;
      if (completed > this.lastAnyTs) this.lastAnyTs = completed;
      const key = m.id || `${created}:${out}`;
      this.rows.set(key, {
        key,
        ts: created,
        endTs: completed || created,
        out,
        inp: inpTotal,
        cr,
        cc,
        hit: inpTotal > 0 ? cr / inpTotal : null,
        durMs,
        tps: done && durMs >= MIN_DUR_MS && out > 0 ? out / (durMs / 1000) : null,
        decodeTps: null,
        ttftMs: null,
        model: m.modelID || m.model?.modelID || null,
      });
    }
    if (this.rows.size > 40) {
      const sorted = [...this.rows.values()].sort((a, b) => a.ts - b.ts);
      this.rows = new Map(sorted.slice(-40).map((r) => [r.key, r]));
    }
  }

  computeSummary(_ctx = null, working = false, modelHint = null, effortHint = null) {
    const list = [...this.rows.values()].sort((a, b) => a.ts - b.ts);
    return summaryFromList(list, this.agentTag, working, modelHint, effortHint, this.lastAnyTs);
  }
}

function openCodeDataRoot(homeDir = os.homedir()) {
  if (process.env.XDG_DATA_HOME) return path.join(process.env.XDG_DATA_HOME, 'opencode');
  return path.join(homeDir, '.local', 'share', 'opencode');
}

function findOpenCodeDb(homeDir = os.homedir()) {
  const root = openCodeDataRoot(homeDir);
  let files = [];
  try {
    files = fs.readdirSync(root);
  } catch {
    return null;
  }
  const dbs = files
    .filter((f) => /^opencode.*\.db$/i.test(f) && !f.endsWith('-wal') && !f.endsWith('-shm'))
    .map((f) => {
      const p = path.join(root, f);
      let m = 0;
      try { m = fs.statSync(p).mtimeMs; } catch { /* ignore */ }
      return { p, m };
    })
    .sort((a, b) => b.m - a.m);
  return dbs[0]?.p || null;
}

export function createOpenCodeSource(providerSessionId, agentTag = 'opencode', homeDir = os.homedir()) {
  const dbPath = findOpenCodeDb(homeDir);
  if (!dbPath || !providerSessionId) return null;
  const tracker = new OpenCodeTracker(agentTag);
  let lastSig = '';

  return {
    agentType: agentTag,
    providerId: providerSessionId,
    jsonlPath: dbPath,
    tracker,
    sampler: null,
    ingestTail() {
      // Quick stat guard so unchanged DB costs one fstat; always allow first load.
      let sig = '';
      try {
        const st = fs.statSync(dbPath);
        sig = `${st.size}:${Math.round(st.mtimeMs)}`;
      } catch {
        return;
      }
      // Also refresh while rows are still open (completed time may update) at most every 1.5s.
      const now = Date.now();
      if (sig === lastSig && tracker._lastQueryAt && now - tracker._lastQueryAt < 1500) return;
      tracker._lastQueryAt = now;
      lastSig = sig;

      let db;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const cols = db.prepare('PRAGMA table_info(message)').all().map((c) => c.name);
        const sidCol = cols.includes('session_id') ? 'session_id' : (cols.includes('sessionID') ? 'sessionID' : null);
        const dataCol = cols.includes('data') ? 'data' : null;
        const timeCol = cols.includes('time_created') ? 'time_created' : 'rowid';
        if (!sidCol || !dataCol) {
          db.close();
          return;
        }
        const rawRows = db
          .prepare(`SELECT id, ${dataCol} AS data FROM message WHERE ${sidCol} = ? ORDER BY ${timeCol} DESC LIMIT 40`)
          .all(providerSessionId);
        const parsed = [];
        for (const r of rawRows) {
          try {
            const d = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
            if (d && d.role === 'assistant') parsed.push({ ...d, id: d.id || r.id });
          } catch {
            // Ignore malformed row JSON.
          }
        }
        parsed.sort((a, b) => num(a.time?.created) - num(b.time?.created));
        tracker.ingestMessages(parsed);
        db.close();
      } catch {
        if (db) {
          try { db.close(); } catch { /* ignore */ }
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// pi / OMP JSONL (~/.omp/agent/sessions/**/*.jsonl and ~/.pi/agent/sessions/**/*.jsonl)
// Token rule: usage.input is fresh uncached; output includes reasoningTokens;
// cacheRead/cacheWrite separate (totalTokens == input+output+cacheRead+cacheWrite).
// Timing: message.timestamp (call start, epoch ms) -> entry.timestamp (flush time ISO).
// Provider id: Orca reports either the session id or the absolute path of the session JSONL file.
// ---------------------------------------------------------------------------

export class PiLikeTracker {
  constructor(agentTag = 'omp') {
    this.agentTag = agentTag;
    this.msgs = new Map(); // row id -> record
    this.lastAnyTs = 0;
  }

  ingestRows(records) {
    for (const d of records) {
      if (!d || d.type !== 'message') continue;
      const m = d.message;
      const u = m?.usage;
      if (!m || m.role !== 'assistant' || !u) continue;
      const startMs = typeof m.timestamp === 'number' ? m.timestamp : 0;
      const endMs = d.timestamp ? Date.parse(d.timestamp) : (startMs + num(m.durationMs));
      if (startMs <= 0) continue;
      if (startMs > this.lastAnyTs) this.lastAnyTs = startMs;
      if (endMs > this.lastAnyTs) this.lastAnyTs = endMs;
      const inpFresh = Math.max(0, num(u.input));
      const cr = Math.max(0, num(u.cacheRead));
      const cc = Math.max(0, num(u.cacheWrite));
      const out = Math.max(0, num(u.output));
      const inpTotal = inpFresh + cr + cc;
      if (inpTotal + out <= 0) continue;
      const durMs = endMs > startMs ? endMs - startMs : 0;
      const key = d.id ? String(d.id) : `${startMs}:${out}`;
      this.msgs.set(key, {
        key,
        ts: startMs,
        endTs: endMs,
        out,
        inp: inpTotal,
        cr,
        cc,
        hit: inpTotal > 0 ? cr / inpTotal : null,
        durMs,
        tps: durMs >= MIN_DUR_MS && out > 0 ? out / (durMs / 1000) : null,
        decodeTps: null,
        ttftMs: typeof m.ttft === 'number' ? m.ttft : null,
        model: m.model || d.model || null,
      });
    }
    if (this.msgs.size > 40) {
      const sorted = [...this.msgs.values()].sort((a, b) => a.ts - b.ts);
      this.msgs = new Map(sorted.slice(-40).map((s) => [s.key, s]));
    }
  }

  computeSummary(_ctx = null, working = false, modelHint = null, effortHint = null) {
    const list = [...this.msgs.values()].sort((a, b) => a.ts - b.ts);
    return summaryFromList(list, this.agentTag, working, modelHint, effortHint, this.lastAnyTs);
  }
}

function piLikeRoots(agentKey, homeDir = os.homedir()) {
  const roots = [];
  if (agentKey === 'omp') roots.push(path.join(homeDir, '.omp', 'agent', 'sessions'));
  if (agentKey === 'pi') roots.push(path.join(homeDir, '.pi', 'agent', 'sessions'));
  // Include sibling root as secondary fallback since some setups share storage.
  roots.push(path.join(homeDir, '.omp', 'agent', 'sessions'), path.join(homeDir, '.pi', 'agent', 'sessions'));
  return [...new Set(roots)];
}

function findPiLikeSessionFile(providerId, agentKey, homeDir = os.homedir()) {
  if (!providerId) return null;
  // Orca reports pi/OMP provider session ids as the absolute path of the session JSONL file,
  // so use it directly when it points at an existing file.
  if (path.isAbsolute(providerId)) {
    try {
      if (fs.statSync(providerId).isFile()) return providerId;
    } catch {
      // Path is gone (moved home, pruned session); fall back to matching by file name.
    }
  }
  const id = path.isAbsolute(providerId) ? path.basename(providerId, '.jsonl') : providerId;
  for (const root of piLikeRoots(agentKey, homeDir)) {
    if (!fs.existsSync(root)) continue;
    let dirs = [];
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirs) {
      const files = [];
      if (d.isDirectory()) {
        try {
          for (const f of fs.readdirSync(path.join(root, d.name))) if (f.endsWith('.jsonl')) files.push(path.join(root, d.name, f));
        } catch { /* ignore */ }
      } else if (d.name.endsWith('.jsonl')) {
        files.push(path.join(root, d.name));
      }
      for (const f of files) {
        const bn = path.basename(f, '.jsonl');
        if (bn === id || bn.endsWith(`_${id}`) || bn.includes(id)) return f;
      }
    }
  }
  return null;
}

export function createPiLikeSource(providerId, agentKey, homeDir = os.homedir()) {
  const file = findPiLikeSessionFile(providerId, agentKey, homeDir);
  if (!file) return null;
  const tracker = new PiLikeTracker(agentKey);
  const tail = new JsonlTail(file);
  return {
    agentType: agentKey,
    providerId,
    jsonlPath: file,
    tracker,
    tail,
    sampler: null,
    ingestTail() {
      tracker.ingestRows(tail.read());
    },
  };
}
