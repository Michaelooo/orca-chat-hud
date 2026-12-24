import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DshTracker, decompressConcatenatedZstd, GeminiTracker } from '../src/extra-trackers.mjs';
import { HudEngine } from '../src/engine.mjs';

test('decompressConcatenatedZstd handles multi-frame concatenated buffers', () => {
  const f1 = zlib.zstdCompressSync(Buffer.from('{"a":1}\n', 'utf8'));
  const f2 = zlib.zstdCompressSync(Buffer.from('{"b":2}\n', 'utf8'));
  const joined = Buffer.concat([f1, f2]);
  const out = decompressConcatenatedZstd(joined).toString('utf8');
  assert.equal(out, '{"a":1}\n{"b":2}\n');
});

test('DshTracker parses turn/step keyed steps without double counting across re-ingest', () => {
  const text = [
    JSON.stringify({ type: 'step/start', time: 1000, data: { turn: 1, step: 1 } }),
    JSON.stringify({ type: 'assistant/message', time: 5000, data: { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 200, totalTokens: 1300, cacheReadTokens: 1000 }, message: { source: { model: 'deepseek-x' } } } }),
    JSON.stringify({ type: 'step/start', time: 55000, data: { turn: 1, step: 2 } }), // 50s tool gap before next step start!
    JSON.stringify({ type: 'assistant/message', time: 57500, data: { turn: 1, step: 2, usage: { inputTokens: 50, outputTokens: 100, totalTokens: 1250, cacheReadTokens: 1100 }, message: { source: { model: 'deepseek-x' } } } }),
  ].join('\n') + '\n';

  const tr = new DshTracker();
  tr.ingestDshText(text);
  tr.ingestDshText(text); // ingest twice on re-read must remain idempotent
  const s = tr.computeSummary();
  assert.equal(s.agentType, 'dsh');
  assert.equal(s.latest.durMs, 2500); // 57500 - step/start 55000 (excludes 50s tool gap)
  assert.equal(s.latest.tps, 40); // 100 / 2.5s
  assert.ok(Math.abs(s.latest.hit - 1100 / 1150) < 1e-9); // cr / (inputOther 50 + cacheRead 1100)
  assert.equal(s.model, 'deepseek-x');
});

test('GeminiTracker maps inclusive input cache and thoughts-added output correctly', () => {
  const tr = new GeminiTracker();
  tr.ingestGeminiMessages([
    { type: 'user', timestamp: '2026-03-19T07:29:40.000Z' },
    { type: 'gemini', timestamp: '2026-03-19T07:29:44.000Z', model: 'gemini-x', tokens: { input: 1000, cached: 800, output: 100, thoughts: 50 } },
  ]);
  const s = tr.computeSummary();
  assert.equal(s.agentType, 'gemini');
  assert.equal(s.latest.out, 150); // output 100 + thoughts 50
  assert.equal(s.latest.durMs, 4000); // user msg 40.000 -> gemini 44.000 = 4s
  assert.equal(s.latest.tps, 37.5); // 150 / 4s
  assert.equal(s.latest.hit, 0.8); // cached 800 / rawInput 1000 (input includes cached)
});

test('Generic fallback summary hides cache pill and shows TTFT and estimated speed for any chat agent', async () => {
  const engine = new HudEngine();
  // Mock locator methods for an arbitrary agent (e.g. cursor or gemini without local file match):
  const mockLocator = {
    sessionPage: async () => ({
      providerSession: { id: 'abc-123' },
      page: { working: false, latestTurn: { itemId: 't1', turn: { state: 'completed', requestedAt: 1000, startedAt: 2200 } }, items: [] },
    }),
    sessionMeta: async () => ({ model: 'some-model', effort: null }),
  };
  engine.locator = mockLocator;
  const res = await engine.computeForTarget({ orcaSessionId: 'u1', agent: 'some-other-agent', title: 'Other', state: 'done' });
  assert.equal(res.reason, 'generic');
  const ttft = res.patches.find((p) => p.id === 'ttft');
  const tps = res.patches.find((p) => p.id === 'tps');
  const cache = res.patches.find((p) => p.id === 'cache');
  assert.ok(ttft.visible && ttft.text.includes('TTFT'));
  assert.ok(tps.visible);
  assert.equal(cache.visible, false); // cache hidden when no precise local log
});

test('Real DSH local zstd log smoke via source adapter (skip if absent)', async (t) => {
  const { createDshSource } = await import('../src/extra-trackers.mjs');
  // Find any real DSH session dir with a non-empty log dynamically
  let src = null;
  const dRoot = path.join(os.homedir(), '.dsh', 'sessions');
  if (fs.existsSync(dRoot)) {
    outer: for (const wd of fs.readdirSync(dRoot)) {
      const wdDir = path.join(dRoot, wd);
      if (!fs.statSync(wdDir).isDirectory()) continue;
      for (const sub of fs.readdirSync(wdDir)) {
        const candidate = createDshSource(sub);
        if (!candidate) continue;
        candidate.ingestTail();
        if (candidate.tracker.computeSummary().latest) { src = candidate; break outer; }
      }
    }
  }
  if (!src) return t.skip('DSH not installed or no non-empty DSH logs on this machine');
  src.ingestTail();
  const s = src.tracker.computeSummary();
  assert.ok(s.latest && s.latest.hit > 0.5 && s.latest.hit <= 1, `dsh hit: ${s.latest?.hit}`);
  assert.ok(s.latest.tps !== null && s.latest.tps > 5, `dsh tps: ${s.latest?.tps}`);
  console.log(`  [DSH real log] -> tps=${s.latest.tps.toFixed(1)} hit=${(s.latest.hit * 100).toFixed(1)}% model=${s.latest.model}`);

  const gsrc = (await import('../src/extra-trackers.mjs')).createGeminiSource;
  // Find any real gemini sessionId via finder index: read one known file's sessionId
  // Find a real Gemini chat file that actually contains a model reply with tokens.
  const walkJson = (dir) => {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...walkJson(p));
      else if (e.name.endsWith('.json')) out.push(p);
    }
    return out;
  };
  const files = walkJson(path.join(os.homedir(), '.gemini', 'tmp'));
  let tested = false;
  for (const f of files) {
    try {
      const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
      const hasGem = (doc.messages || []).some((m) => (m.type === 'gemini' || m.role === 'model') && m.tokens);
      if (!hasGem || !doc.sessionId) continue;
      const gemSrc = gsrc(doc.sessionId);
      assert.ok(gemSrc && gemSrc.jsonlPath === f, 'findGeminiChatFile locates exact file by internal sessionId');
      gemSrc.ingestTail();
      const gs = gemSrc.tracker.computeSummary();
      assert.ok(gs.latest && gs.latest.hit !== null, 'gemini real log parses tokens');
      console.log(`  [Gemini real log] -> hit=${(gs.latest.hit * 100).toFixed(1)}% out=${gs.latest.out} tps=${gs.latest.tps ? gs.latest.tps.toFixed(1) : '--'}`);
      tested = true;
      break;
    } catch {
      continue;
    }
  }
  if (!tested && !fs.existsSync(path.join(os.homedir(), '.gemini', 'tmp'))) { /* skip silently */ } else { assert.ok(tested || !fs.existsSync(path.join(os.homedir(), '.gemini', 'tmp')), 'gemini check'); }
});
