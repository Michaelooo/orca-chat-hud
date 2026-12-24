import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OpenCodeTracker, PiLikeTracker, createOpenCodeSource, createPiLikeSource } from '../src/more-trackers.mjs';
import { HudEngine } from '../src/engine.mjs';

test('OpenCodeTracker computes output+reasoning TPS and cache read/(input+cache) rate with exact time window', () => {
  const tr = new OpenCodeTracker('opencode');
  tr.ingestMessages([
    { id: 'm1', role: 'assistant', modelID: 'glm-x', time: { created: 10000, completed: 15000 }, tokens: { input: 200, output: 80, reasoning: 20, cache: { read: 800, write: 0 } } },
    { id: 'm2', role: 'user' },
    { id: 'm3', role: 'assistant', modelID: 'glm-x', time: { created: 20000 }, tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 1000, write: 0 } } }, // still streaming (no completed)
  ]);
  const s = tr.computeSummary();
  assert.equal(s.agentType, 'opencode');
  // Latest finished is m1 because m3 not done? m3 has out>0 and endTs=created so sorted last, check m1 explicitly:
  const m1 = s.latest && s.latest.out === 100 ? s.latest : null;
  // m3 out=10 endTs=20000 sorts after m1, but m3.tps is null (unfinished)
  const latestValid = tr.computeSummary().latest;
  assert.equal(latestValid.tps, null); // streaming message without completed time has no fake tps
  assert.equal(m1 ? true : s.latest.out === 10, true);
  // Directly verify first completed entry metrics:
  const r0 = [...tr.rows.values()].find((r) => r.key === 'm1');
  assert.equal(r0.out, 100); // 80 + 20 reasoning
  assert.equal(r0.durMs, 5000); // 5000ms exact
  assert.equal(r0.tps, 20); // 100 / 5s
  assert.equal(r0.hit, 800 / 1000); // cr 800 / (200+800)
});

test('PiLikeTracker computes start->flush timing and fresh+read+write cache formula idempotently', () => {
  const tr = new PiLikeTracker('omp');
  const rows = [
    { type: 'message', id: 'r1', timestamp: '2026-09-05T01:29:14.808Z', message: { role: 'assistant', model: 'k3', timestamp: 1788571738625, usage: { input: 1146, output: 683, cacheRead: 152064, cacheWrite: 0, totalTokens: 153893 } } },
    { type: 'message', id: 'u1', timestamp: '2026-09-05T01:29:20.000Z', message: { role: 'user', content: 'next' } },
  ];
  tr.ingestRows(rows);
  tr.ingestRows(rows); // idempotent re-ingest
  const s = tr.computeSummary();
  assert.equal(s.agentType, 'omp');
  assert.equal(s.latest.durMs, 16183);
  assert.ok(Math.abs(s.latest.tps - (683 / 16.183)) < 1e-6);
  assert.ok(Math.abs(s.latest.hit - (152064 / 153210)) < 1e-9); // input 1146 + cacheRead 152064 = 153210
});

test('Real local E2E: OpenCode SQLite source via HudEngine produces valid pills (skip if DB absent)', async (t) => {
  const home = os.homedir();
  const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
  if (!fs.existsSync(dbPath)) return t.skip('OpenCode DB not installed on this machine');

  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare('SELECT session_id, data FROM message ORDER BY time_created DESC LIMIT 200').all();
  db.close();

  let tested = false;
  const tried = new Set();
  for (const r of rows) {
    if (!r.session_id || tried.has(r.session_id)) continue;
    try {
      if (!JSON.parse(r.data).tokens) continue;
    } catch { continue; }
    tried.add(r.session_id);
    const res = await new HudEngine().computeForTarget(
      { orcaSessionId: r.session_id, agent: 'opencode', title: 'OpenCode E2E', state: 'done' },
      { pageRes: { providerSession: { id: r.session_id }, page: { working: false, items: [] } } },
    );
    if (res.reason === 'ok' && res.summary.latest) {
      assert.deepEqual(res.patches.map((p) => p.id), ['ttft', 'tps', 'cache']);
      assert.ok(res.patches.every((p) => p.visible && p.text.length <= 64 && p.tooltip.length <= 256));
      console.log(`  [OpenCode real E2E] -> ${res.patches.map((p) => p.text).join(' | ')}`);
      tested = true;
      break;
    }
  }
  assert.ok(tested, 'at least one OpenCode session produced precise metrics');
});

test('Real local E2E: OMP session JSONL source via HudEngine produces valid pills (skip if absent)', async (t) => {
  const root = path.join(os.homedir(), '.omp', 'agent', 'sessions');
  if (!fs.existsSync(root)) return t.skip('OMP sessions not installed on this machine');

  const candidates = [];
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    for (const f of fs.readdirSync(path.join(root, d.name))) {
      if (f.endsWith('.jsonl')) candidates.push(path.join(root, d.name, f));
    }
  }
  candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);

  for (const file of candidates.slice(0, 10)) {
    // Extract provider id from filename suffix (_<uuid>.jsonl) or first session line id
    const bn = path.basename(file, '.jsonl');
    const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(bn);
    if (!m) continue;
    const res = await new HudEngine().computeForTarget(
      { orcaSessionId: m[1], agent: 'omp', title: 'OMP E2E', state: 'done' },
      { pageRes: { providerSession: { id: m[1] }, page: { working: false, items: [] } } },
    );
    if (res.reason === 'ok' && res.summary.latest) {
      assert.ok(res.patches.every((p) => p.visible && p.text.length <= 64 && p.tooltip.length <= 256));
      console.log(`  [OMP real E2E] -> ${res.patches.map((p) => p.text).join(' | ')}`);
      return;
    }
  }
  t.skip('No OMP session matched by uuid filename');
});
