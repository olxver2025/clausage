/**
 * Google Antigravity (`antigravity` / `agy`) usage parser. See docs/formats/antigravity.md.
 *
 * Sources under `<antigravity>` = `$ANTIGRAVITY_HOME`, `$AGY_HOME`, or `~/.gemini/antigravity`
 * and `~/.gemini/antigravity-cli`:
 *   - `brain/<conversation-id>/.system_generated/logs/transcript.jsonl` (compact transcript;
 *     falls back to `transcript_full.jsonl` when `transcript.jsonl` is absent)
 *   - `conversation_summaries.db` (optional SQLite index for session title, workspace path,
 *     and parent/subagent hierarchy)
 *
 * Each `PLANNER_RESPONSE` record in `transcript.jsonl` carries disjoint token counters:
 *   `input_tokens` (uncached input), `cache_read_tokens` (cached prompt), `output_tokens`
 *   (output incl. thinking), plus `model`, `created_at`, `step_index`, and `tool_calls`.
 *
 * PRIVACY: JSONL lines are mapped as they stream to ids, types, timestamps, model names,
 * token numbers, and tool-call counts and names; `content`, `thinking`, and `tool_calls[].args`
 * are dropped immediately. Only `conversation_summaries` metadata columns (`conversation_id`,
 * `title`, `workspace_uris`, `parent_conversation_id`, `nesting_depth`) and `conversation_parents`
 * are selected from `conversation_summaries.db`; `preview`, `raw_summary`, and `conversations_fts`
 * are never read. Other files under `<antigravity>` (state protos, credentials, settings, etc.)
 * are never opened.
 */
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonlIndexed } from '../file-index.js';
import type { LoadOptions, ParseResult, SessionInfo, ToolParser, UsageEvent } from '../types.js';
import { providerOf } from './model-provider.js';
import { getSqlite, openReadOnly, tableColumns } from './sqlite-util.js';
import {
  computeActiveMs,
  countToolCall,
  envPaths,
  homeDir,
  mapLimit,
  normalizePath,
  num,
  toEpochMs,
  toolCallName,
  toolCallsRecord,
} from './util.js';

const TOOL = 'antigravity' as const;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function ms(v: unknown): number {
  if (v === null || v === undefined || v === '') return 0;
  const t = toEpochMs(v);
  return Number.isFinite(t) && t > 0 ? t : 0;
}

function statOrNull(p: string) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

interface ConvMeta {
  title?: string;
  project: string;
  parentId?: string;
  nestingDepth: number;
}

interface LiteStep {
  /** the record's step_index */
  step?: number;
  type: string;
  source?: string;
  ts: number;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  toolCalls: number;
  toolNames: string[];
}

function defaultPaths(): string[] {
  const env = envPaths('ANTIGRAVITY_HOME') ?? envPaths('AGY_HOME');
  if (env) return env.map(normalizePath);
  const home = homeDir();
  return [
    normalizePath(join(home, '.gemini', 'antigravity')),
    normalizePath(join(home, '.gemini', 'antigravity-cli')),
  ];
}

/** Resolve a root to `{ rootDir, brainDir }`: accepts `<antigravity>` or `<antigravity>/brain`. */
function resolveRoot(root: string): { rootDir: string; brainDir: string } | null {
  const direct = join(root, 'brain');
  if (statOrNull(direct)?.isDirectory()) return { rootDir: root, brainDir: direct };
  if (basename(root) === 'brain' && statOrNull(root)?.isDirectory()) {
    return { rootDir: dirname(root), brainDir: root };
  }
  return null;
}

/** Strip Antigravity thinking-level suffixes (e.g. `gemini-4-neon-medium` -> `gemini-4-neon`). */
export function normalizeAntigravityModel(raw: string): string {
  let m = raw.trim();
  if (/^(?:(?:google|gemini|vertex_ai)\/)?gemini-/i.test(m)) {
    m = m.replace(/^((?:(?:google|gemini|vertex_ai)\/)?gemini-)4\.0-/i, '$14-');
    m = m.replace(/-(?:minimal|low|medium|high|max)$/i, '');
  } else if (/^(?:anthropic\/)?claude-/i.test(m)) {
    m = m.replace(/-(?:minimal|low|medium|high|max)$/i, '');
  }
  return m;
}

/** Extract the first local workspace path from Antigravity's `workspace_uris` JSON array. */
export function parseWorkspaceUris(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let uris: unknown;
  try {
    uris = JSON.parse(raw);
  } catch {
    return '';
  }
  if (!Array.isArray(uris)) return '';
  for (const u of uris) {
    if (typeof u !== 'string' || !u) continue;
    if (u.startsWith('file://')) {
      try {
        return normalizePath(fileURLToPath(u));
      } catch {
        continue;
      }
    }
    if (u.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(u)) return normalizePath(u);
  }
  return '';
}

async function readSummariesDb(
  dbPath: string,
  warn: (m: string) => void,
): Promise<{ meta: Map<string, ConvMeta>; parents: Map<string, string> }> {
  const meta = new Map<string, ConvMeta>();
  const parents = new Map<string, string>();
  if (!statOrNull(dbPath)?.isFile()) return { meta, parents };

  const sqlite = await getSqlite();
  if (!sqlite) {
    warn('antigravity: node:sqlite is unavailable (Node >= 22.5 needed); conversation_summaries.db skipped');
    return { meta, parents };
  }
  const opened = openReadOnly(sqlite, dbPath, 'antigravity', warn);
  if (!opened) return { meta, parents };

  try {
    const cols = tableColumns(opened.db, 'conversation_summaries');
    if (cols.has('conversation_id')) {
      const sel = (c: string, fallback = "''") => (cols.has(c) ? c : `${fallback} AS ${c}`);
      const sql = `SELECT conversation_id, ${sel('title')}, ${sel('workspace_uris')}, ${sel('parent_conversation_id')}, ${sel('nesting_depth', '0')} FROM conversation_summaries`;
      const rows = opened.db.prepare(sql).all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const id = str(r.conversation_id);
        if (!id) continue;
        const parentId = str(r.parent_conversation_id);
        const nestingDepth = typeof r.nesting_depth === 'number' && Number.isFinite(r.nesting_depth) ? r.nesting_depth : 0;
        meta.set(id, {
          title: str(r.title),
          project: parseWorkspaceUris(r.workspace_uris),
          parentId,
          nestingDepth,
        });
        if (parentId) parents.set(id, parentId);
      }
    }

    const pCols = tableColumns(opened.db, 'conversation_parents');
    if (pCols.has('conversation_id') && pCols.has('parent_id')) {
      const rows = opened.db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const id = str(r.conversation_id);
        const pid = str(r.parent_id);
        if (id && pid && !parents.has(id)) parents.set(id, pid);
      }
    }
  } catch (err) {
    warn(`antigravity: cannot read ${dbPath}: ${(err as Error).message}`);
  } finally {
    opened.cleanup();
  }
  return { meta, parents };
}

function resolveRootSessionId(sessionId: string, parents: ReadonlyMap<string, string>): string {
  let cur = sessionId;
  const seen = new Set<string>([cur]);
  for (;;) {
    const p = parents.get(cur);
    if (!p || seen.has(p)) return cur;
    seen.add(p);
    cur = p;
  }
}

function mapStep(v: unknown): LiteStep | undefined {
  if (!isObj(v)) return undefined;
  const type = str(v.type) ?? '';
  const source = str(v.source);
  const ts = ms(v.created_at ?? v.timestamp);
  const step = typeof v.step_index === 'number' && Number.isFinite(v.step_index) ? v.step_index : undefined;
  const toolCallsRaw = Array.isArray(v.tool_calls) ? v.tool_calls : [];
  const toolNames: string[] = [];
  for (const c of toolCallsRaw) {
    const name = isObj(c) ? toolCallName(c.name) : undefined;
    if (name) toolNames.push(name);
  }
  return {
    step,
    type,
    source,
    ts,
    model: str(v.model),
    inputTokens: num(v.input_tokens),
    outputTokens: num(v.output_tokens),
    cacheReadTokens: num(v.cache_read_tokens),
    cacheWriteTokens: num(v.cache_write_tokens ?? v.cache_creation_tokens),
    reasoningTokens: num(v.reasoning_tokens ?? v.thinking_tokens ?? v.thoughts_tokens),
    toolCalls: toolCallsRaw.length,
    toolNames,
  };
}

function transcriptFileFor(convDir: string): string | null {
  const logsDir = join(convDir, '.system_generated', 'logs');
  const compact = join(logsDir, 'transcript.jsonl');
  if (statOrNull(compact)?.isFile()) return compact;
  const full = join(logsDir, 'transcript_full.jsonl');
  if (statOrNull(full)?.isFile()) return full;
  return null;
}

async function load(opts: LoadOptions): Promise<ParseResult> {
  const warn = opts.warn ?? (() => {});
  const roots = [...new Set((opts.paths?.antigravity?.length ? opts.paths.antigravity : defaultPaths()).map(normalizePath))];
  const result: ParseResult = { tool: TOOL, events: [], sessions: [], historical: [], sources: [] };
  const events = new Map<string, UsageEvent>();
  const sessions = new Map<string, SessionInfo>();
  const seenBrains = new Set<string>();
  const inRange = (t: number) =>
    !(opts.since !== undefined && t < opts.since) && !(opts.until !== undefined && t > opts.until);

  for (const rawRoot of roots) {
    const resolved = resolveRoot(rawRoot);
    if (!resolved || seenBrains.has(resolved.brainDir)) continue;
    seenBrains.add(resolved.brainDir);

    let convIds: string[] = [];
    try {
      convIds = readdirSync(resolved.brainDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
    } catch {
      continue;
    }

    const { meta, parents } = await readSummariesDb(join(resolved.rootDir, 'conversation_summaries.db'), warn);
    const items: Array<{ convId: string; file: string }> = [];
    for (const convId of convIds) {
      const file = transcriptFileFor(join(resolved.brainDir, convId));
      if (file) items.push({ convId, file });
    }
    if (!items.length) continue;
    result.sources.push(resolved.rootDir);

    const parsed = await mapLimit(items, 8, async ({ convId, file }) => {
      if (opts.since !== undefined) {
        const st = statOrNull(file);
        if (st && st.mtimeMs < opts.since) return null;
      }
      try {
        return { convId, steps: await readJsonlIndexed('antigravity/1', file, mapStep) };
      } catch (err) {
        warn(`antigravity: cannot read ${file}: ${(err as Error).message}`);
        return null;
      }
    });

    for (const item of parsed) {
      if (!item || !item.steps.length) continue;
      const { convId, steps } = item;
      const infoMeta = meta.get(convId);
      const rootSessionId = resolveRootSessionId(convId, parents);
      const isSubagent = rootSessionId !== convId || (infoMeta?.nestingDepth ?? 0) > 0;
      const project = infoMeta?.project || meta.get(rootSessionId)?.project || '';

      // Dedupe steps by stepKey (last write wins, keeping earlier model/ts if omitted)
      const deduped = new Map<string, LiteStep>();
      for (const [i, st] of steps.entries()) {
        const key = st.step === undefined ? `line-${i}` : String(st.step);
        const prev = deduped.get(key);
        if (prev) {
          st.model ??= prev.model;
          st.ts ||= prev.ts;
          st.toolCalls = Math.max(st.toolCalls, prev.toolCalls);
          if (prev.toolNames.length > st.toolNames.length) st.toolNames = prev.toolNames;
        }
        deduped.set(key, st);
      }

      const models = new Set<string>();
      const stamps: number[] = [];
      let userMessages = 0;
      let assistantMessages = 0;
      let toolCalls = 0;
      const toolNames = new Map<string, number>();

      for (const [stepKey, st] of deduped) {
        if (st.ts) stamps.push(st.ts);
        if (st.type === 'USER_INPUT' || st.source === 'USER_EXPLICIT') {
          userMessages++;
          continue;
        }
        if (st.type === 'PLANNER_RESPONSE') {
          assistantMessages++;
        }
        toolCalls += st.toolCalls;
        for (const name of st.toolNames) countToolCall(toolNames, name);

        const totalTokens = st.inputTokens + st.outputTokens + st.cacheReadTokens + st.cacheWriteTokens;
        if (totalTokens === 0) continue;

        const model = st.model ? normalizeAntigravityModel(st.model) : 'unknown';
        models.add(model);
        const ts = st.ts || stamps[0] || 0;
        const id = `antigravity:${convId}:${stepKey}`;
        if (!inRange(ts) || events.has(id)) continue;

        events.set(id, {
          tool: TOOL,
          id,
          timestamp: ts,
          sessionId: convId,
          rootSessionId,
          isSubagent,
          project,
          model,
          provider: providerOf(model) ?? 'google',
          inputTokens: st.inputTokens,
          outputTokens: st.outputTokens,
          cacheReadTokens: st.cacheReadTokens,
          cacheWriteTokens: st.cacheWriteTokens,
          cacheWrite1hTokens: 0,
          reasoningTokens: st.reasoningTokens,
          costUSD: 0,
        });
      }

      if (!stamps.length && !assistantMessages && !userMessages) continue;
      const startedAt = stamps.reduce((a, b) => (a === 0 || b < a ? b : a), 0);
      const endedAt = stamps.reduce((a, b) => (b > a ? b : a), startedAt);
      if (opts.since !== undefined && endedAt < opts.since) continue;
      if (opts.until !== undefined && startedAt > opts.until) continue;
      if (sessions.has(convId)) continue;

      const sessionInfo: SessionInfo = {
        tool: TOOL,
        sessionId: convId,
        rootSessionId,
        isSubagent,
        project,
        startedAt,
        endedAt,
        activeMs: computeActiveMs(stamps),
        userMessages,
        assistantMessages,
        toolCalls,
        turns: userMessages,
        models: [...models],
      };
      const byName = toolCallsRecord(toolNames);
      if (byName) sessionInfo.toolCallsByName = byName;
      if (infoMeta?.title) sessionInfo.title = infoMeta.title;
      sessions.set(convId, sessionInfo);
    }
  }

  result.events = [...events.values()].sort((a, b) => a.timestamp - b.timestamp);
  result.sessions = [...sessions.values()].sort((a, b) => a.startedAt - b.startedAt);
  return result;
}

export const antigravityParser: ToolParser = {
  tool: TOOL,
  defaultPaths,
  load,
};
