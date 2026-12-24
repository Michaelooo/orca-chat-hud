/**
 * Strict focused-session selection over session.tabs.list (lightweight single-worktree snapshot)
 * + window.list (cached for 3s). Shows ONLY the chat tab currently active in the window's workspace.
 */

export function pickWindowWorkspaceKey(windowListResult) {
  const windows = Array.isArray(windowListResult?.windows) ? windowListResult.windows : [];
  const usable = windows.filter((w) => w && w.live !== false && w.view?.activeWorkspace?.workspaceKey);
  const focused = usable.find((w) => w.focused === true);
  if (focused) return focused.view.activeWorkspace.workspaceKey;
  const main = usable.find((w) => w.kind === 'main');
  if (main) return main.view.activeWorkspace.workspaceKey;
  return usable[0] ? usable[0].view.activeWorkspace.workspaceKey : null;
}

const SUPPORTED_AGENTS = new Set(['claude', 'codex', 'antigravity', 'kimi', 'grok']);
export const PRECISE_AGENTS = new Set(['claude', 'codex', 'antigravity', 'kimi', 'grok', 'dsh', 'gemini', 'opencode', 'opencode2', 'opencode-go', 'omp', 'pi']);

export function isSupportedAgent(agent) {
  // All chat tabs (agent-session) are supported at least via the generic fallback layer.
  return typeof agent === 'string' && agent.length > 0;
}

export function isPreciseAgent(agent) {
  return PRECISE_AGENTS.has(agent);
}

export function pickTargetFromSnapshots(snapshots, workspaceKey = null, manualOrcaSessionId = null) {
  const list = Array.isArray(snapshots) ? snapshots : [];
  const scoped = workspaceKey ? list.filter((s) => s && s.worktree === workspaceKey) : list;

  const open = [];
  for (const snap of list) {
    for (const t of Array.isArray(snap.tabs) ? snap.tabs : []) {
      if (t.type !== 'agent-session') continue;
      const orcaSessionId = t.sessionId || String(t.id || '').replace(/^agent-session:/, '');
      if (!orcaSessionId) continue;
      open.push({
        orcaSessionId,
        title: t.title || 'chat',
        agent: t.agent || null,
        state: t.chatStatus?.state || 'done',
        updatedAt: t.chatStatus?.updatedAt || 0,
        worktree: snap.worktree,
      });
    }
  }

  if (manualOrcaSessionId) {
    const found = open.find((c) => c.orcaSessionId === manualOrcaSessionId);
    return { target: found || null, open, mode: found ? 'manual' : 'none' };
  }

  if (!workspaceKey || scoped.length === 0) {
    return { target: null, open, mode: 'no-workspace' };
  }

  const snap = scoped[0];
  const activeTab = snap.activeTabId ? (snap.tabs || []).find((x) => x.id === snap.activeTabId) : null;
  if (!activeTab || activeTab.type !== 'agent-session') {
    return { target: null, open, mode: 'non-chat-tab' };
  }
  if (!activeTab.agent) {
    return { target: null, open, mode: 'unsupported-agent' };
  }
  const orcaSessionId = activeTab.sessionId || String(activeTab.id).replace(/^agent-session:/, '');
  return {
    target: {
      orcaSessionId,
      title: activeTab.title || 'chat',
      agent: activeTab.agent,
      state: activeTab.chatStatus?.state || 'done',
      updatedAt: activeTab.chatStatus?.updatedAt || 0,
      worktree: snap.worktree,
    },
    open,
    mode: 'active-tab',
  };
}

export class SessionLocator {
  constructor(rpc) {
    this.rpc = rpc;
    this.winCache = { at: 0, key: null };
  }

  async resolveWindowWorkspaceKey() {
    const now = Date.now();
    if (now - this.winCache.at < 3000) return this.winCache.key;
    const res = await this.rpc.call('window.list', {});
    const key = pickWindowWorkspaceKey(res);
    this.winCache = { at: now, key };
    return key;
  }

  async locateTarget(_unused = null, manualOrcaSessionId = null) {
    const winKey = await this.resolveWindowWorkspaceKey();
    const snapshots = [];
    let list = [];

    if (winKey) {
      // Lightweight single-worktree RPC (a few KB instead of full multi-workspace listAll).
      const single = await this.rpc.call('session.tabs.list', { worktree: winKey });
      if (single && Array.isArray(single.tabs)) {
        snapshots.push(single);
      } else {
        const all = await this.rpc.call('session.tabs.listAll', {});
        if (Array.isArray(all?.snapshots)) snapshots.push(...all.snapshots.filter((s) => s.worktree === winKey));
      }
    } else {
      // Only needed when a manual lock targets a session outside the current workspace.
      const all = await this.rpc.call('session.tabs.listAll', {});
      if (Array.isArray(all?.snapshots)) snapshots.push(...all.snapshots);
    }

    const res = pickTargetFromSnapshots(snapshots, winKey, manualOrcaSessionId);
    list = res.open;
    return { target: res.target, open: list, mode: res.mode, workspaceKey: winKey };
  }

  async sessionPage(orcaSessionId, limit = 30) {
    return this.rpc.call('agentSession.history', { sessionId: orcaSessionId, direction: 'tail', limit });
  }

  async sessionMeta(orcaSessionId) {
    const res = await this.rpc.call('agentSession.options', { sessionId: orcaSessionId });
    if (!res) return null;
    return { model: res.current?.model || null, effort: res.current?.effort || null };
  }
}
