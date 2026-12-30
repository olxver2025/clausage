import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { antigravityParser, normalizeAntigravityModel, parseWorkspaceUris } from './antigravity.js';
import { getSqlite } from './sqlite-util.js';
import { loadUsage } from '../loader.js';

const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);
const iso = (t: number) => new Date(t).toISOString();

function writeTranscript(root: string, convId: string, lines: unknown[], fileName = 'transcript.jsonl'): void {
  const dir = join(root, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, fileName), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

test('normalizeAntigravityModel strips thinking levels without breaking base model names', () => {
  assert.equal(normalizeAntigravityModel('gemini-4-neon-minimal'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel('gemini-4-neon-low'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel('gemini-4-neon-medium'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel('gemini-4-neon-high'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel('gemini-4-neon-max'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel('gemini-4.0-carbon-high'), 'gemini-4-carbon');
  assert.equal(normalizeAntigravityModel('claude-opus-5-5-high'), 'claude-opus-5-5');
  assert.equal(normalizeAntigravityModel('gpt-5.1-codex-max'), 'gpt-5.1-codex-max');
  assert.equal(normalizeAntigravityModel('mistral-medium'), 'mistral-medium');
});

test('parseWorkspaceUris extracts file:// and absolute paths', () => {
  assert.equal(parseWorkspaceUris('["file:///Users/alice/repo"]'), '/Users/alice/repo');
  assert.equal(parseWorkspaceUris('["https://example.com","file:///tmp/my%20proj"]'), '/tmp/my proj');
  assert.equal(parseWorkspaceUris('["/var/work/app"]'), '/var/work/app');
  assert.equal(parseWorkspaceUris(''), '');
  assert.equal(parseWorkspaceUris('not-json'), '');
});

test('antigravity parser: transcripts, summaries DB, subagents, tool calls, privacy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clausage-antigravity-test-'));
  try {
    const root = join(dir, 'antigravity');
    mkdirSync(join(root, 'brain'), { recursive: true });
    // Unrelated files under root must never be opened
    writeFileSync(join(root, 'installation_id'), 'secret-install-id');

    const rootId = 'conv-root-1';
    const subId = 'conv-sub-1';
    const fullOnlyId = 'conv-full-2';

    const sqlite = await getSqlite();
    if (sqlite) {
      const db = new sqlite.DatabaseSync(join(root, 'conversation_summaries.db')) as unknown as {
        exec(sql: string): void;
        prepare(sql: string): { run(...params: unknown[]): unknown };
        close(): void;
      };
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          preview TEXT NOT NULL DEFAULT '',
          workspace_uris TEXT NOT NULL DEFAULT '[]',
          parent_conversation_id TEXT NOT NULL DEFAULT '',
          nesting_depth INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE conversation_parents (
          conversation_id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL
        );
      `);
      const ins = db.prepare(
        'INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?,?,?,?,?,?)',
      );
      ins.run(rootId, 'Add Antigravity tracking', 'SECRET_PREVIEW_TEXT', '["file:///synthetic/clausage"]', '', 0);
      ins.run(subId, 'Subagent research', 'SECRET_SUB_PREVIEW', '[]', rootId, 1);
      ins.run(fullOnlyId, 'Full transcript only', 'SECRET_FULL_PREVIEW', '["file:///synthetic/other"]', '', 0);
      db.close();
    }

    writeTranscript(root, rootId, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: iso(T0),
        content: 'SECRET_USER_PROMPT_DO_NOT_LEAK',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(T0 + 5_000),
        model: 'gemini-4-neon-medium',
        input_tokens: 14_000,
        cache_read_tokens: 0,
        output_tokens: 200,
        thinking: 'SECRET_THINKING_TEXT',
        tool_calls: [
          { name: 'read_file', args: { Path: 'SECRET_ARG_PATH' } },
          { name: 'run_command', args: { CommandLine: 'SECRET_CMD' } },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: iso(T0 + 8_000),
        content: 'SECRET_TOOL_OUTPUT',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(T0 + 15_000),
        model: 'gemini-4-neon-high',
        input_tokens: 3_000,
        cache_read_tokens: 12_000,
        output_tokens: 450,
        tool_calls: [{ name: 'read_file', args: { Path: 'SECRET_ARG_2' } }],
      },
    ]);

    writeTranscript(root, subId, [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(T0 + 20_000),
        model: 'gemini-4-hydrogen-low',
        input_tokens: 5_000,
        cache_read_tokens: 1_000,
        output_tokens: 100,
      },
    ]);

    // Fallback to transcript_full.jsonl when transcript.jsonl is absent
    writeTranscript(
      root,
      fullOnlyId,
      [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: iso(T0 + 60_000),
          content: 'hello',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: iso(T0 + 65_000),
          model: 'gemini-4-carbon-high',
          input_tokens: 2_000,
          cache_read_tokens: 500,
          output_tokens: 300,
        },
      ],
      'transcript_full.jsonl',
    );

    const warnings: string[] = [];
    const r = await antigravityParser.load({ paths: { antigravity: [root] }, warn: (m) => warnings.push(m) });
    assert.equal(r.tool, 'antigravity');
    assert.deepEqual(warnings, []);
    assert.equal(r.sources.length, 1);
    assert.equal(r.events.length, 4);
    assert.equal(r.sessions.length, 3);

    const e1 = r.events.find((e) => e.id === `antigravity:${rootId}:1`)!;
    assert.equal(e1.model, 'gemini-4-neon');
    assert.equal(e1.provider, 'google');
    assert.equal(e1.inputTokens, 14_000);
    assert.equal(e1.cacheReadTokens, 0);
    assert.equal(e1.outputTokens, 200);
    assert.equal(e1.isSubagent, false);
    assert.equal(e1.rootSessionId, rootId);

    const e2 = r.events.find((e) => e.id === `antigravity:${rootId}:3`)!;
    assert.equal(e2.model, 'gemini-4-neon');
    assert.equal(e2.inputTokens, 3_000);
    assert.equal(e2.cacheReadTokens, 12_000);
    assert.equal(e2.outputTokens, 450);

    const rootSess = r.sessions.find((s) => s.sessionId === rootId)!;
    assert.equal(rootSess.userMessages, 1);
    assert.equal(rootSess.assistantMessages, 2);
    assert.equal(rootSess.toolCalls, 3);
    assert.deepEqual(rootSess.toolCallsByName, { read_file: 2, run_command: 1 });
    assert.deepEqual(rootSess.models, ['gemini-4-neon']);

    if (sqlite) {
      assert.equal(rootSess.title, 'Add Antigravity tracking');
      assert.equal(rootSess.project, '/synthetic/clausage');
      const subSess = r.sessions.find((s) => s.sessionId === subId)!;
      assert.equal(subSess.isSubagent, true);
      assert.equal(subSess.rootSessionId, rootId);
      assert.equal(subSess.project, '/synthetic/clausage');
    }

    // End-to-end costing with Gemini 4 pricing (offline, embedded snapshot)
    const loaded = await loadUsage({
      tools: ['antigravity'],
      paths: { antigravity: [root] },
      offline: true,
    });
    assert.equal(loaded.events.length, 4);
    assert.ok(loaded.events.every((e) => !e.costUnknown && e.costUSD > 0));
    assert.deepEqual(loaded.warnings, []);

    // Privacy: none of the secret strings may appear anywhere in the parsed output
    const serialized = JSON.stringify(r);
    for (const secret of ['SECRET_USER_PROMPT', 'SECRET_THINKING', 'SECRET_ARG', 'SECRET_CMD', 'SECRET_TOOL_OUTPUT', 'SECRET_PREVIEW']) {
      assert.ok(!serialized.includes(secret), `leaked ${secret}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('antigravity parser: env override and missing dir', async () => {
  const prevA = process.env.ANTIGRAVITY_HOME;
  const prevG = process.env.AGY_HOME;
  try {
    process.env.ANTIGRAVITY_HOME = '/tmp/custom-agy';
    delete process.env.AGY_HOME;
    assert.deepEqual(antigravityParser.defaultPaths(), ['/tmp/custom-agy']);

    delete process.env.ANTIGRAVITY_HOME;
    process.env.AGY_HOME = '/tmp/custom-agy-2';
    assert.deepEqual(antigravityParser.defaultPaths(), ['/tmp/custom-agy-2']);
  } finally {
    if (prevA === undefined) delete process.env.ANTIGRAVITY_HOME;
    else process.env.ANTIGRAVITY_HOME = prevA;
    if (prevG === undefined) delete process.env.AGY_HOME;
    else process.env.AGY_HOME = prevG;
  }

  const r = await antigravityParser.load({ paths: { antigravity: ['/nonexistent/antigravity/dir'] } });
  assert.deepEqual(r.events, []);
  assert.deepEqual(r.sessions, []);
  assert.deepEqual(r.sources, []);
});

test('antigravity parser: a transcript that grew reads the same with and without the index', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clausage-antigravity-index-'));
  try {
    const step = (n: number, extra: Record<string, unknown> = {}) => ({ type: 'PLANNER_RESPONSE', created_at: iso(T0 + n * 1000), model: 'gemini-4-neon-low', input_tokens: 100 + n, output_tokens: 10, ...extra });
    // steps 0 and 1 are numbered; the others only have their position in the file
    writeTranscript(dir, 'c1', [step(0, { step_index: 0 }), step(1, { step_index: 1 }), step(2)]);
    const load = () => antigravityParser.load({ paths: { antigravity: [dir] } });
    assert.equal((await load()).events.length, 3);
    // step 1 again (replaces it) and a new one
    appendFileSync(join(dir, 'brain', 'c1', '.system_generated', 'logs', 'transcript.jsonl'), `${JSON.stringify(step(1, { step_index: 1, output_tokens: 99 }))}\n${JSON.stringify(step(4))}\n`);
    const grown = await load();
    assert.deepEqual(grown.events.map((e) => [e.id, e.outputTokens]), [
      ['antigravity:c1:0', 10],
      ['antigravity:c1:1', 99],
      ['antigravity:c1:line-2', 10],
      ['antigravity:c1:line-4', 10],
    ]);
    process.env.CLAUSAGE_NO_INDEX = '1';
    assert.deepEqual(await load(), grown);
  } finally {
    delete process.env.CLAUSAGE_NO_INDEX;
    rmSync(dir, { recursive: true, force: true });
  }
});
