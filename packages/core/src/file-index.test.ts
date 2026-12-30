import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeIndex, indexFile, readIndexed, readIndexedFile, readJsonlIndexed, setIndexOffloader, type IndexedReader } from './file-index.js';
import { decodeEvents, encodeEvents } from './event-codec.js';
import { loadUsage } from './loader.js';
import type { LoadOptions, ToolId, UsageEvent } from './types.js';

/** A temp dir with its own empty index. */
async function setup(t: TestContext): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'clausage-index-'));
  const before = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = path.join(dir, 'cache');
  t.after(async () => {
    await closeIndex();
    if (before === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = before;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Collects the numbers of `{"n":1}` lines and counts how many lines were mapped. */
function counter() {
  let mapped = 0;
  return {
    read: (file: string) =>
      readJsonlIndexed('test/1', file, (v) => {
        mapped++;
        return (v as { n: number }).n;
      }),
    take: () => {
      const n = mapped;
      mapped = 0;
      return n;
    },
  };
}

test('unchanged files are not read again, grown ones only from where the last read stopped', async (t) => {
  const dir = await setup(t);
  const file = path.join(dir, 'a.jsonl');
  writeFileSync(file, '{"n":1}\n{"n":2}\n');
  const c = counter();
  assert.deepEqual(await c.read(file), [1, 2]);
  assert.equal(c.take(), 2);
  assert.deepEqual(await c.read(file), [1, 2]);
  assert.equal(c.take(), 0);
  appendFileSync(file, '{"n":3}\n');
  assert.deepEqual(await c.read(file), [1, 2, 3]);
  assert.equal(c.take(), 1);
  // survives a restart
  await closeIndex();
  assert.deepEqual(await c.read(file), [1, 2, 3]);
  assert.equal(c.take(), 0);
});

test('a half-written last line is read once it is complete', async (t) => {
  const dir = await setup(t);
  const file = path.join(dir, 'a.jsonl');
  const c = counter();
  writeFileSync(file, '{"n":1}\n{"n":');
  assert.deepEqual(await c.read(file), [1]);
  appendFileSync(file, '2}');
  assert.deepEqual(await c.read(file), [1, 2], 'complete, though unterminated');
  appendFileSync(file, '\n{"n":3}\r\n\nnot json\n{"n":4}\n');
  assert.deepEqual(await c.read(file), [1, 2, 3, 4]);
});

test('rewritten, truncated and replaced files are read from the start', async (t) => {
  const dir = await setup(t);
  const file = path.join(dir, 'a.jsonl');
  const c = counter();
  writeFileSync(file, '{"n":1}\n{"n":2}\n');
  await c.read(file);
  writeFileSync(file, '{"n":7}\n{"n":8}\n{"n":9}\n'); // longer, same inode, other content
  assert.deepEqual(await c.read(file), [7, 8, 9]);
  writeFileSync(file, '{"n":5}\n');
  assert.deepEqual(await c.read(file), [5]);
  writeFileSync(file, '{"n":6}\n'); // same size
  utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(await c.read(file), [6]);
});

test('a line longer than the read buffer', async (t) => {
  const dir = await setup(t);
  const file = path.join(dir, 'a.jsonl');
  writeFileSync(file, `{"n":1}\n{"n":2,"pad":"${'é'.repeat(3_000_000)}"}\n{"n":3}\n`);
  assert.deepEqual(await counter().read(file), [1, 2, 3]);
});

test('a corrupt index is replaced, and a failing file reported', async (t) => {
  const dir = await setup(t);
  const file = path.join(dir, 'a.jsonl');
  writeFileSync(file, '{"n":1}\n');
  mkdirSync(path.dirname(indexFile()), { recursive: true });
  writeFileSync(indexFile(), 'this is not a database, but it is long enough to look like one'.repeat(100));
  const c = counter();
  assert.deepEqual(await c.read(file), [1]);
  c.take();
  assert.deepEqual(await c.read(file), [1]);
  assert.equal(c.take(), 0, 'the new index works');
  assert.equal(readFileSync(indexFile()).subarray(0, 15).toString(), 'SQLite format 3');
  if (process.platform !== 'win32') for (const f of ['', '-wal', '-shm']) assert.equal(statSync(indexFile() + f).mode & 0o077, 0, `${f || 'index'} is private to the user`);

  const failing: IndexedReader<number> = {
    kind: 'failing/1',
    read: () => {
      throw new Error('boom');
    },
  };
  const errors: string[] = [];
  assert.deepEqual(await readIndexed([file, path.join(dir, 'missing')], failing, (f, e) => errors.push(`${path.basename(f)}: ${e.message}`)), [null, null]);
  assert.deepEqual(errors, ['a.jsonl: boom']);
  await assert.rejects(readIndexedFile('failing/2', file, () => Promise.reject(new Error('boom'))), /boom/);
});

test('CLAUSAGE_NO_INDEX reads files directly', async (t) => {
  const dir = await setup(t);
  process.env.CLAUSAGE_NO_INDEX = '1';
  t.after(() => delete process.env.CLAUSAGE_NO_INDEX);
  const file = path.join(dir, 'a.jsonl');
  writeFileSync(file, '{"n":1}\n');
  const c = counter();
  await c.read(file);
  assert.deepEqual(await c.read(file), [1]);
  assert.equal(c.take(), 2);
  assert.equal(statSync(indexFile(), { throwIfNoEntry: false }), undefined);
});

test('large unread logs go through the offloader once', async (t) => {
  const dir = await setup(t);
  const file = path.join(dir, 'big.jsonl');
  writeFileSync(file, `{"n":1,"pad":"${'x'.repeat(25 * 1024 * 1024)}"}\n`);
  let runs = 0;
  const c = counter();
  setIndexOffloader(async () => {
    runs++;
    setIndexOffloader(undefined);
    await c.read(file); // what the child process does
  });
  t.after(() => setIndexOffloader(undefined));
  assert.deepEqual(await c.read(file), [1]);
  assert.equal(runs, 1);
  assert.equal(c.take(), 1);
});

test('events survive encoding', () => {
  const base: UsageEvent = {
    tool: 'codex', id: 'a', timestamp: 1_790_000_000_123, sessionId: 's', rootSessionId: 'r', isSubagent: false, project: '/p', model: 'm',
    inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, cacheWrite1hTokens: 1, reasoningTokens: 1, costUSD: 0,
  };
  const events: UsageEvent[] = [
    base,
    { ...base, id: 'b', isSubagent: true, provider: 'openai', speed: 'fast', recordedCostUSD: 0, durationMs: 12.5, webSearchRequests: 2 },
    { ...base, id: 'c', recordedCostUSD: 0.1234567, model: 'n' },
  ];
  assert.deepEqual(decodeEvents(encodeEvents(events)), events);
  assert.deepEqual(decodeEvents(encodeEvents([])), []);
});

// ---------------------------------------------------------------------------------------------
// The real parsers: continuing a file must give exactly what reading it whole gives.

const at = (n: number) => new Date(Date.UTC(2026, 8, 14, 10, n)).toISOString();
const SECRET = 'SECRET-PROMPT-TEXT';

const claudeLines = [
  { type: 'user', uuid: 'u1', sessionId: 's1', cwd: '/tmp/p', timestamp: at(1), message: { role: 'user', content: SECRET } },
  { type: 'assistant', uuid: 'u2', sessionId: 's1', cwd: '/tmp/p', timestamp: at(2), requestId: 'q1', message: { id: 'm1', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: SECRET } }], usage: { input_tokens: 5, output_tokens: 6 } } },
  // the same request, split over a second line, then a new one
  { type: 'assistant', uuid: 'u3', sessionId: 's1', cwd: '/tmp/p', timestamp: at(3), requestId: 'q1', message: { id: 'm1', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: SECRET }], usage: { input_tokens: 5, output_tokens: 6 } } },
  { type: 'summary', summary: 'A title' },
  { type: 'assistant', uuid: 'u4', sessionId: 's1', cwd: '/tmp/p/sub', timestamp: at(4), requestId: 'q2', message: { id: 'm2', model: 'claude-opus-4-5', content: [], usage: { input_tokens: 7, output_tokens: 8, cache_read_input_tokens: 9 } } },
];

const usage = (n: number) => ({ input_tokens: n, output_tokens: n, total_tokens: 2 * n });
const codexLines = [
  { type: 'session_meta', payload: { id: '019a0000-0000-7000-8000-000000000001', cwd: '/tmp/c', model_provider: 'openai', base_instructions: SECRET, extra: SECRET } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: 'a', note: SECRET } },
  { type: 'turn_context', payload: { turn_id: 'a', model: 'gpt-5.4', cwd: '/tmp/c', user_instructions: SECRET } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: SECRET } },
  { type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: SECRET } },
  { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: SECRET + 'x'.repeat(600) } },
  { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage(10), note: SECRET }, rate_limits: { primary: { used_percent: 5, window_minutes: 300, resets_at: 1_790_000_000 }, plan_type: 'pro' } } },
  { type: 'something_new', payload: { type: 'mystery', text: SECRET }, text: SECRET },
  { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage(25) }, rate_limits: { primary: { used_percent: 9, window_minutes: 300, resets_at: 1_790_000_000 }, plan_type: 'pro' } } },
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'a', duration_ms: 1500, last_agent_message: SECRET } },
].map((l, i) => ({ timestamp: at(i), ordinal: i, ...l }));

const cases: Array<{ tool: ToolId; file: string; lines: object[] }> = [
  { tool: 'claude-code', file: 'projects/-tmp-p/s1.jsonl', lines: claudeLines },
  { tool: 'codex', file: 'sessions/2026/09/14/rollout-2026-09-14T10-00-00-019a0000-0000-7000-8000-000000000001.jsonl', lines: codexLines },
];

for (const { tool, file, lines } of cases) {
  test(`${tool}: following a growing log matches reading it whole, and keeps no text`, async (t) => {
    const dir = await setup(t);
    const root = path.join(dir, 'root');
    const log = path.join(root, file);
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, '');
    const paths: LoadOptions['paths'] = { [tool]: [root] };
    const load = async () => {
      const { pricing: _, ...rest } = await loadUsage({ tools: [tool], paths, offline: true });
      return rest;
    };
    const text = lines.map((l) => JSON.stringify(l) + '\n').join('');
    // in awkward pieces: mid-line, and a multiple of nothing in particular
    for (let from = 0; from < text.length; from += 211) {
      appendFileSync(log, text.slice(from, from + 211));
      await load();
    }
    const followed = await load();
    process.env.CLAUSAGE_NO_INDEX = '1';
    const whole = await load().finally(() => delete process.env.CLAUSAGE_NO_INDEX);
    assert.ok(followed.events.length >= 2);
    assert.deepEqual(followed, whole);
    await closeIndex();
    const stored = readFileSync(indexFile()).toString('latin1');
    assert.ok(stored.includes('s1') || stored.includes('019a0000'), 'something was indexed');
    assert.ok(!stored.includes(SECRET), 'no text in the index');
  });
}
