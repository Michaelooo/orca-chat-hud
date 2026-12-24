import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

test('Real log smoke: Codex and Antigravity local transcripts parse into sane metrics (skip if absent)', (t) => {
  // Discover any local Codex rollout file dynamically; skip if Codex not installed.
  const codexRoot = path.join(os.homedir(), '.codex', 'sessions');
  let codexVerified = false;
  if (fs.existsSync(codexRoot)) {
    const stack = [codexRoot];
    const files = [];
    while (stack.length) {
      const cur = stack.pop();
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const p = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.name.endsWith('.jsonl')) files.push(p);
      }
    }
    for (const f of files.slice(0, 15)) {
      const ct = new CodexTracker();
      ct.ingest(new JsonlTail(f).read());
      const cs = ct.computeSummary(null, false);
      if (cs.latest && cs.latest.hit !== null && cs.latest.tps !== null) {
        const items = buildHudView(cs, 'standard', 'last');
        assert.ok(items.every((x) => x.text.length <= 64));
        codexVerified = true;
        break;
      }
    }
  }

  // Discover any Antigravity transcript.jsonl dynamically; skip if absent.
  const udir = process.env.ORCA_USER_DATA_PATH || path.join(os.homedir(), 'Library', 'Application Support', 'orca');
  const agyRoots = [path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain')];
  const agySessionsRoot = path.join(udir, 'agy-sessions');
  if (fs.existsSync(agySessionsRoot)) {
    for (const d of fs.readdirSync(agySessionsRoot, { withFileTypes: true })) {
      if (d.isDirectory()) agyRoots.push(path.join(agySessionsRoot, d.name, 'brain'));
    }
  }
  let agyVerified = false;
  for (const r of agyRoots) {
    if (!fs.existsSync(r)) continue;
    for (const conv of fs.readdirSync(r)) {
      const trFile = path.join(r, conv, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(trFile)) continue;
      const at = new AntigravityTracker();
      at.ingest(new JsonlTail(trFile).read());
      const as = at.computeSummary({ usedTokens: 0, windowTokens: 1048576 }, false, null, null, null, Date.now() + 60000);
      if (as.latest && as.latest.hit !== null) {
        agyVerified = true;
        break;
      }
    }
    if (agyVerified) break;
  }

  if (!codexVerified && !agyVerified) return t.skip('Neither Codex nor Antigravity transcripts present on this machine');
});
