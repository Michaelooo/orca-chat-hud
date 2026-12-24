import os from 'node:os';
import { RuntimeRpc } from './runtime-rpc.mjs';
import { JsonlTail, findClaudeJsonl } from './jsonl.mjs';
import { SessionTracker, buildHudView } from './metrics.mjs';
import {
  CodexTracker, AntigravityTracker, KimiTracker, GrokTracker,
  findCodexRollout, findAgyTranscript, findKimiWire, findGrokUpdates,
  StreamRateSampler, measureTurnStreamChars, estimateCharsPerToken,
} from './agent-trackers.mjs';
import { createDshSource, createGeminiSource, buildGenericSummary } from './extra-trackers.mjs';
import { createOpenCodeSource, createPiLikeSource } from './more-trackers.mjs';
import { SessionLocator, isSupportedAgent, isPreciseAgent } from './locator.mjs';

export class HudEngine {
  constructor(locator = new SessionLocator(new RuntimeRpc())) {
    this.locator = locator;
    this.sessionStates = new Map(); // orcaSessionId -> unified source entry
  }

  #buildSource(agentType, providerId, worktreePathHint) {
    if (agentType === 'dsh') return createDshSource(providerId);
    if (agentType === 'gemini') return createGeminiSource(providerId);
    if (agentType === 'opencode' || agentType === 'opencode2' || agentType === 'opencode-go') {
      return createOpenCodeSource(providerId, agentType);
    }
    if (agentType === 'omp' || agentType === 'pi') {
      const s = createPiLikeSource(providerId, agentType);
      return s;
    }

    let tracker, jsonlPath;
    if (agentType === 'claude') {
      jsonlPath = findClaudeJsonl(providerId, worktreePathHint, os.homedir());
      tracker = new SessionTracker();
    } else if (agentType === 'codex') {
      jsonlPath = findCodexRollout(providerId, os.homedir());
      tracker = new CodexTracker();
    } else if (agentType === 'antigravity') {
      jsonlPath = findAgyTranscript(providerId, os.homedir());
      tracker = new AntigravityTracker();
    } else if (agentType === 'kimi') {
      jsonlPath = findKimiWire(providerId, os.homedir());
      tracker = new KimiTracker();
    } else if (agentType === 'grok') {
      jsonlPath = findGrokUpdates(providerId, os.homedir());
      tracker = new GrokTracker();
    } else {
      return null;
    }
    if (!jsonlPath) return null;
    return {
      agentType, providerId, jsonlPath, tracker,
      tail: new JsonlTail(jsonlPath), sampler: new StreamRateSampler(), metaCache: null,
    };
  }

  #ingestEntry(entry) {
    if (!entry) return;
    if (typeof entry.ingestTail === 'function') entry.ingestTail();
    else if (entry.tail) entry.tracker.ingest(entry.tail.read());
  }

  async computeForTarget(target, { itemMode = 'standard', speedMode = 'last', cacheView = 'hit', pageRes: injectedPageRes = undefined } = {}) {
    if (!target || !isSupportedAgent(target.agent)) {
      return { patches: null, summary: null, reason: 'unsupported-target' };
    }

    const pageRes = injectedPageRes !== undefined
      ? injectedPageRes
      : await this.locator.sessionPage(target.orcaSessionId, 30);
    const page = pageRes?.page || null;
    const providerId = pageRes?.providerSession?.id || target.providerId || null;
    const working = Boolean(page?.working ?? (target.state === 'working'));
    const turn = page?.latestTurn?.turn || null;
    const now = Date.now();

    // --- Layer 1: Generic fallback for any Orca chat agent without a local precise adapter ---
    if (!isPreciseAgent(target.agent)) {
      let entry = this.sessionStates.get(`generic:${target.orcaSessionId}`);
      if (!entry) {
        entry = { sampler: new StreamRateSampler(), lastSpeed: null, metaCache: null };
        this.sessionStates.set(`generic:${target.orcaSessionId}`, entry);
      }
      let meta = entry.metaCache;
      if (!meta || now - meta.at > 20000) {
        const m = await this.locator.sessionMeta(target.orcaSessionId);
        meta = { at: now, model: m?.model || null, effort: m?.effort || null };
        entry.metaCache = meta;
      }

      let liveTps = null;
      if (working && page) {
        const totalChars = measureTurnStreamChars(page);
        const charPerSec = entry.sampler.push(now, totalChars, true);
        if (charPerSec !== null && charPerSec >= 20) {
          const est = charPerSec / 3.5;
          if (est >= 3 && est < 10000) {
            liveTps = est;
            entry.lastSpeed = est;
          }
        }
      } else {
        entry.sampler.reset();
      }

      const turnTtftMs = turn && turn.startedAt && turn.requestedAt && turn.startedAt - turn.requestedAt >= 30
        ? turn.startedAt - turn.requestedAt
        : null;
      const summary = buildGenericSummary(target.agent, working, meta, liveTps, entry.lastSpeed, turnTtftMs);
      if (turn && turn.requestedAt) summary.turnRequestedAt = turn.requestedAt;
      summary.title = target.title || '';
      summary.coarse = false;
      const patches = buildHudView(summary, itemMode, speedMode, cacheView, now).map((p) => {
        // Generic TPS is an estimate; label tone accordingly and keep cache hidden.
        if (p.id === 'tps' && p.visible) return { ...p, tone: working || liveTps != null ? 'accent' : 'neutral' };
        return p;
      });
      return { patches, summary, reason: 'generic' };
    }

    // --- Layer 2: Precise per-agent local log adapters ---
    if (!providerId) return { patches: null, summary: null, reason: 'no-provider-id' };

    const worktreePathHint = typeof target.worktree === 'string' && target.worktree.includes('::')
      ? target.worktree.split('::')[1]
      : null;

    let entry = this.sessionStates.get(target.orcaSessionId);
    if (!entry || entry.providerId !== providerId || entry.agentType !== target.agent) {
      entry = this.#buildSource(target.agent, providerId, worktreePathHint);
      if (entry) {
        this.sessionStates.set(target.orcaSessionId, entry);
        if (this.sessionStates.size > 8) this.sessionStates.delete(this.sessionStates.keys().next().value);
      }
    }

    if (!entry) {
      const tip = `Chat HUD [${target.agent}] | 当前聚焦会话未找到本地日志 (${(target.title || '').slice(0, 20)})`;
      const patches = [
        { id: 'ttft', text: 'TTFT --', tone: 'neutral', visible: true, tooltip: tip },
        { id: 'tps', text: '-- tok/s', tone: 'neutral', visible: true, tooltip: tip },
        { id: 'cache', text: '--', tone: 'neutral', visible: true, tooltip: tip },
      ];
      return { patches, summary: null, reason: 'log-not-found' };
    }

    this.#ingestEntry(entry);

    if (!entry.metaCache || now - entry.metaCache.at > 20000) {
      const m = await this.locator.sessionMeta(target.orcaSessionId);
      entry.metaCache = { at: now, model: m?.model || null, effort: m?.effort || null };
    }
    const opts = entry.metaCache;

    const currentTurnTtftMs = turn && turn.startedAt && turn.requestedAt && turn.startedAt >= turn.requestedAt
      ? turn.startedAt - turn.requestedAt
      : null;
    const turnCompletedAt = turn?.completedAt || null;

    let summary;
    if (target.agent === 'antigravity') {
      summary = entry.tracker.computeSummary(null, working, opts.model, opts.effort, turnCompletedAt, now);
    } else {
      summary = entry.tracker.computeSummary(null, working, opts.model, opts.effort);
    }

    // Live streaming text rate while actively generating.
    summary.liveTps = null;
    if (working && page) {
      if (!entry.sampler) entry.sampler = new StreamRateSampler();
      const totalChars = measureTurnStreamChars(page);
      const charPerSec = entry.sampler.push(now, totalChars, true);
      if (charPerSec !== null && charPerSec >= 20) {
        const ratio = estimateCharsPerToken(entry.tracker.ratioSamples || []);
        const est = charPerSec / ratio;
        if (est >= 3 && est < 10000) summary.liveTps = est;
      }
    } else if (entry.sampler) {
      entry.sampler.reset();
    }

    if (currentTurnTtftMs !== null) summary.currentTurnTtftMs = currentTurnTtftMs;
    if (turn && turn.requestedAt) summary.turnRequestedAt = turn.requestedAt;
    const latestTurnItemId = page?.latestTurn?.itemId || null;
    summary.hasTurnOutput = Boolean(page?.items?.some((it) =>
      it?.body?.kind === 'message' &&
      (it.body.role === 'assistant' || it.body.role === 'reasoning') &&
      (!latestTurnItemId || !it.turnScope?.turnItemId || it.turnScope.turnItemId === latestTurnItemId)
    ));
    summary.title = target.title || '';
    if (!summary.agentType) summary.agentType = target.agent;

    return { patches: buildHudView(summary, itemMode, speedMode, cacheView, now), summary, reason: 'ok' };
  }
}
