import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadUsage, type LoadUsageResult } from './loader.js';
import { createUsageStore, type StoreLoadOptions } from './usage-store.js';

function line(n: number, over: { cwd?: string; model?: string; costUSD?: number } = {}): string {
  return (
    JSON.stringify({
      type: 'assistant',
      uuid: `u${n}`,
      sessionId: 's1',
      cwd: over.cwd ?? '/tmp/project',
      timestamp: new Date(Date.UTC(2026, 8, 14 + n, 10)).toISOString(),
      requestId: `req${n}`,
      ...(over.costUSD !== undefined ? { costUSD: over.costUSD } : {}),
      message: { id: `msg${n}`, model: over.model ?? 'claude-sonnet-4-5', usage: { input_tokens: 10 * n, output_tokens: n } },
    }) + '\n'
  );
}

function setup(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'clausage-store-'));
  const store = createUsageStore();
  t.after(async () => {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const dir = path.join(root, 'projects', 'p');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 's1.jsonl');
  const opts: StoreLoadOptions = { tools: ['claude-code'], paths: { 'claude-code': [root] }, offline: true, pricingCacheDir: root };
  return { root, store, file, dir, opts };
}

const plain = ({ pricing: _, warnings, ...rest }: LoadUsageResult) => ({ ...rest, warnings: [...warnings].sort() });

test('store loads match direct loads and pick up appended lines', async (t) => {
  const { store, file, opts } = setup(t);
  writeFileSync(file, line(1) + line(2));
  const first = await store.loadUsage(opts);
  const direct = await loadUsage(opts);
  assert.equal(first.events.length, 2);
  assert.ok(first.events[0]!.costUSD > 0);
  assert.deepEqual(plain(first), plain(direct));
  assert.deepEqual(first.pricing.lookup('claude-sonnet-4-5', 'claude-code'), direct.pricing.lookup('claude-sonnet-4-5', 'claude-code'));

  // Recently checked: answered from memory. A fresh load re-reads the file that changed.
  appendFileSync(file, line(3));
  assert.equal((await store.loadUsage(opts)).events.length, 2);
  const fresh = await store.loadUsage(opts, { fresh: true });
  assert.equal(fresh.events.length, 3);
  assert.equal(fresh.sessions[0]!.assistantMessages, 3);
  // Nothing changed: the same objects, not copies.
  const again = await store.loadUsage(opts, { fresh: true });
  assert.equal(again.events[0], fresh.events[0]);
  store.invalidate();
  appendFileSync(file, line(4));
  assert.equal((await store.loadUsage(opts)).events.length, 4);
});

test('every filter and cost mode gives what a direct load gives, in any order', async (t) => {
  const { store, file, dir, opts } = setup(t);
  writeFileSync(file, line(1) + line(2, { costUSD: 5 }) + line(3, { model: 'claude-opus-99' }) + line(4, { model: 'who-knows' }));
  mkdirSync(path.join(dir, 's1', 'subagents'), { recursive: true });
  writeFileSync(path.join(dir, 's1', 'subagents', 'agent-a1.jsonl'), line(5, { cwd: '/tmp/elsewhere' }));
  const selections: StoreLoadOptions[] = [
    { mode: 'display' },
    {},
    { mode: 'calculate' },
    { mode: 'display' },
    { since: Date.UTC(2026, 8, 16, 10), until: Date.UTC(2026, 8, 17, 10) },
    { since: Date.UTC(2030, 0, 1) },
    { includeSubagents: false },
    { project: 'PROJECT' },
    { project: 'nowhere' },
    { machines: ['Other'] },
    { sync: { machineId: 'abcdefgh', machineName: 'Mine', publish: false }, machines: ['Mine'] },
    { tools: ['codex'], paths: { ...opts.paths, codex: [path.join(dir, 'none')] } },
    {},
  ];
  for (const sel of selections) {
    const all = { ...opts, ...sel };
    assert.deepEqual(plain(await store.loadUsage(all)), plain(await loadUsage(all)), JSON.stringify(sel));
  }
  // an earlier result is not changed by a later one with another cost mode
  const auto = await store.loadUsage(opts);
  const cost = auto.events.map((e) => e.costUSD);
  await store.loadUsage({ ...opts, mode: 'display' });
  assert.deepEqual(auto.events.map((e) => e.costUSD), cost);
});

test('a failed load does not block the next one, and an idle store starts over', async (t) => {
  const { store, file, opts } = setup(t);
  writeFileSync(file, line(1));
  await assert.rejects(store.loadUsage({ ...opts, project: 1 as unknown as string }));
  assert.equal((await store.loadUsage(opts)).events.length, 1);

  const brief = createUsageStore({ idleMs: 20 });
  const a = (await brief.loadUsage(opts)).events[0];
  await new Promise((r) => setTimeout(r, 60));
  const b = (await brief.loadUsage(opts)).events[0];
  assert.notEqual(a, b, 'read again');
  assert.deepEqual(a, b);
  await brief.close();
});
