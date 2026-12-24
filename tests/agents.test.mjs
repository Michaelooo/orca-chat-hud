import test from 'node:test';
import assert from 'node:assert/strict';
import { JsonlTail } from '../src/jsonl.mjs';
import { buildHudView } from '../src/metrics.mjs';
import {
  CodexTracker, AntigravityTracker, findCodexRollout, findAgyTranscript,
  StreamRateSampler, estimateCharsPerToken,
} from '../src/agent-trackers.mjs';

function ts(ms) {
  return new Date(1700000000000 + ms).toISOString();
}

test('CodexTracker computes per-request tokens from token_usage_record and excludes tool execution duration', () => {
  const tr = new CodexTracker();
  tr.ingest([
    { type: 'response_item', timestamp: ts(1000), payload: { type: 'custom_tool_call_output' } },
    { type: 'event_msg', timestamp: ts(4000), payload: { type: 'item_completed', started_at_ms: 1700000003000, completed_at_ms: 1700000004000, item: { type: 'Reasoning' } } },
    { type: 'event_msg', timestamp: ts(7000), payload: { type: 'item_completed', started_at_ms: 1700000004500, completed_at_ms: 1700000007000, item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'abcd' }] } } },
    // Long 30s tool execution:
    { type: 'event_msg', timestamp: ts(8000), payload: { type: 'item_completed', started_at_ms: 1700000008000, completed_at_ms: 1700000038000, item: { type: 'CommandExecution' } } },
    { type: 'response_item', timestamp: ts(38000), payload: { type: 'custom_tool_call_output' } },
    // Second API request after tool: 2s gen, should NOT include the 30s tool run
    { type: 'event_msg', timestamp: ts(41000), payload: { type: 'item_completed', started_at_ms: 1700000040000, completed_at_ms: 1700000041000, item: { type: 'Reasoning' } } },
    { type: 'token_usage_record', timestamp: ts(41000), payload: { model: 'gpt-x', usage: { input_tokens: 1000, cached_input_tokens: 900, cache_write_input_tokens: 0, output_tokens: 60 } } },
  ]);
  const s = tr.computeSummary();
  assert.equal(s.agentType, 'codex');
  // Segment 1: boundary at 1000 -> lastItemEnd 7000 = 6s for 60? No, seg1 had no token_usage_record (only closed on r2 usage), so both model segments merged into one usage record. Let's assert boundary excluded the 30s tool gap:
  // LastBoundaryTs updated to 38000 at tool output, then Reasoning at 40000-41000 extends seg -> durMs = lastItemEnd(41000) - startTs(min(38000, 41000)=38000) = 3000ms.
  assert.ok(s.latest.durMs <= 5000, `durMs must exclude 30s tool run, got ${s.latest.durMs}`);
  assert.ok(s.latest.tps > 10, `tps plausible: ${s.latest.tps}`);
  assert.ok(Math.abs(s.latest.hit - 0.9) < 1e-9); // 900 / 1000 (input includes cached)
});

test('CodexTracker clean isolated case: single request timing exact', () => {
  const tr = new CodexTracker();
  tr.ingest([
    { type: 'response_item', timestamp: ts(1000), payload: { type: 'function_call_output' } },
    { type: 'event_msg', timestamp: ts(5000), payload: { type: 'item_completed', started_at_ms: 1700000001500, completed_at_ms: 1700000005000, item: { type: 'Reasoning' } } },
    { type: 'token_usage_record', timestamp: ts(5000), payload: { model: 'gpt-codex', usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 50 } } },
  ]);
  const s = tr.computeSummary();
  assert.equal(s.latest.durMs, 4000); // 5000 - boundary 1000 (not started_at 1500, includes TTFT)
  assert.equal(s.latest.tps, 12.5); // 50 / 4s
  assert.ok(s.latest.decodeTps !== null);
  assert.equal(s.latest.decodeTps, 50 / 3.5); // genMs = 3500ms exact item generation time
});

test('AntigravityTracker uses input+cache_read for context and cache rate, and next step as end time', () => {
  const tr = new AntigravityTracker();
  tr.ingest([
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts(0), model: 'gemini-x', input_tokens: 2000, cache_read_tokens: 18000, output_tokens: 200 },
    { step_index: 2, type: 'GENERIC', created_at: ts(4000) }, // tool starts at 4000 -> planner dur = 4s
    { step_index: 3, type: 'PLANNER_RESPONSE', created_at: ts(6000), model: 'gemini-x', input_tokens: 1000, cache_read_tokens: 19000, output_tokens: 400 },
  ]);
  const s = tr.computeSummary({ usedTokens: 0, windowTokens: 1000000, percentage: 2 }, false, 'gemini-x', null, ts(10000), 20000);
  assert.equal(s.agentType, 'antigravity');
  // Step 3 ends at turnCompletedAt 10000 -> dur = 4s
  assert.equal(s.latest.durMs, 4000);
  assert.equal(s.latest.tps, 100);
  assert.ok(Math.abs(s.latest.hit - 19000 / 20000) < 1e-9);
  // Context uses last planner input+cr = 20000 (not the stale estimate 0)
  assert.equal(s.context.usedTokens, 20000);
  assert.equal(s.context.percentage, 2);
});

test('StreamRateSampler computes windowed chars/sec and resets on new turn / inactivity', () => {
  const s = new StreamRateSampler(3500);
  assert.equal(s.push(0, 0, true), null);
  assert.equal(s.push(1000, 40, true), null); // < 1.2s span
  const r = s.push(2000, 80, true);
  assert.ok(r !== null && Math.abs(r - 40) < 1); // 80 chars in 2s = 40 chars/s
  assert.equal(estimateCharsPerToken([{ out: 100, chars: 400 }]), 4);
  assert.equal(s.push(3000, 120, false), null); // inactive resets
});

test('Real log smoke: Codex and Antigravity local transcripts parse into sane metrics', () => {
  const codexFile = findCodexRollout('01a24ed0-8e01-78c0-aec4-aea6f024f70c');
  assert.ok(codexFile, 'found codex rollout file');
  const ct = new CodexTracker();
  ct.ingest(new JsonlTail(codexFile).read());
  const cs = ct.computeSummary(null, false);
  assert.ok(cs.latest && cs.latest.hit > 0.5 && cs.latest.hit <= 1, `codex hit sane: ${cs.latest?.hit}`);
  assert.ok(cs.latest.tps !== null && cs.latest.tps > 1, `codex tps must be computed without duplicate closures, got ${cs.latest?.tps}`);
  assert.ok(cs.context && cs.context.usedTokens > 10000);

  // Regression: token_usage_record followed by token_count must not close a duplicate segment.
  const tr = new CodexTracker();
  tr.ingest([
    { type: 'response_item', timestamp: ts(1000), payload: { type: 'function_call_output' } },
    { type: 'token_usage_record', timestamp: ts(4000), payload: { model: 'm', usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 60 } } },
    { type: 'event_msg', timestamp: ts(4005), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 60 } } } },
  ]);
  assert.equal(tr.completed.length, 1);
  assert.equal(tr.computeSummary().latest.tps, 20); // 60 out / 3s

  const agyFile = findAgyTranscript('1f1f2d9a-4081-48a9-9ee1-4b43cd32d2a9');
  assert.ok(agyFile, 'found agy transcript file');
  const at = new AntigravityTracker();
  at.ingest(new JsonlTail(agyFile).read());
  const as = at.computeSummary({ usedTokens: 0, windowTokens: 1048576 }, false, null, null, null, Date.now() + 60000);
  assert.ok(as.latest && as.latest.hit > 0.5 && as.latest.hit <= 1, `agy hit sane: ${as.latest?.hit}`);
  for (const s of [cs, as]) {
    const items = buildHudView(s, 'standard', 'last');
    assert.ok(items.every((i) => i.text.length <= 64 && i.tooltip.length <= 256));
  }
});
