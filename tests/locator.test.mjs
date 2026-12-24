import test from 'node:test';
import assert from 'node:assert/strict';
import { pickWindowWorkspaceKey, pickTargetFromSnapshots } from '../src/locator.mjs';

test('pickWindowWorkspaceKey prefers focused window, falls back to live main window', () => {
  const res = {
    windows: [
      { kind: 'main', live: true, focused: false, view: { activeWorkspace: { workspaceKey: 'wt-main' } } },
      { kind: 'secondary', live: true, focused: true, view: { activeWorkspace: { workspaceKey: 'wt-sub' } } },
    ],
  };
  assert.equal(pickWindowWorkspaceKey(res), 'wt-sub');
  res.windows[1].focused = false;
  assert.equal(pickWindowWorkspaceKey(res), 'wt-main');
});

function snap(worktree, activeId, tabs) {
  return { worktree, activeTabId: activeId, activeGroupId: 'g-' + worktree, tabs };
}

test('strict focus tracks Claude, Codex and Antigravity active chat tabs in current workspace only', () => {
  const snapshots = [
    snap('wt-other', 'agent-session:other1', [
      { id: 'agent-session:other1', type: 'agent-session', sessionId: 'other1', agent: 'claude', title: 'Other WS', chatStatus: { state: 'working', updatedAt: 999999 } },
    ]),
    snap('wt-me', 'agent-session:cx1', [
      { id: 'agent-session:cl1', type: 'agent-session', sessionId: 'cl1', agent: 'claude', title: 'Claude tab', chatStatus: { state: 'done', updatedAt: 10 } },
      { id: 'agent-session:cx1', type: 'agent-session', sessionId: 'cx1', agent: 'codex', title: 'Codex tab', chatStatus: { state: 'done', updatedAt: 5 } },
      { id: 'agent-session:ag1', type: 'agent-session', sessionId: 'ag1', agent: 'antigravity', title: 'AGY tab', chatStatus: { state: 'done', updatedAt: 8 } },
    ]),
  ];

  let r = pickTargetFromSnapshots(snapshots, 'wt-me', null);
  assert.equal(r.target.orcaSessionId, 'cx1');
  assert.equal(r.target.agent, 'codex');

  snapshots[1].activeTabId = 'agent-session:ag1';
  r = pickTargetFromSnapshots(snapshots, 'wt-me', null);
  assert.equal(r.target.orcaSessionId, 'ag1');
  assert.equal(r.target.agent, 'antigravity');

  snapshots[1].activeTabId = 'agent-session:cl1';
  r = pickTargetFromSnapshots(snapshots, 'wt-me', null);
  assert.equal(r.target.orcaSessionId, 'cl1');
  assert.equal(r.target.agent, 'claude');
});

test('strict focus NEVER falls back to another session when terminal/file tab is active', () => {
  const snapshots = [
    snap('wt-me', 'term-1', [
      { id: 'term-1', type: 'terminal', title: 'terminal' },
      { id: 'agent-session:me1', type: 'agent-session', sessionId: 'me1', agent: 'claude', title: 'Claude', chatStatus: { state: 'working', updatedAt: 99999 } },
    ]),
  ];
  const r = pickTargetFromSnapshots(snapshots, 'wt-me', null);
  assert.equal(r.target, null);
  assert.equal(r.mode, 'non-chat-tab');
});
