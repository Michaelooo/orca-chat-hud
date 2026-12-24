import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonlTail } from '../src/jsonl.mjs';
import { buildHudView, formatTtl } from '../src/metrics.mjs';
import { KimiTracker, GrokTracker, findKimiWire, findGrokUpdates } from '../src/agent-trackers.mjs';
import { HudEngine } from '../src/engine.mjs';

function iso(ms) {
  return new Date(1700000000000 + ms).toISOString();
}

test('KimiTracker reads step.end official TTFT, stream duration and cache usage', () => {
  const tr = new KimiTracker();
  tr.ingest([
    { type: 'usage.record', model: 'kimi-code/k3.2-flash', usage: { inputOther: 1000, output: 800, inputCacheRead: 9000, inputCacheCreation: 0 }, time: 1700000001000 },
    {
      type: 'context.append_loop_event', time: 1700000005300,
      event: {
        type: 'step.end', finishReason: 'end_turn',
        usage: { inputOther: 1000, output: 800, inputCacheRead: 9000, inputCacheCreation: 0 },
        llmFirstTokenLatencyMs: 2000, llmStreamDurationMs: 4000,
      },
    },
  ]);
  const s = tr.computeSummary(null, false);
  assert.equal(s.agentType, 'kimi');
  assert.equal(s.latest.tps, 200); // 800 / 4s
  assert.equal(s.latest.ttftMs, 2000);
  assert.ok(Math.abs(s.latest.hit - 0.9) < 1e-9); // 9000 / (1000+9000)
  assert.equal(s.lastCallTs, 1700000005300);
});

test('GrokTracker computes exact API-duration TPS and cached/input hit from turn_completed and stream TTFT', () => {
  const tr = new GrokTracker();
  const baseUs = 1700000000000000;
  tr.ingest([
    { method: 'session/update', timestamp_us: baseUs, params: { _meta: { streamStartMs: 1700000000000, agentTimestampMs: 1700000000200 }, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } } } },
    { method: 'session/update', timestamp_us: baseUs + 5000000, params: { _meta: { streamStartMs: 1700000000000, agentTimestampMs: 1700000000500 }, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } } } },
    {
      method: '_x.ai/session/update', timestamp_us: baseUs + 8000000,
      params: {
        update: {
          sessionUpdate: 'turn_completed', stop_reason: 'end_turn',
          usage: { inputTokens: 10000, outputTokens: 1000, cachedReadTokens: 8000, cacheCreationTokens: 0, apiDurationMs: 5000, modelUsage: { 'grok-4.7-build': {} } },
        },
      },
    },
  ]);
  const s = tr.computeSummary(null, false);
  assert.equal(s.agentType, 'grok');
  assert.equal(s.latest.tps, 200); // 1000 / 5s apiDurationMs (tools excluded)
  assert.ok(Math.abs(s.latest.hit - 0.8) < 1e-9); // 8000 / 10000 (input includes cached)
  assert.equal(s.lastTtftMs, 200); // first chunk agentTimestampMs - streamStartMs
  assert.equal(s.model, 'grok-4.7-build');
});

test('TTL formatting boundaries', () => {
  const now = 1700000000000;
  assert.equal(formatTtl(null, now).text, 'TTL --');
  assert.equal(formatTtl(now - 10000, now).text, 'TTL 4m50s');
  assert.equal(formatTtl(now - 10000, now).tone, 'success');
  assert.equal(formatTtl(now - 240000, now).text, 'TTL 1m00s');
  assert.equal(formatTtl(now - 280000, now).text, 'TTL 20s');
  assert.equal(formatTtl(now - 280000, now).tone, 'danger');
  assert.equal(formatTtl(now - 310000, now).text, 'TTL 已过期');
});

test('buildHudView three pills (ttft, tps, cache) support all cache views and modes within limits', () => {
  const now = 1700000000000;
  const summary = {
    agentType: 'kimi', model: 'kimi-code/k3.2-flash', effort: 'high', working: false,
    currentTurnTtftMs: 1250, lastTtftMs: 1240, turnRequestedAt: now - 5000,
    latest: { tps: 145.2, out: 800, cr: 9000, cc: 0, hit: 0.9 },
    turn: { tps: 145, hit: 0.9 }, recent5Hit: 0.9,
    lastCallTs: now - 30000, lastCacheWrite: 0, lastEventTs: now - 2000,
  };
  for (const mode of ['standard', 'detail', 'minimal']) {
    for (const cv of ['hit', 'ttl', 'rw']) {
      const items = buildHudView(summary, mode, 'last', cv, now);
      assert.deepEqual(items.map((i) => i.id), ['ttft', 'tps', 'cache']);
      for (const i of items) {
        assert.ok(i.visible && i.text.length <= 64 && i.tooltip.length <= 256, `${i.id} lengths`);
        assert.ok(!/[\r\n]/.test(i.tooltip));
      }
    }
  }
  assert.equal(buildHudView(summary, 'standard', 'last', 'hit', now)[0].text, 'TTFT 1.2s');
  assert.equal(buildHudView(summary, 'standard', 'last', 'ttl', now)[2].text, 'TTL 4m30s');

  // Live waiting for first token shows live timer.
  const waitSummary = { ...summary, working: true, currentTurnTtftMs: null, turnRequestedAt: now - 7200 };
  const wItems = buildHudView(waitSummary, 'standard', 'last', 'hit', now);
  assert.equal(wItems[0].text, 'TTFT 7.2s…');
  assert.equal(wItems[0].tone, 'warning');
});

test('Real file smoke: Kimi wire.jsonl and Grok updates.jsonl via finders (skip if absent)', (t) => {
  // Discover first existing Kimi wire.jsonl directory id dynamically
  const kRoot = path.join(os.homedir(), '.kimi-code', 'sessions');
  let kimiOk = false;
  if (fs.existsSync(kRoot)) {
    outer: for (const wd of fs.readdirSync(kRoot)) {
      const wdDir = path.join(kRoot, wd);
      if (!fs.statSync(wdDir).isDirectory()) continue;
      for (const ses of fs.readdirSync(wdDir)) {
        const w = path.join(wdDir, ses, 'agents', 'main', 'wire.jsonl');
        if (!fs.existsSync(w)) continue;
        const kw = findKimiWire(ses);
        if (!kw) continue;
        const kt = new KimiTracker();
        kt.ingest(new JsonlTail(kw).read());
        const ks = kt.computeSummary();
        if (ks.latest && ks.latest.hit !== null) { kimiOk = true; break outer; }
      }
    }
  }
  if (!fs.existsSync(kRoot)) return t.skip('Kimi Code not installed on this machine');
  assert.ok(kimiOk, 'at least one real Kimi wire log parsed successfully');

  const gRoot = path.join(os.homedir(), '.grok', 'sessions');
  if (fs.existsSync(gRoot)) {
    let grokOk = false;
    for (const subEntry of fs.readdirSync(gRoot, { withFileTypes: true })) {
      if (!subEntry.isDirectory()) continue;
      const sub = subEntry.name;
      for (const idEntry of fs.readdirSync(path.join(gRoot, sub), { withFileTypes: true })) {
        if (!idEntry.isDirectory()) continue;
        const id = idEntry.name;
        const gu = findGrokUpdates(id);
        if (!gu || gu !== path.join(gRoot, sub, id, 'updates.jsonl')) continue;
        const gt = new GrokTracker();
        gt.ingest(new JsonlTail(gu).read());
        if (gt.computeSummary().latest) grokOk = true;
      }
    }
    assert.ok(grokOk, 'Grok logs present and parse cleanly');
  }
});

test('HudEngine handles unknown session gracefully when provider logs absent', async () => {
  const engine = new HudEngine();
  const mockLocator = {
    sessionPage: async () => ({ providerSession: { id: 'nonexistent-id-000' }, page: { working: false, items: [] } }),
    sessionMeta: async () => ({ model: 'x' }),
  };
  engine.locator = mockLocator;
  const res = await engine.computeForTarget({ orcaSessionId: 'missing-1', agent: 'claude', title: 'missing', state: 'done' });
  assert.equal(res.reason, 'log-not-found');
  assert.ok(res.patches.every((p) => p.text.includes('--') || p.text.includes('no log')));
});
