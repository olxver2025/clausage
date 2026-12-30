/**
 * Codex CLI / Codex Desktop parser.
 *
 * Source of truth: rollout JSONL files (often zstd-compressed) under
 *   <CODEX_HOME | ~/.codex>/sessions/** and <root>/archived_sessions/**.
 * See docs/formats/codex.md.
 *
 * Token method (validated to the token against the reference totals):
 * - Per file, when the thread has its own `token_usage_record` lines, sum their per-response
 *   `usage` (deduped globally by response_id). These also capture remote compaction calls.
 * - Otherwise (older rollouts), use `event_msg/token_count` cumulative `total_token_usage`
 *   deltas, treating copied parent history (ordinal < subagent_history_start_ordinal, or any
 *   snapshot before the first own task_started) as a baseline, skipping unchanged re-emissions,
 *   and adding compaction usage from `compacted.latest_token_usage_record`.
 *
 * Normalisation: input_tokens includes cached (and cache-write) tokens, output_tokens includes
 * reasoning. inputTokens = input - cached - cacheWrite, cacheReadTokens = cached,
 * outputTokens = output, reasoningTokens informational.
 *
 * PRIVACY: only metadata and numbers are extracted. Message text, instructions, tool
 * arguments/outputs and credit balances are never read into results; of a tool call only its
 * name (and MCP namespace) is kept. Titles (from the state
 * SQLite `threads.title` or session_index.jsonl `thread_name`) are kept as session titles.
 */
import { statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { codexUsageHistoryFile, readCodexUsageHistory } from '../codex-usage.js';
import { decodeEvents, encodeEvents, type EventColumns } from '../event-codec.js';
import { readIndexed, type IndexedReader, type ReadResult } from '../file-index.js';
import type {
  LoadOptions,
  ParseResult,
  SessionInfo,
  ToolParser,
  UsageEvent, LimitHit, LimitSnapshot, LimitWindow } from '../types.js';
import {
  computeActiveMs,
  countToolCall,
  envPaths,
  exists,
  homeDir,
  normalizePath,
  readJsonlFile,
  scanLines,
  toEpochMs,
  toolCallName,
  toolCallsRecord,
  walkFiles,
} from './util.js';

const TOOL = 'codex' as const;
const ROLLOUT_RE = /^rollout-.*\.jsonl(\.zst)?$/i;
const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i;
const TOOL_CALL_TYPES = new Set([
  'function_call',
  'custom_tool_call',
  'local_shell_call',
  'web_search_call',
  'tool_search_call',
]);

type Obj = Record<string, unknown>;

/** Item types that carry no name field: the type itself names the built-in tool. */
const UNNAMED_CALL_NAMES: Record<string, string> = {
  local_shell_call: 'local_shell',
  web_search_call: 'web_search',
  tool_search_call: 'tool_search',
};

/**
 * The name of a tool-call response item. MCP tools are recorded as `name` within an
 * `mcp__<server>` namespace and are reported as `mcp__<server>__<tool>`, as Claude Code names them.
 */
function codexToolName(type: string, p: Obj): string | undefined {
  const name = toolCallName(p.name);
  if (!name) return UNNAMED_CALL_NAMES[type];
  const ns = toolCallName(p.namespace);
  if (ns && ns.startsWith('mcp__') && !name.startsWith('mcp__')) {
    return toolCallName(ns.endsWith('__') ? ns + name : `${ns}__${name}`);
  }
  return name;
}

interface Usage {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  total: number;
}

/** Thread metadata from the state SQLite / session_index.jsonl (no usage). */
export interface CodexThreadMeta {
  title?: string;
  cwd?: string;
  model?: string;
  provider?: string;
}

interface Line {
  timestamp?: string;
  ordinal?: number;
  type?: string;
  payload?: unknown;
}

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function n(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function readUsage(v: unknown): Usage | null {
  if (!isObj(v)) return null;
  const input = n(v.input_tokens);
  const output = n(v.output_tokens);
  return {
    input,
    cached: n(v.cached_input_tokens),
    cacheWrite: n(v.cache_write_input_tokens),
    output,
    reasoning: n(v.reasoning_output_tokens),
    total: typeof v.total_tokens === 'number' ? v.total_tokens : input + output,
  };
}

function subUsage(a: Usage, b: Usage): Usage {
  const d = (x: number, y: number) => Math.max(0, x - y);
  return {
    input: d(a.input, b.input),
    cached: d(a.cached, b.cached),
    cacheWrite: d(a.cacheWrite, b.cacheWrite),
    output: d(a.output, b.output),
    reasoning: d(a.reasoning, b.reasoning),
    total: d(a.total, b.total),
  };
}

function isEmptyUsage(u: Usage): boolean {
  return u.input === 0 && u.output === 0 && u.cached === 0 && u.cacheWrite === 0;
}

/** Context shared across files during one load (global dedupe + enrichment). */
export interface CodexParseContext {
  seenResponseIds: Set<string>;
  threadMeta?: Map<string, CodexThreadMeta>;
}

export interface CodexParseOptions {
  /** testing / validation only: ignore token_usage_record and use the token_count method */
  forceTokenCount?: boolean;
  /** file id from the file name, used when session_meta is missing */
  fileId?: string;
}

export interface CodexFileResult {
  events: UsageEvent[];
  session: SessionInfo | null;
  method: 'records' | 'token_count' | 'none';
}

function threadSourceIsSub(meta: Obj): boolean {
  const ts = str(meta.thread_source);
  if (ts && ts !== 'user') return true;
  const src = meta.source;
  return isObj(src) && 'subagent' in src;
}

/**
 * One rollout on its own: everything that doesn't depend on other files (response ids already counted
 * elsewhere) or on the thread database (title, and fallbacks for a missing cwd, model or provider).
 */
export interface CodexRollout {
  events: UsageEvent[];
  session: SessionInfo | null;
  method: CodexFileResult['method'];
  /** parsed lines, to pick the most complete of several copies */
  lineCount: number;
  /** every response id this rollout accounts for, in order */
  responseIds: string[];
  /** ids of `events` that stand for a response id (`codex:<response id>`) */
  responseEvents: Set<string>;
  /** models named by the rollout's own turn contexts */
  contextModels: string[];
  /** the rollout itself doesn't say; the thread database may */
  missing: { cwd: boolean; provider: boolean };
  rates: RateColumns;
}

/** Placeholder for a model only the thread database can name; never leaves this module. */
const UNRESOLVED_MODEL = '\u0000unresolved';

/**
 * Parse one rollout's lines into usage events and one session. Pure (apart from ctx dedupe).
 */
export function parseCodexRolloutLines(
  rawLines: unknown[],
  ctx: CodexParseContext,
  opts: CodexParseOptions = {},
): CodexFileResult {
  return resolveRollout(foldRollout(rawLines, opts), ctx);
}

/** Apply the cross-file context to a rollout. Mutates and returns its events and session. */
function resolveRollout(r: CodexRollout, ctx: CodexParseContext): CodexFileResult {
  const { session } = r;
  if (!session) return { events: [], session: null, method: 'none' };
  const tmeta = ctx.threadMeta?.get(session.sessionId);
  const counted = new Set<string>();
  for (const id of r.responseIds) {
    if (ctx.seenResponseIds.has(id)) counted.add(`codex:${id}`);
    else ctx.seenResponseIds.add(id);
  }
  const events = counted.size ? r.events.filter((e) => !(counted.has(e.id) && r.responseEvents.has(e.id))) : r.events;
  const project = r.missing.cwd && tmeta?.cwd ? normalizePath(tmeta.cwd) : undefined;
  if (project !== undefined) session.project = project;
  const provider = r.missing.provider ? tmeta?.provider : undefined;
  const models = new Set<string>();
  for (const e of events) {
    if (e.model === UNRESOLVED_MODEL) e.model = tmeta?.model ?? 'unknown';
    if (project !== undefined) e.project = project;
    if (provider) e.provider = provider;
    models.add(e.model);
  }
  for (const m of r.contextModels) models.add(m);
  session.models = [...models];
  if (tmeta?.title) session.title = tmeta.title;
  return { events, session, method: r.method === 'records' ? 'records' : events.length ? 'token_count' : 'none' };
}

/** Reduce one rollout's lines, independent of every other file. */
function foldRollout(rawLines: unknown[], opts: CodexParseOptions = {}): CodexRollout {
  const lines: Line[] = [];
  for (const l of rawLines) if (isObj(l)) lines.push(l as Line);
  const rates = collectRates(lines);
  const responseIds: string[] = [];
  const responseEvents = new Set<string>();
  const seenResponseIds = new Set<string>();
  const none: CodexRollout = {
    events: [],
    session: null,
    method: 'none',
    lineCount: rawLines.length,
    responseIds,
    responseEvents,
    contextModels: [],
    missing: { cwd: false, provider: false },
    rates,
  };
  if (lines.length === 0) return none;

  const ord = (l: Line, i: number) => (typeof l.ordinal === 'number' ? l.ordinal : i);

  // The first session_meta is this thread's; a later one (ordinal 1 in forks) is the parent's.
  let meta: Obj = {};
  for (const l of lines) {
    if (l.type === 'session_meta' && isObj(l.payload)) {
      meta = l.payload;
      break;
    }
  }
  const threadId = str(meta.id) ?? opts.fileId;
  if (!threadId) return none;
  const rootId = str(meta.session_id) ?? threadId;
  const isSubagent = rootId !== threadId || threadSourceIsSub(meta);

  // Copied-history prefix: ordinal < subagent_history_start_ordinal (ignored when past EOF).
  let maxOrd = -1;
  lines.forEach((l, i) => {
    maxOrd = Math.max(maxOrd, ord(l, i));
  });
  let startOrd = n(meta.subagent_history_start_ordinal);
  if (startOrd > maxOrd) startOrd = 0;

  // Pass 1: turn_id -> model / cwd over the whole file (compaction records precede turn_context).
  const turnModel = new Map<string, string>();
  const turnCwd = new Map<string, string>();
  let hasOwnRecords = false;
  let hasOwnTaskStarted = false;
  // Turns / responses covered by this thread's own token_usage_record lines, and the position
  // of the first one. A thread resumed by a newer CLI can have an older token_count-only
  // segment before it; that segment is counted with the token_count method.
  const recordTurns = new Set<string>();
  const recordIds = new Set<string>();
  let firstRecordIdx = Infinity;
  lines.forEach((l, i) => {
    const p = isObj(l.payload) ? l.payload : {};
    if (l.type === 'turn_context') {
      const tid = str(p.turn_id);
      const model = str(p.model) ?? str(isObj(p.collaboration_mode) && isObj(p.collaboration_mode.settings) ? p.collaboration_mode.settings.model : undefined);
      if (tid && model) turnModel.set(tid, model);
      if (tid && str(p.cwd)) turnCwd.set(tid, str(p.cwd)!);
    } else if (l.type === 'token_usage_record' && ord(l, i) >= startOrd) {
      const tid = str(p.thread_id);
      if (!tid || tid === threadId) {
        hasOwnRecords = true;
        if (i < firstRecordIdx) firstRecordIdx = i;
        const turn = str(p.turn_id);
        if (turn) recordTurns.add(turn);
        const rid = str(p.response_id);
        if (rid) recordIds.add(rid);
      }
    } else if (l.type === 'event_msg' && isObj(l.payload) && l.payload.type === 'task_started' && ord(l, i) >= startOrd) {
      hasOwnTaskStarted = true;
    }
  });
  const useRecords = hasOwnRecords && !opts.forceTokenCount;
  if (!useRecords) firstRecordIdx = Infinity;

  const metaCwd = str(meta.cwd);
  const provider = str(meta.model_provider);

  const events: UsageEvent[] = [];
  const timestamps: number[] = [];
  const turnIds = new Set<string>();
  let anonTurns = 0;
  let durationSum = 0;
  let hasDurations = false;
  let userMsgs = 0;
  let agentMsgs = 0;
  let legacyUser = 0;
  let legacyAgent = 0;
  let respUser = 0;
  let respAgent = 0;
  let sawItemCompleted = false;
  let sawLegacyMsg = false;
  let toolCalls = 0;
  const toolNames = new Map<string, number>();
  const seenCallIds = new Set<string>();
  const contextModels = new Set<string>();

  let curModel: string | undefined;
  let settingsModel: string | undefined;
  let worldModel: string | undefined;
  let curCwd: string | undefined;
  let serviceTier: string | undefined;
  // Without any own task_started (older rollouts did not persist it) usage starts at once;
  // otherwise a cumulative snapshot before the first own turn is an inherited fork baseline.
  // Only forked / subagent threads can carry an inherited snapshot.
  const metaCount = lines.filter((l) => l.type === 'session_meta').length;
  const mayInherit = isSubagent || startOrd > 0 || metaCount > 1 || !!str(meta.parent_thread_id) || !!str(meta.forked_from_id);
  let started = !hasOwnTaskStarted || !mayInherit;
  let curTurn: string | undefined;
  let prevTotal: Usage | null = null;
  let lastTs = NaN;
  const metaTs = toEpochMs(meta.timestamp);

  const resolveModel = (turnId?: string): string =>
    (turnId ? turnModel.get(turnId) : undefined) ??
    curModel ??
    settingsModel ??
    worldModel ??
    UNRESOLVED_MODEL;

  const recordTier = (p: Obj) => str(isObj(p.usage) ? p.usage.service_tier : undefined) ?? str(p.service_tier);
  const pushEvent = (id: string, ts: number, u: Usage, model: string, speed = serviceTier) => {
    if (isEmptyUsage(u)) return;
    const cacheRead = u.cached;
    const cacheWrite = u.cacheWrite;
    const ev: UsageEvent = {
      tool: TOOL,
      id,
      timestamp: ts,
      sessionId: threadId,
      rootSessionId: rootId,
      isSubagent,
      project: normalizePath(metaCwd ?? curCwd ?? ''),
      model,
      inputTokens: Math.max(0, u.input - cacheRead - cacheWrite),
      outputTokens: u.output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      cacheWrite1hTokens: 0,
      reasoningTokens: u.reasoning,
      costUSD: 0,
    };
    if (provider) ev.provider = provider;
    if (speed) ev.speed = speed;
    events.push(ev);
  };

  lines.forEach((l, i) => {
    const o = ord(l, i);
    const own = o >= startOrd;
    const p: Obj = isObj(l.payload) ? l.payload : {};
    const ptype = str(p.type);
    let ts = toEpochMs(l.timestamp);
    if (!Number.isFinite(ts)) ts = Number.isFinite(lastTs) ? lastTs : metaTs;

    // Model/cwd tracking happens for copied lines too (they precede our own turns).
    if (l.type === 'turn_context') {
      if (own && 'service_tier' in p) serviceTier = str(p.service_tier);
      curModel = str(p.model) ?? curModel;
      curCwd = str(p.cwd) ?? curCwd;
      if (own && str(p.turn_id)) curTurn = str(p.turn_id);
      if (own && str(p.model)) contextModels.add(str(p.model)!);
    } else if (l.type === 'world_state' && isObj(p.state)) {
      worldModel = str(p.state.model) ?? worldModel;
    } else if (l.type === 'event_msg' && ptype === 'thread_settings_applied' && isObj(p.thread_settings)) {
      settingsModel = str(p.thread_settings.model) ?? settingsModel;
      const tier = str(p.thread_settings.service_tier);
      if (own && (!p.thread_id || p.thread_id === threadId)) serviceTier = tier;
    }

    if (!own) {
      // Inherited parent history: a cumulative snapshot here is the baseline, never usage.
      if (l.type === 'event_msg' && ptype === 'token_count' && isObj(p.info)) {
        const t = readUsage(p.info.total_token_usage);
        if (t) prevTotal = t;
      }
      return;
    }
    if (Number.isFinite(ts)) {
      timestamps.push(ts);
      lastTs = ts;
    }

    switch (l.type) {
      case 'token_usage_record': {
        if (!useRecords) break;
        const tid = str(p.thread_id);
        if (tid && tid !== threadId) break;
        const u = readUsage(p.usage);
        if (!u) break;
        const rid = str(p.response_id);
        if (rid) {
          if (seenResponseIds.has(rid)) break;
          seenResponseIds.add(rid);
          responseIds.push(rid);
          responseEvents.add(`codex:${rid}`);
        }
        pushEvent(rid ? `codex:${rid}` : `codex:${threadId}:rec:${o}`, ts, u, resolveModel(str(p.turn_id)), recordTier(p));
        break;
      }
      case 'compacted': {
        // Compaction responses have their own token_usage_record in newer rollouts; only count
        // this copy in a token_count-only segment.
        if (useRecords && i > firstRecordIdx) break;
        const rec = p.latest_token_usage_record;
        const cid = str(p.compaction_response_id);
        if (!cid || !isObj(rec) || str(rec.response_id) !== cid) break;
        if (useRecords && recordIds.has(cid)) break;
        const tid = str(rec.thread_id);
        if (tid && tid !== threadId) break;
        const u = readUsage(rec.usage);
        if (!u || seenResponseIds.has(cid)) break;
        seenResponseIds.add(cid);
        responseIds.push(cid);
        responseEvents.add(`codex:${cid}`);
        const prevModel = isObj(p.resume_metadata) && isObj(p.resume_metadata.previous_turn_settings)
          ? str(p.resume_metadata.previous_turn_settings.model)
          : undefined;
        const tidTurn = str(rec.turn_id);
        const model = (tidTurn ? turnModel.get(tidTurn) : undefined) ?? prevModel ?? resolveModel();
        pushEvent(`codex:${cid}`, ts, u, model, recordTier(rec));
        break;
      }
      case 'response_item': {
        if (ptype && TOOL_CALL_TYPES.has(ptype)) {
          const cid = str(p.call_id) ?? str(p.id);
          if (cid) {
            if (seenCallIds.has(cid)) break;
            seenCallIds.add(cid);
          }
          toolCalls++;
          countToolCall(toolNames, codexToolName(ptype, p));
        } else if (ptype === 'message') {
          if (p.role === 'user') respUser++;
          else if (p.role === 'assistant') respAgent++;
        }
        break;
      }
      case 'event_msg': {
        switch (ptype) {
          case 'task_started': {
            started = true;
            const tid = str(p.turn_id);
            if (tid) curTurn = tid;
            if (tid) turnIds.add(tid);
            else anonTurns++;
            break;
          }
          case 'task_complete':
          case 'turn_aborted': {
            const tid = str(p.turn_id);
            if (tid) turnIds.add(tid);
            else if (!started) anonTurns++;
            if (typeof p.duration_ms === 'number' && p.duration_ms > 0) {
              durationSum += p.duration_ms;
              hasDurations = true;
            }
            break;
          }
          case 'item_completed': {
            sawItemCompleted = true;
            const it = isObj(p.item) ? str(p.item.type) : undefined;
            if (it === 'UserMessage' || it === 'userMessage') userMsgs++;
            else if (it === 'AgentMessage' || it === 'agentMessage') agentMsgs++;
            break;
          }
          case 'user_message':
            sawLegacyMsg = true;
            legacyUser++;
            break;
          case 'agent_message':
            sawLegacyMsg = true;
            legacyAgent++;
            break;
          case 'token_count': {
            if (!isObj(p.info)) break;
            // With records, token_count only counts in a segment they do not cover (before the
            // first own record, in a turn without records: e.g. a thread resumed by a newer CLI).
            const emit = !useRecords || (i < firstRecordIdx && !(curTurn && recordTurns.has(curTurn)));
            const total = readUsage(p.info.total_token_usage);
            const last = readUsage(p.info.last_token_usage);
            if (!total) {
              if (last && started && emit) pushEvent(`codex:${threadId}:tc:${o}`, ts, last, resolveModel(), recordTier(p.info) ?? str(p.service_tier));
              break;
            }
            if (!started) {
              // Snapshot before this thread's first turn = inherited fork baseline.
              prevTotal = total;
              break;
            }
            if (prevTotal && total.total === prevTotal.total) break; // duplicate re-emission
            let delta: Usage;
            if (prevTotal && total.total < prevTotal.total) {
              // Cumulative counter went backwards (counter reset on reload): rebase on it.
              delta = last && last.total <= total.total ? last : total;
            } else {
              delta = prevTotal ? subUsage(total, prevTotal) : total;
            }
            prevTotal = total;
            if (!emit) break;
            pushEvent(`codex:${threadId}:tc:${o}`, ts, delta, resolveModel(), recordTier(p.info) ?? str(p.service_tier));
            break;
          }
        }
        break;
      }
    }
  });

  if (Number.isFinite(metaTs)) timestamps.push(metaTs);
  const finite = timestamps.filter(Number.isFinite);
  const startedAt = finite.length ? finite.reduce((a, b) => Math.min(a, b)) : 0;
  const endedAt = finite.length ? finite.reduce((a, b) => Math.max(a, b)) : 0;

  const session: SessionInfo = {
    tool: TOOL,
    sessionId: threadId,
    rootSessionId: rootId,
    isSubagent,
    project: normalizePath(metaCwd ?? curCwd ?? ''),
    startedAt,
    endedAt,
    activeMs: hasDurations ? durationSum : computeActiveMs(finite),
    userMessages: sawItemCompleted ? userMsgs : sawLegacyMsg ? legacyUser : respUser,
    assistantMessages: sawItemCompleted ? agentMsgs : sawLegacyMsg ? legacyAgent : respAgent,
    toolCalls,
    turns: turnIds.size + anonTurns,
    models: [], // set by resolveRollout, once duplicates of other files are gone
  };
  const byName = toolCallsRecord(toolNames);
  if (byName) session.toolCallsByName = byName;
  const version = str(meta.cli_version);
  if (version) session.version = version;

  return {
    events,
    session,
    method: useRecords ? 'records' : events.length ? 'token_count' : 'none',
    lineCount: rawLines.length,
    responseIds,
    responseEvents,
    contextModels: [...contextModels],
    missing: { cwd: !metaCwd, provider: !provider },
    rates,
  };
}

// ---------------------------------------------------------------------------------------------
// Discovery

async function collectRollouts(root: string): Promise<string[]> {
  const pred = (_full: string, name: string) => ROLLOUT_RE.test(name);
  const [a, b] = await Promise.all([
    walkFiles(path.join(root, 'sessions'), pred),
    walkFiles(path.join(root, 'archived_sessions'), pred),
  ]);
  return [...a, ...b];
}

function fileIdOf(file: string): string | undefined {
  return UUID_RE.exec(path.basename(file))?.[1]?.toLowerCase();
}

/** The numbers and short codes of a usage object. */
function slimUsage(v: unknown): unknown {
  if (!isObj(v)) return undefined;
  return {
    input_tokens: v.input_tokens,
    output_tokens: v.output_tokens,
    cached_input_tokens: v.cached_input_tokens,
    cache_write_input_tokens: v.cache_write_input_tokens,
    reasoning_output_tokens: v.reasoning_output_tokens,
    total_tokens: v.total_tokens,
    service_tier: v.service_tier,
  };
}

function slimUsageRecord(p: Obj): Obj {
  return { thread_id: p.thread_id, turn_id: p.turn_id, response_id: p.response_id, service_tier: p.service_tier, usage: slimUsage(p.usage) };
}

function slimWindow(v: unknown): unknown {
  return isObj(v) ? { used_percent: v.used_percent, window_minutes: v.window_minutes, resets_at: v.resets_at } : undefined;
}

function slimPayload(type: unknown, p: Obj): Obj {
  switch (type) {
    case 'session_meta':
      return {
        id: p.id,
        session_id: p.session_id,
        parent_thread_id: p.parent_thread_id,
        forked_from_id: p.forked_from_id,
        subagent_history_start_ordinal: p.subagent_history_start_ordinal,
        timestamp: p.timestamp,
        cwd: p.cwd,
        cli_version: p.cli_version,
        model_provider: p.model_provider,
        thread_source: p.thread_source,
        source: isObj(p.source) && 'subagent' in p.source ? { subagent: true } : undefined,
      };
    case 'response_item': {
      const slim: Obj = { type: p.type, role: p.role, call_id: p.call_id, id: p.id };
      // tool calls: keep the tool's name (never its arguments, input or output)
      if (typeof p.type === 'string' && TOOL_CALL_TYPES.has(p.type)) {
        slim.name = toolCallName(p.name);
        slim.namespace = toolCallName(p.namespace);
      }
      return slim;
    }
    case 'turn_context': {
      const mode = isObj(p.collaboration_mode) && isObj(p.collaboration_mode.settings) ? p.collaboration_mode.settings : undefined;
      return { turn_id: p.turn_id, model: p.model, cwd: p.cwd, collaboration_mode: mode ? { settings: { model: mode.model } } : undefined };
    }
    case 'world_state':
      return { state: isObj(p.state) ? { model: p.state.model } : undefined };
    case 'token_usage_record':
      return slimUsageRecord(p);
    case 'compacted': {
      const prev = isObj(p.resume_metadata) && isObj(p.resume_metadata.previous_turn_settings) ? p.resume_metadata.previous_turn_settings : undefined;
      return {
        compaction_response_id: p.compaction_response_id,
        latest_token_usage_record: isObj(p.latest_token_usage_record) ? slimUsageRecord(p.latest_token_usage_record) : undefined,
        resume_metadata: prev ? { previous_turn_settings: { model: prev.model } } : undefined,
      };
    }
    case 'event_msg':
      switch (p.type) {
        case 'item_completed':
          return { type: p.type, item: isObj(p.item) ? { type: p.item.type } : undefined };
        case 'task_started':
        case 'task_complete':
        case 'turn_aborted':
          return { type: p.type, turn_id: p.turn_id, duration_ms: p.duration_ms };
        case 'thread_settings_applied': {
          const t = isObj(p.thread_settings) ? p.thread_settings : undefined;
          return { type: p.type, thread_id: p.thread_id, thread_settings: t ? { model: t.model, service_tier: t.service_tier } : undefined };
        }
        case 'token_count': {
          const info = isObj(p.info) ? p.info : undefined;
          const rl = isObj(p.rate_limits) ? p.rate_limits : undefined;
          return {
            type: p.type,
            service_tier: p.service_tier,
            info: info
              ? {
                  service_tier: info.service_tier,
                  usage: isObj(info.usage) ? { service_tier: info.usage.service_tier } : undefined,
                  total_token_usage: slimUsage(info.total_token_usage),
                  last_token_usage: slimUsage(info.last_token_usage),
                }
              : undefined,
            rate_limits: rl
              ? {
                  primary: slimWindow(rl.primary),
                  secondary: slimWindow(rl.secondary),
                  plan_type: rl.plan_type,
                  limit_id: rl.limit_id,
                  rate_limit_reached_type: rl.rate_limit_reached_type,
                }
              : undefined,
          };
        }
      }
      return { type: p.type };
    default:
      return { type: p.type };
  }
}

/**
 * Reduce a rollout line to the fields foldRollout reads. An allow-list, not a filter: slimmed lines
 * are kept on disk to continue a live rollout, so nothing unrecognised (text above all) may pass.
 */
function slimLine(v: unknown): unknown {
  if (!isObj(v)) return null;
  const out: Obj = { type: v.type };
  if (isObj(v.payload)) out.payload = slimPayload(v.type, v.payload);
  if ('timestamp' in v) out.timestamp = v.timestamp;
  if ('ordinal' in v) out.ordinal = v.ordinal;
  return out;
}

// Tool output, reasoning and tool lists are most of a rollout's bytes, and only their timestamp and
// position matter. They are recognised by the start of the line and never decoded or parsed.
const BULKY_RE = /^\{"timestamp":"([^"\\]+)","ordinal":(\d+),"type":"response_item","payload":\{"type":"(custom_tool_call_output|function_call_output|reasoning|additional_tools)"/;

/** A rollout's slimmed lines as JSON: kept beside the reduced form so a live rollout can be continued. */
function readRollout(file: string, _birthMs: number, prev?: { offset: number; resume: Uint8Array | null }): ReadResult<CodexRollout> {
  const continued = !!prev?.resume;
  const lines: unknown[] = continued ? (JSON.parse(Buffer.from(prev.resume!).toString('utf8')) as unknown[]) : [];
  const offset = scanLines(file, continued ? prev.offset : 0, (parse, buf, start, end) => {
    if (end - start > 512) {
      const m = BULKY_RE.exec(buf.toString('latin1', start, start + 200));
      if (m) {
        lines.push({ type: 'response_item', payload: { type: m[3] }, timestamp: m[1], ordinal: Number(m[2]) });
        return;
      }
    }
    lines.push(slimLine(parse()));
  });
  const fileId = fileIdOf(file);
  const value = foldRollout(lines, fileId ? { fileId } : {});
  // A finished rollout is never continued; don't store its lines for nothing.
  const live = Date.now() - statSync(file).mtimeMs < 7 * 86_400_000;
  return live ? { value, offset, resume: Buffer.from(JSON.stringify(lines)) } : { value, offset: 0 };
}

type StoredRollout = Omit<CodexRollout, 'events'> & { events: EventColumns };

const rolloutReader: IndexedReader<CodexRollout> = {
  kind: 'codex/1',
  async read(file, birthMs, prev) {
    if (!file.toLowerCase().endsWith('.zst')) return readRollout(file, birthMs, prev);
    const fileId = fileIdOf(file);
    return { value: foldRollout(await readJsonlFile(file, slimLine), fileId ? { fileId } : {}), offset: 0 };
  },
  encode: (r): StoredRollout => ({ ...r, events: encodeEvents(r.events) }),
  decode: (stored) => {
    const s = stored as StoredRollout;
    return { ...s, events: decodeEvents(s.events) };
  },
};

/** Read titles / cwd / model from `state_*.sqlite` threads (read-only) and session_index.jsonl. */
export async function readCodexThreadMeta(
  root: string,
  warn?: (m: string) => void,
): Promise<Map<string, CodexThreadMeta>> {
  const map = new Map<string, CodexThreadMeta>();
  // session_index.jsonl: {id, thread_name, updated_at}
  const idx = path.join(root, 'session_index.jsonl');
  if (await exists(idx)) {
    try {
      for (const v of await readJsonlFile(idx)) {
        if (!isObj(v)) continue;
        const id = str(v.id);
        const name = str(v.thread_name);
        if (id && name) map.set(id, { ...map.get(id), title: name });
      }
    } catch {
      /* ignore */
    }
  }
  let dbFile: string | undefined;
  try {
    const names = (await readdir(root)).filter((f) => /^state_\d+\.sqlite$/i.test(f));
    names.sort((x, y) => Number(/\d+/.exec(y)?.[0]) - Number(/\d+/.exec(x)?.[0]));
    if (names[0]) dbFile = path.join(root, names[0]);
  } catch {
    return map;
  }
  if (!dbFile) return map;
  try {
    const sqlite = (await import('node:sqlite' as string)) as {
      DatabaseSync: new (p: string, o?: { readOnly?: boolean }) => {
        prepare(sql: string): { all(...a: unknown[]): unknown[] };
        close(): void;
      };
    };
    const db = new sqlite.DatabaseSync(dbFile, { readOnly: true });
    try {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(threads)').all() as Obj[]).map((r) => String(r.name)),
      );
      if (!cols.has('id')) return map;
      const want = ['title', 'cwd', 'model', 'model_provider'].filter((c) => cols.has(c));
      const rows = db.prepare(`SELECT id${want.map((c) => `, ${c}`).join('')} FROM threads`).all() as Obj[];
      for (const r of rows) {
        const id = str(r.id);
        if (!id) continue;
        const prev = map.get(id) ?? {};
        const m: CodexThreadMeta = { ...prev };
        const title = str(r.title);
        if (title) m.title = title;
        if (str(r.cwd)) m.cwd = str(r.cwd);
        if (str(r.model)) m.model = str(r.model);
        if (str(r.model_provider)) m.provider = str(r.model_provider);
        map.set(id, m);
      }
    } finally {
      db.close();
    }
  } catch (err) {
    warn?.(`codex: could not read ${path.basename(dbFile)} (${(err as Error).message}); titles skipped`);
  }
  return map;
}

function defaultPaths(): string[] {
  return envPaths('CODEX_HOME') ?? [path.join(homeDir(), '.codex')];
}

async function load(opts: LoadOptions): Promise<ParseResult> {
  const roots = opts.paths?.codex?.length ? opts.paths.codex.map((p) => path.resolve(p)) : defaultPaths();
  const result: ParseResult = { tool: TOOL, events: [], sessions: [], historical: [], sources: [] };
  const ctx: CodexParseContext = { seenResponseIds: new Set(), threadMeta: new Map() };

  // Group candidate files by thread id across roots, sessions/archived and .jsonl/.jsonl.zst.
  const candidates: Array<{ file: string; id?: string }> = [];
  for (const root of roots) {
    if (!(await exists(root))) continue;
    const files = await collectRollouts(root);
    if (files.length === 0 && !(await exists(path.join(root, 'sessions')))) continue;
    result.sources.push(normalizePath(root));
    const tm = await readCodexThreadMeta(root, opts.warn);
    for (const [k, v] of tm) ctx.threadMeta!.set(k, { ...ctx.threadMeta!.get(k), ...v });
    for (const file of files) candidates.push({ file, id: fileIdOf(file) });
  }
  const rollouts = await readIndexed(
    candidates.map((c) => c.file),
    rolloutReader,
    (f, err) => opts.warn?.(`codex: failed to read ${f}: ${err.message}`),
  );

  const best = new Map<string, { r: CodexRollout; file: string }>();
  const parsed: Array<{ id: string; r: CodexRollout }> = [];
  rollouts.forEach((r, i) => {
    if (!r) return;
    const { file, id } = candidates[i]!;
    if (!id) {
      parsed.push({ id: '', r });
      return;
    }
    // Same rollout in several places (live .jsonl vs compressed .zst vs archived): keep the
    // most complete copy (most lines, then newest mtime).
    const prev = best.get(id);
    if (!prev || r.lineCount > prev.r.lineCount || (r.lineCount === prev.r.lineCount && mtimeOf(file) > mtimeOf(prev.file))) best.set(id, { r, file });
  });
  for (const [id, { r }] of best) parsed.push({ id, r });
  // Deterministic processing order (dedupe keeps the first): sort by thread id.
  parsed.sort((a, b) => a.id.localeCompare(b.id));

  const seenThreads = new Set<string>();
  for (const { r: rollout } of parsed) {
    const r = resolveRollout(rollout, ctx);
    if (!r.session) continue;
    if (seenThreads.has(r.session.sessionId)) continue;
    seenThreads.add(r.session.sessionId);
    for (const e of r.events) result.events.push(e);
    result.sessions.push(r.session);
  }
  result.events.sort((a, b) => a.timestamp - b.timestamp);
  const { limits, limitHits } = collectRateLimits(parsed.map((p) => p.r.rates));
  result.limits = [...limits, ...(opts.paths?.codex?.length ? [] : readCodexUsageHistory())].sort((a, b) => a.timestamp - b.timestamp);
  result.limitHits = limitHits;
  return result;
}

function mtimeOf(file: string): number {
  return statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

/** Changes whenever a load would read something different. */
async function fingerprint(opts: LoadOptions): Promise<string> {
  const roots = opts.paths?.codex?.length ? opts.paths.codex.map((p) => path.resolve(p)) : defaultPaths();
  const parts: string[] = [];
  const add = (f: string) => {
    const st = statSync(f, { throwIfNoEntry: false });
    if (st) parts.push(`${f}|${st.size}|${st.mtimeMs}`);
  };
  for (const root of roots) {
    for (const f of await collectRollouts(root)) add(f);
    add(path.join(root, 'session_index.jsonl'));
    // titles live in the state database; its WAL changes with every write
    for (const name of await readdir(root).catch(() => [] as string[])) if (/^state_\d+\.sqlite(-wal)?$/i.test(name)) add(path.join(root, name));
  }
  add(codexUsageHistoryFile());
  return parts.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Rate-limit snapshots

/** Every rate-limit report of a rollout, columnar: thousands per file, nearly all repeats. */
interface RateColumns {
  /** the rollout's own session id */
  sessionId?: string;
  /** per report: timestamp, then used % / window minutes / reset (epoch s) of primary and secondary; NaN = not given */
  nums: Float64Array;
  /** per report: plan_type, limit_id, rate_limit_reached_type as indexes into `strings` (0 = not given) */
  codes: Uint16Array;
  strings: string[];
}
const RATE_NUMS = 7;
const RATE_CODES = 3;

function collectRates(lines: readonly Line[]): RateColumns {
  const nums: number[] = [];
  const codes: number[] = [];
  const strings: string[] = [''];
  let sessionId: string | undefined;
  const code = (v: unknown): number => {
    const s = str(v);
    if (!s) return 0;
    const i = strings.indexOf(s);
    return i > 0 ? i : strings.push(s) - 1;
  };
  const window = (v: unknown): number[] => {
    const get = (k: string) => (isObj(v) && typeof v[k] === 'number' ? (v[k] as number) : NaN);
    return [get('used_percent'), get('window_minutes'), get('resets_at')];
  };
  for (const l of lines) {
    const p = isObj(l.payload) ? l.payload : null;
    if (!p) continue;
    if (l.type === 'session_meta') sessionId ??= str(p.id);
    if (l.type !== 'event_msg' || p.type !== 'token_count' || !isObj(p.rate_limits)) continue;
    const ts = toEpochMs(l.timestamp);
    if (!Number.isFinite(ts)) continue;
    const rl = p.rate_limits;
    nums.push(ts, ...window(rl.primary), ...window(rl.secondary));
    codes.push(code(rl.plan_type), code(rl.limit_id), code(rl.rate_limit_reached_type));
  }
  return { ...(sessionId ? { sessionId } : {}), nums: Float64Array.from(nums), codes: Uint16Array.from(codes), strings };
}

/**
 * Every rate-limit snapshot (from token_count events) across all rollouts, keeping only the ones
 * that changed something, plus the moments Codex reported a limit as reached.
 */
function collectRateLimits(files: readonly RateColumns[]): { limits: LimitSnapshot[]; limitHits: LimitHit[] } {
  const all: LimitSnapshot[] = [];
  const hits: LimitHit[] = [];
  for (const { nums, codes, strings } of files) {
    const window = (at: number): LimitWindow | undefined => {
      const usedPercent = nums[at]!;
      const windowMinutes = nums[at + 1]!;
      const resetsAt = nums[at + 2]!;
      return Number.isNaN(usedPercent) || Number.isNaN(windowMinutes) || Number.isNaN(resetsAt) ? undefined : { usedPercent, windowMinutes, resetsAt: resetsAt * 1000 };
    };
    for (let i = 0, a = 0, c = 0; a < nums.length; i++, a = i * RATE_NUMS, c = i * RATE_CODES) {
      // Codex reports several limit buckets; the 'codex' one (or an unnamed one) carries the usage windows.
      const bucket = strings[codes[c + 1]!]!;
      if (bucket && bucket !== 'codex') continue;
      const timestamp = nums[a]!;
      const reached = strings[codes[c + 2]!]!;
      if (reached) hits.push({ tool: TOOL, timestamp, kind: reached });
      const primary = window(a + 1);
      const secondary = window(a + 4);
      if (!primary && !secondary) continue;
      const planType = strings[codes[c]!]!;
      all.push({ tool: TOOL, timestamp, ...(primary ? { primary } : {}), ...(secondary ? { secondary } : {}), ...(planType ? { planType } : {}) });
    }
  }
  all.sort((a, b) => a.timestamp - b.timestamp);
  const limits: LimitSnapshot[] = [];
  const same = (a?: LimitWindow, b?: LimitWindow) => a?.usedPercent === b?.usedPercent && a?.resetsAt === b?.resetsAt;
  for (const s of all) {
    const prev = limits[limits.length - 1];
    if (prev && same(prev.primary, s.primary) && same(prev.secondary, s.secondary) && prev.planType === s.planType) continue;
    limits.push(s);
  }
  // A limit stays "reached" across many responses; keep one hit per reset window and kind.
  hits.sort((a, b) => a.timestamp - b.timestamp);
  const limitHits: LimitHit[] = [];
  for (const h of hits) {
    const prev = limitHits[limitHits.length - 1];
    if (prev && prev.kind === h.kind && h.timestamp - prev.timestamp < 60 * 60_000) continue;
    limitHits.push(h);
  }
  return { limits, limitHits };
}

export const codexParser: ToolParser = {
  tool: TOOL,
  defaultPaths,
  load,
  fingerprint,
};

// ---------------------------------------------------------------------------------------------
// Rate limits (for a status view). Never includes credit balances.

export interface CodexRateWindow {
  used_percent: number;
  window_minutes?: number;
  /** epoch seconds as recorded by Codex */
  resets_at?: number;
}

export interface CodexRateLimits {
  primary: CodexRateWindow | null;
  secondary: CodexRateWindow | null;
  plan_type?: string;
  limit_id?: string;
  /** epoch ms of the token_count event the snapshot came from */
  timestamp: number;
  sessionId?: string;
}

/**
 * Latest rate-limit snapshot across the most recently modified rollouts, or null if none.
 * Only looks at the `maxFiles` newest files (default 8).
 */
export async function readCodexRateLimits(
  opts: { paths?: string[]; maxFiles?: number } = {},
): Promise<CodexRateLimits | null> {
  const roots = opts.paths?.length ? opts.paths.map((p) => path.resolve(p)) : defaultPaths();
  const files: Array<{ f: string; m: number }> = [];
  for (const root of roots) for (const f of await collectRollouts(root)) files.push({ f, m: mtimeOf(f) });
  files.sort((a, b) => b.m - a.m);
  const newest = files.slice(0, opts.maxFiles ?? 8).map(({ f }) => f);
  let best: CodexRateLimits | null = null;
  // unreadable files are skipped
  for (const r of await readIndexed(newest, rolloutReader, () => {})) {
    if (!r) continue;
    const { nums, codes, strings, sessionId } = r.rates;
    const window = (at: number): CodexRateWindow | null =>
      Number.isNaN(nums[at]!)
        ? null
        : {
            used_percent: nums[at]!,
            ...(Number.isNaN(nums[at + 1]!) ? {} : { window_minutes: nums[at + 1]! }),
            ...(Number.isNaN(nums[at + 2]!) ? {} : { resets_at: nums[at + 2]! }),
          };
    for (let i = 0; i * RATE_NUMS < nums.length; i++) {
      const a = i * RATE_NUMS;
      const c = i * RATE_CODES;
      if (best && nums[a]! <= best.timestamp) continue;
      const primary = window(a + 1);
      const secondary = window(a + 4);
      if (!primary && !secondary) continue;
      const plan = strings[codes[c]!]!;
      const limit = strings[codes[c + 1]!]!;
      best = {
        primary,
        secondary,
        timestamp: nums[a]!,
        ...(plan ? { plan_type: plan } : {}),
        ...(limit ? { limit_id: limit } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
    }
  }
  return best;
}
