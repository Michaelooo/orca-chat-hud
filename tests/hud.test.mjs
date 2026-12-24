import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonlTail, findClaudeJsonl } from '../src/jsonl.mjs';
import { SessionTracker, buildHudView } from '../src/metrics.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-chat-hud-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ts(ms) {
  return new Date(1700000000000 + ms).toISOString();
}

test('JsonlTail handles partial trailing lines and incremental appends', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 's.jsonl');
  const l1 = JSON.stringify({ n: 1 });
  const l2 = JSON.stringify({ n: 2 });

  fs.writeFileSync(file, l1 + '\n' + l2.slice(0, 5));
  const tail = new JsonlTail(file);
  assert.deepEqual(tail.read().map((d) => d.n), [1]);

  // Still no complete second line.
  assert.deepEqual(tail.read(), []);

  // Finish line 2 and add line 3 in two chunks.
  fs.appendFileSync(file, l2.slice(5) + '\n' + JSON.stringify({ n: 3 }).slice(0, 4));
  assert.deepEqual(tail.read().map((d) => d.n), [2]);

  fs.appendFileSync(file, JSON.stringify({ n: 3 }).slice(4) + '\n');
  assert.deepEqual(tail.read().map((d) => d.n), [3]);
});

test('JsonlTail resets on truncation and skips first partial line on cold tail start', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 's.jsonl');
  const rows = [1, 2, 3, 4].map((n) => JSON.stringify({ n, pad: 'x'.repeat(30) })).join('\n') + '\n';
  fs.writeFileSync(file, rows);

  const cold = new JsonlTail(file, { initialBytes: 55 });
  const got = cold.read();
  assert.ok(got.length >= 1 && got.length <= 2, `expected tail records, got ${got.length}`);
  assert.ok(got.every((d) => d.pad.length === 30), 'no partial JSON row parsed');

  // Truncate file to smaller content.
  fs.writeFileSync(file, JSON.stringify({ n: 99 }) + '\n');
  assert.deepEqual(cold.read().map((d) => d.n), [99]);
});

test('findClaudeJsonl locates by sessionId without requiring cwd slug', (t) => {
  const dir = tmpDir(t);
  const fakeHome = path.join(dir, 'home');
  const projDir = path.join(fakeHome, '.claude', 'projects', '-some-weird--slug');
  fs.mkdirSync(projDir, { recursive: true });
  const sid = '11111111-2222-3333-4444-555555555555';
  fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), '{}\n');
  const found = findClaudeJsonl(sid, '/unrelated/path', fakeHome);
  assert.equal(found, path.join(projDir, `${sid}.jsonl`));
});

test('SessionTracker computes per-request TPS, turn-weighted TPS excluding tool gaps, and cache hit', () => {
  const tr = new SessionTracker();
  tr.ingest([
    { type: 'user', timestamp: ts(0), message: { content: 'hello' } },
    { type: 'api-request', id: 'r1', timestamp: ts(1000), params: { model: 'test-model' } },
    // Streamed blocks: early chunks report output 0, final reports 100.
    { type: 'assistant', requestRef: 'r1', timestamp: ts(3000), thinkingDurationMs: 1500, message: { id: 'm1', usage: { output_tokens: 0, input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90 } } },
    { type: 'assistant', requestRef: 'r1', timestamp: ts(6000), message: { id: 'm1', stop_reason: 'tool_use', usage: { output_tokens: 100, input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90 } } },
  ]);

  let s = tr.computeSummary(null, true, null, null);
  assert.equal(s.latest.tps, 20); // 100 out / 5s API dur (not 3s block span)
  assert.equal(s.latest.ttftMs, 500); // (3000 - 1500) - 1000
  assert.equal(s.latest.hit, 0.9); // 900 / (10+900+90)
  assert.equal(s.latest.model, 'test-model'); // prefers api-request model name

  // Long tool execution gap of 60 seconds must not dilute API TPS.
  tr.ingest([
    { type: 'user', timestamp: ts(7000), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'api-request', id: 'r2', timestamp: ts(68000), params: { model: 'test-model' } },
    { type: 'assistant', requestRef: 'r2', timestamp: ts(71000), message: { id: 'm2', stop_reason: 'end_turn', usage: { output_tokens: 50, input_tokens: 5, cache_read_input_tokens: 995, cache_creation_input_tokens: 0 } } },
  ]);

  s = tr.computeSummary(null, false, 'model-hint', 'high');
  assert.equal(s.latest.tps, 50 / 3); // 50 / 3s
  assert.equal(s.turn.requests, 2); // tool_result is not a new human prompt
  assert.ok(Math.abs(s.turn.tps - (150 / 8)) < 1e-9); // (100+50) / (5s+3s)
  assert.equal(s.model, 'model-hint');
  assert.equal(s.effort, 'high');
});

test('SessionTracker prefers latest api-request when requestRef is missing', () => {
  const tr = new SessionTracker();
  tr.ingest([
    { type: 'api-request', id: 'r1', timestamp: ts(1000), params: { model: 'm' } },
    { type: 'api-request', id: 'r2', timestamp: ts(5000), params: { model: 'm2' } },
    { type: 'assistant', timestamp: ts(7000), message: { id: 'a', stop_reason: 'end_turn', usage: { output_tokens: 40 } } },
  ]);
  const s = tr.computeSummary();
  assert.equal(s.latest.tps, 20); // 40 out / (7000-5000=2s)
  assert.equal(s.latest.model, 'm2');
});

test('buildHudView respects status bar 64-char and tooltip 256-char limits and visibility', () => {
  const tr = new SessionTracker();
  tr.ingest([
    { type: 'api-request', id: 'r1', timestamp: ts(1000), params: { model: 'kimi-k3.2-flash-very-long-model-name' } },
    { type: 'assistant', requestRef: 'r1', timestamp: ts(5000), message: { id: 'm1', stop_reason: 'end_turn', usage: { output_tokens: 200, input_tokens: 100, cache_read_input_tokens: 123456, cache_creation_input_tokens: 789 } } },
  ]);
  const summary = tr.computeSummary(
    { usedTokens: 231014, windowTokens: 900000, percentage: 26 },
    true,
    'kimi-k3.2-flash',
    'xhigh',
  );
  summary.title = '这是一个标题非常非常长的会话用于测试截断保护机制不被撑爆';

  for (const mode of ['standard', 'detail', 'minimal']) {
    for (const sm of ['last', 'turn', 'decode']) {
      const items = buildHudView(summary, mode, sm);
      assert.equal(items.length, 3);
      for (const it of items) {
        assert.equal(it.visible, true);
        assert.ok(it.text.length <= 64, `${it.text} <= 64`);
        assert.ok(it.tooltip.length <= 256, `tooltip length ${it.tooltip.length} <= 256`);
        assert.ok(!/[\r\n]/.test(it.tooltip));
        assert.ok(['neutral', 'accent', 'success', 'warning', 'danger'].includes(it.tone));
      }
    }
  }

  // Cache tone thresholds.
  const lowCache = buildHudView({ ...summary, latest: { ...summary.latest, hit: 0.4 } });
  assert.equal(lowCache[2].tone, 'danger');
  const midCache = buildHudView({ ...summary, latest: { ...summary.latest, hit: 0.6 } });
  assert.equal(midCache[2].tone, 'warning');
});

test('Smoke: local Claude transcripts yield sensible metrics deterministically', (t) => {
  const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(projectsRoot)) return t.skip('Claude projects directory not present');

  const files = [];
  for (const d of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const sub = path.join(projectsRoot, d.name);
    for (const f of fs.readdirSync(sub)) {
      if (!f.endsWith('.jsonl')) continue;
      const full = path.join(sub, f);
      files.push({ full, m: fs.statSync(full).mtimeMs });
    }
  }
  files.sort((a, b) => b.m - a.m);
  if (files.length === 0) return t.skip('No local Claude JSONL transcripts present');

  // Verify at least one non-trivial recent transcript produces valid exact metrics.
  let verified = false;
  for (const cand of files.slice(0, 8)) {
    const tr = new SessionTracker();
    tr.ingest(new JsonlTail(cand.full).read());
    const s = tr.computeSummary(null, false);
    if (s.latest && s.latest.tps > 5 && s.latest.tps < 10000 && s.latest.hit !== null && s.latest.hit > 0 && s.latest.hit <= 1) {
      const items = buildHudView(s, 'standard', 'last');
      assert.ok(items.every((i) => i.text.length <= 64 && (i.visible === false || i.tooltip.length <= 256)));
      verified = true;
      break;
    }
  }
  assert.ok(verified, 'expected at least one valid recent Claude transcript sample');
});
