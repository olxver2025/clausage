import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_AUTOSTART_MESSAGE,
  autostartCommand,
  loadAutostartConfig,
  loadAutostartState,
  planAutostart,
  runAutostartCheck,
  saveAutostartConfig,
  startWindow,
} from './autostart.js';
import type { ToolLimitStatus, WindowStatus } from './limits.js';

const H = 3_600_000;
const NOW = Date.parse('2026-11-16T12:00:00Z');

function sandbox(): () => void {
  const dir = mkdtempSync(path.join(tmpdir(), 'clausage-autostart-'));
  const prev = { config: process.env.CLAUSAGE_CONFIG_DIR, cache: process.env.XDG_CACHE_HOME };
  process.env.CLAUSAGE_CONFIG_DIR = path.join(dir, 'config');
  process.env.XDG_CACHE_HOME = path.join(dir, 'cache');
  return () => {
    if (prev.config === undefined) delete process.env.CLAUSAGE_CONFIG_DIR;
    else process.env.CLAUSAGE_CONFIG_DIR = prev.config;
    if (prev.cache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prev.cache;
    rmSync(dir, { recursive: true, force: true });
  };
}

function win(startMs: number, extra: Partial<WindowStatus> = {}): WindowStatus {
  return { kind: 'five_hour', startMs, endMs: startMs + 5 * H, rolling: false, tokens: 10, costUSD: 0, requests: 1, ...extra };
}

function status(fiveHour: WindowStatus | null, weekly: WindowStatus | null = null): ToolLimitStatus {
  return { tool: 'claude-code', fiveHour, weekly, extra: [], hits: [], resetEvents: [] };
}

test('due when there is no window', () => {
  const plan = planAutostart('claude-code', status(null), undefined, NOW);
  assert.equal(plan.due, true);
});

test('weekly-only Codex plans have no window to auto-start every five hours', () => {
  const plan = planAutostart('codex', { ...status(null), tool: 'codex', weeklyOnly: true }, undefined, NOW);
  assert.equal(plan.due, false);
  assert.equal(plan.reason, 'No five-hour limit');
});

test('waits for the active window to reset, plus a minute', () => {
  const plan = planAutostart('claude-code', status(win(NOW - 2 * H)), undefined, NOW);
  assert.equal(plan.due, false);
  assert.equal(plan.reason, 'Window active');
  assert.equal(plan.nextStartAt, NOW + 3 * H + 60_000);
  assert.equal(plan.checkAt, NOW + 3 * H + 60_000);
  // a minute after the reset, it is due
  assert.equal(planAutostart('claude-code', status(win(NOW - 2 * H)), undefined, NOW + 3 * H + 60_000).due, true);
});

test('an expired reported window is due', () => {
  const plan = planAutostart('claude-code', status(win(NOW - 6 * H, { endMs: NOW - H, expired: true, tokens: 0 })), undefined, NOW);
  assert.equal(plan.due, true);
});

test('a reported 0% window with no requests is idle (Codex)', () => {
  const idle = win(NOW - 60_000, { source: 'reported', usedPercent: 0, requests: 0, tokens: 0 });
  assert.equal(planAutostart('codex', { ...status(idle), tool: 'codex' }, undefined, NOW).due, true);
  // with a request in it, it has started even at 0%
  assert.equal(planAutostart('codex', { ...status({ ...idle, requests: 1 }), tool: 'codex' }, undefined, NOW).due, false);
});

test('never sends twice within the cooldown', () => {
  const plan = planAutostart('claude-code', status(null), { lastAttemptAt: NOW - 5 * 60_000 }, NOW);
  assert.equal(plan.due, false);
  assert.equal(plan.reason, 'Just started');
});

test('retries a failed start after 15 minutes', () => {
  const state = { lastAttemptAt: NOW - 10 * 60_000, lastError: 'boom' };
  assert.equal(planAutostart('claude-code', status(null), state, NOW).due, false);
  assert.equal(planAutostart('claude-code', status(null), state, NOW + 5 * 60_000).due, true);
});

test('a window it started counts as active while the status lags behind', () => {
  // stale reported window from yesterday; our request 1h ago isn't in the status yet
  const stale = win(NOW - 30 * H, { expired: true });
  const plan = planAutostart('claude-code', status(stale), { lastAttemptAt: NOW - H, lastStartedAt: NOW - H }, NOW);
  assert.equal(plan.due, false);
  assert.equal(plan.nextStartAt, NOW + 4 * H + 60_000);
});

test('the status wins once it shows the window it started', () => {
  // started at 11:40, the provider's window runs 11:00–16:00
  const started = NOW - 20 * 60_000;
  const plan = planAutostart('claude-code', status(win(NOW - H)), { lastAttemptAt: started, lastStartedAt: started }, NOW);
  assert.equal(plan.nextStartAt, NOW + 4 * H + 60_000);
});

test('skips while the weekly limit is used up', () => {
  const weekly: WindowStatus = { kind: 'weekly', startMs: NOW - 2 * 24 * H, endMs: NOW + 24 * H, rolling: false, tokens: 1, costUSD: 0, requests: 1, usedPercent: 100 };
  const plan = planAutostart('claude-code', status(null, weekly), undefined, NOW);
  assert.equal(plan.due, false);
  assert.equal(plan.reason, 'Weekly limit reached');
});

test('commands', () => {
  assert.deepEqual(autostartCommand('claude-code', 'hi'), { file: 'claude', args: ['-p', 'hi', '--model', 'haiku', '--tools', '', '--strict-mcp-config'] });
  assert.deepEqual(autostartCommand('codex', 'hi'), { file: 'codex', args: ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', 'hi'] });
});

test('config round trip', () => {
  const done = sandbox();
  try {
    assert.deepEqual(loadAutostartConfig(), { tools: {}, message: DEFAULT_AUTOSTART_MESSAGE });
    saveAutostartConfig({ tools: { 'claude-code': true } });
    assert.deepEqual(loadAutostartConfig().tools, { 'claude-code': true });
    saveAutostartConfig({ tools: { codex: true, 'claude-code': false }, message: 'ping' });
    assert.deepEqual(loadAutostartConfig(), { tools: { codex: true }, message: 'ping' });
    assert.throws(() => saveAutostartConfig({ tools: { grok: true } as never }));
  } finally {
    done();
  }
});

test('startWindow records success and failure', async () => {
  const done = sandbox();
  try {
    let calls: Array<{ file: string; args: string[] }> = [];
    const ok = await startWindow('claude-code', { message: 'hi', now: () => NOW, run: async (file, args) => (calls.push({ file, args }), { code: 0, output: 'ok' }) });
    assert.deepEqual(ok, { ok: true, at: NOW });
    assert.equal(calls[0]!.file, 'claude');
    assert.deepEqual(loadAutostartState()['claude-code'], { lastAttemptAt: NOW, lastStartedAt: NOW });

    calls = [];
    const bad = await startWindow('codex', { message: 'hi', now: () => NOW, run: async () => ({ code: 1, output: 'working…\nError: usage limit reached\n' }) });
    assert.deepEqual(bad, { ok: false, at: NOW, error: 'Error: usage limit reached' });
    assert.equal(loadAutostartState().codex?.lastError, 'Error: usage limit reached');

    const missing = await startWindow('codex', {
      message: 'hi',
      now: () => NOW,
      run: async () => ({ code: null, output: '', error: Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }) }),
    });
    assert.equal(missing.ok, false);
    assert.match((missing as { error: string }).error, /Couldn’t find the codex command/);
  } finally {
    done();
  }
});

test('runAutostartCheck starts only enabled, due tools', async () => {
  const done = sandbox();
  try {
    const started: string[] = [];
    const start: typeof startWindow = (tool, o) => (started.push(tool), startWindow(tool, { ...o, run: async () => ({ code: 0, output: 'ok' }) }));
    const none = await runAutostartCheck(async () => [], { now: () => NOW, start });
    assert.equal(none.plans.length, 0);

    saveAutostartConfig({ tools: { 'claude-code': true, codex: true } });
    const check = await runAutostartCheck(
      async () => [status(null), { ...status(win(NOW - H)), tool: 'codex' }],
      { now: () => NOW, start },
    );
    assert.deepEqual(started, ['claude-code']);
    assert.deepEqual(
      check.plans.map((p) => [p.tool, p.due]),
      [
        ['claude-code', false],
        ['codex', false],
      ],
    );
  } finally {
    done();
  }
});
