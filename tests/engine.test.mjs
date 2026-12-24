import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HudEngine } from '../src/engine.mjs';

// Discover real sessions dynamically so tests pass on any machine (skipping agents not installed).
function collectCandidates() {
  const home = os.homedir();
  const candidates = [];

  const claudeProjects = path.join(home, '.claude', 'projects');
  if (fs.existsSync(claudeProjects)) {
    const dirs = fs.readdirSync(claudeProjects).sort().reverse();
    for (const d of dirs.slice(0, 6)) {
      const dir = path.join(claudeProjects, d);
      if (!fs.statSync(dir).isDirectory()) continue;
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.m - a.m).slice(0, 4);
      for (const f of files) {
        const id = f.f.replace(/\.jsonl$/, '');
        candidates.push({ label: `Claude (${id.slice(0, 8)})`, agent: 'claude', providerId: id, key: `claude:${id}` });
      }
    }
  }

  const codexRoot = path.join(home, '.codex', 'sessions');
  if (fs.existsSync(codexRoot)) {
    const stack = [codexRoot];
    const files = [];
    while (stack.length) {
      const cur = stack.pop();
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const p = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.name.endsWith('.jsonl')) files.push({ name: e.name, m: fs.statSync(p).mtimeMs });
      }
    }
    files.sort((a, b) => b.m - a.m);
    for (const f of files.slice(0, 5)) {
      const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(f.name);
      if (m) candidates.push({ label: `Codex (${m[1].slice(0, 8)})`, agent: 'codex', providerId: m[1], key: `codex:${m[1]}` });
    }
  }
  return candidates;
}

test('HudEngine computes valid precise summaries for locally present Claude/Codex transcripts', async (t) => {
  const candidates = collectCandidates();
  if (candidates.length === 0) return t.skip('No local Claude/Codex transcripts present');

  const engine = new HudEngine();
  const seenAgents = new Set();
  for (const target of candidates) {
    const res = await engine.computeForTarget(
      { orcaSessionId: target.providerId, agent: target.agent, title: target.label, state: 'done' },
      { itemMode: 'standard', cacheView: 'hit', pageRes: { providerSession: { id: target.providerId }, page: { working: false, items: [] } } },
    );
    if (res.reason === 'ok' && res.summary.latest && res.summary.latest.hit !== null) {
      seenAgents.add(target.agent);
      assert.deepEqual(res.patches.map((p) => p.id), ['ttft', 'tps', 'cache']);
      for (const p of res.patches) assert.ok(p.visible && p.text.length <= 64);
    }
  }
  assert.ok(seenAgents.size >= 1, 'at least one local Claude or Codex log produced precise metrics');
});

test('HudEngine returns null patches (hide) for null target', async () => {
  const engine = new HudEngine();
  const res = await engine.computeForTarget(null);
  assert.equal(res.patches, null);
});
