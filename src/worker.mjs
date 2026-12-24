import { RuntimeRpc } from './runtime-rpc.mjs';
import { SessionLocator, isSupportedAgent } from './locator.mjs';
import { hiddenHudItems } from './metrics.mjs';
import { HudEngine } from './engine.mjs';

const ITEM_MODES = ['standard', 'detail', 'minimal'];
const SPEED_MODES = ['last', 'turn'];
const CACHE_VIEWS = ['hit', 'ttl', 'rw'];
const TICK_MS = 1000; // 1s focus-change detector; heavy calls throttled adaptively below

function withTimeout(promise, ms = 3000, label = 'call') {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

let activeCleanup = null;

export default async function activate(orca) {
  const locator = new SessionLocator(new RuntimeRpc());
  const engine = new HudEngine(locator);
  const lastSent = new Map();

  let itemMode = 'standard';
  let speedMode = 'last';
  let cacheView = 'hit';
  let manualTarget = null;
  let openChatsCache = [];
  let disposed = false;
  let busy = false;
  let lastErrorLoggedAt = 0;

  // Adaptive polling state: full history polls are throttled when idle.
  let lastSessionKey = null;
  let lastHistoryAt = 0;
  let lastPageRes = null;
  let isWorkingHint = false;
  let lastPushedSummaryText = '';

  const pushItems = async (patches) => {
    for (const p of patches) {
      const key = JSON.stringify(p);
      if (lastSent.get(p.id) === key) continue;
      await withTimeout(orca.host.call('statusBar.update', p), 3000, 'statusBar.update');
      lastSent.set(p.id, key);
    }
  };

  const refreshNow = async (force = false) => {
    if (disposed || busy) return;
    busy = true;
    try {
      const { target, open, mode } = await locator.locateTarget(null, manualTarget);
      openChatsCache = open;

      if (!target || !isSupportedAgent(target.agent)) {
        lastSessionKey = null;
        await pushItems(hiddenHudItems());
        return;
      }

      const now = Date.now();
      const sessionChanged = target.orcaSessionId !== lastSessionKey;
      // Idle sessions poll history every 4s; active sessions every 1s; focus changes fetch immediately.
      const dueInterval = isWorkingHint ? 1000 : 4000;
      if (force || sessionChanged || now - lastHistoryAt >= dueInterval) {
        lastPageRes = await locator.sessionPage(target.orcaSessionId, 30);
        lastHistoryAt = now;
        lastSessionKey = target.orcaSessionId;
        isWorkingHint = Boolean(lastPageRes?.page?.working ?? (target.state === 'working'));
      }

      const result = await engine.computeForTarget(target, {
        itemMode, speedMode, cacheView, pageRes: lastPageRes,
      });

      if (!result.patches) {
        await pushItems(hiddenHudItems());
        return;
      }

      const sig = `${target.orcaSessionId}:${mode}:${itemMode}:${speedMode}:${cacheView}`;
      if (lastSent.get('__trackKey') !== sig) {
        lastSent.set('__trackKey', sig);
        orca.log(`tracking [${mode}] agent=${target.agent} session=${target.orcaSessionId.slice(0, 8)} title=${(target.title || '').slice(0, 24)}`);
      }
      await pushItems(result.patches);
      lastPushedSummaryText = result.patches.map((p) => p.text).join('  |  ');
    } catch (err) {
      const now = Date.now();
      if (now - lastErrorLoggedAt > 30000) {
        lastErrorLoggedAt = now;
        orca.log(`chat-hud tick error: ${err?.message || String(err)}`);
      }
    } finally {
      busy = false;
    }
  };

  const disposables = [
    orca.commands.register('cycle-mode', async () => {
      itemMode = ITEM_MODES[(ITEM_MODES.indexOf(itemMode) + 1) % ITEM_MODES.length];
      lastSent.clear();
      await refreshNow(true);
      return `Chat HUD 显示模式: ${itemMode}`;
    }),
    orca.commands.register('cycle-speed', async () => {
      speedMode = SPEED_MODES[(SPEED_MODES.indexOf(speedMode) + 1) % SPEED_MODES.length];
      lastSent.clear();
      await refreshNow(true);
      return `Chat HUD 空闲 TPS 口径: ${speedMode === 'turn' ? '多步均值' : '最近精确'}`;
    }),
    orca.commands.register('cycle-cache', async () => {
      cacheView = CACHE_VIEWS[(CACHE_VIEWS.indexOf(cacheView) + 1) % CACHE_VIEWS.length];
      lastSent.clear();
      await refreshNow(true);
      const label = cacheView === 'hit' ? '缓存命中率' : cacheView === 'ttl' ? 'TTL 保鲜倒计时' : '缓存读写量 R/W';
      return `Chat HUD 缓存指标: ${label}`;
    }),
    orca.commands.register('cycle-target', async () => {
      await refreshNow(true);
      const list = openChatsCache.filter((c) => isSupportedAgent(c.agent));
      if (list.length === 0) {
        manualTarget = null;
        await refreshNow(true);
        return 'Chat HUD: 自动跟随当前聚焦会话';
      }
      if (!manualTarget) manualTarget = list[0].orcaSessionId;
      else {
        const idx = list.findIndex((c) => c.orcaSessionId === manualTarget);
        manualTarget = idx === -1 || idx === list.length - 1 ? null : list[idx + 1].orcaSessionId;
      }
      await refreshNow(true);
      if (!manualTarget) return 'Chat HUD: 已恢复自动跟随当前聚焦会话';
      const t = list.find((c) => c.orcaSessionId === manualTarget);
      return `Chat HUD: 已锁定会话「${t?.title || ''}」`;
    }),
    orca.commands.register('refresh', async () => {
      lastSent.clear();
      await refreshNow(true);
      return lastPushedSummaryText ? `当前 HUD: ${lastPushedSummaryText}` : 'Chat HUD: 当前无聚焦会话显示';
    }),
  ];

  await refreshNow(true);
  const timer = setInterval(() => {
    void refreshNow(false);
  }, TICK_MS);

  orca.log(`chat-hud v3 activated pid=${process.pid} (agents=5, ttft+tps+cache, adaptivePoll=1s/4s, caps=0, hooks=none)`);

  activeCleanup = async () => {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    for (const d of disposables) {
      try {
        d.dispose();
      } catch {
        // Ignore disposal races.
      }
    }
    try {
      await pushItems(hiddenHudItems());
    } catch {
      // Best-effort cleanup of status bar pills.
    }
  };
}

export async function deactivate() {
  if (activeCleanup) {
    const fn = activeCleanup;
    activeCleanup = null;
    await fn();
  }
}
