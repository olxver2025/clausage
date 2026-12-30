/**
 * Claude Code transcript parser. See docs/formats/claude.md.
 *
 * Sources:
 * - <root>/projects/**\/*.jsonl  (main session files and subagents/**\/agent-<id>.jsonl)
 * - <root>/stats-cache.json      (historical daily aggregates; only used for days with no transcript events)
 * - optional: Claude desktop session metadata (titles only), Windows %LOCALAPPDATA%\Claude-Data
 *
 * PRIVACY: only metadata and numbers are read from records. Prompt / message text, `last-prompt`,
 * `api-request-blob` and similar records are never retained or emitted. Titles (custom-title,
 * summary, agent-name, desktop metadata title) and tool_use block names are the only strings
 * extracted; tool inputs and results are never read.
 */
import { statSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { claudeUsageHistoryFile, readClaudeUsageHistory } from '../claude-usage.js';
import { decodeEvents, encodeEvents, type EventColumns } from '../event-codec.js';
import { readIndexed, type IndexedReader } from '../file-index.js';
import type {
  DailyAggregate,
  LoadOptions,
  ParseResult,
  SessionInfo,
  ToolParser,
  UsageEvent, LimitHit } from '../types.js';
import { countToolCall, scanLines, toolCallName, toolCallsRecord } from './util.js';

const TOOL = 'claude-code' as const;
const IDLE_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------------------------
// private helpers (util.ts did not exist when this was written)
// ---------------------------------------------------------------------------------------------

function normPath(p: string): string {
  let s = p;
  if (s.startsWith('\\\\?\\')) s = s.slice(4);
  return path.resolve(s);
}

function splitEnvPaths(value: string | undefined): string[] | undefined {
  if (!value || !value.trim()) return undefined;
  const parts = value
    .split(',')
    .flatMap((v) => (process.platform === 'win32' ? [v] : v.split(path.delimiter)))
    .map((v) => v.trim())
    .filter(Boolean);
  return parts.length ? parts : undefined;
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function walk(root: string, pred: (p: string) => boolean, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) await walk(full, pred, out);
    else if (e.isFile() && pred(full)) out.push(full);
  }
  return out;
}

function activeMsFrom(timestamps: number[], idleMs = IDLE_MS): number {
  const ts = [...timestamps].sort((a, b) => a - b);
  let sum = 0;
  for (let i = 1; i < ts.length; i++) {
    const gap = ts[i]! - ts[i - 1]!;
    if (gap > 0 && gap < idleMs) sum += gap;
  }
  return sum;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function parseTs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

/** numeric compare that treats equal infinities as equal (avoids NaN in sort comparators) */
function cmpNum(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function utcDate(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------------
// roots
// ---------------------------------------------------------------------------------------------

function candidateRoots(): string[] {
  const env = splitEnvPaths(process.env.CLAUDE_CONFIG_DIR);
  if (env) return env.map(normPath);
  const home = homedir();
  return [path.join(home, '.config', 'claude'), path.join(home, '.claude')].map(normPath);
}

/** Returns [root, projectsDir] pairs for roots that have a projects/ dir. */
async function resolveRoots(roots: string[]): Promise<Array<{ root: string; projects: string }>> {
  const out: Array<{ root: string; projects: string }> = [];
  const seen = new Set<string>();
  for (const r of roots) {
    const root = normPath(r);
    let projects = path.join(root, 'projects');
    let base = root;
    if (!(await isDir(projects))) {
      // allow pointing directly at a projects dir
      if (path.basename(root).toLowerCase() === 'projects' && (await isDir(root))) {
        projects = root;
        base = path.dirname(root);
      } else continue;
    }
    const key = process.platform === 'win32' ? projects.toLowerCase() : projects;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ root: base, projects });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// transcripts
// ---------------------------------------------------------------------------------------------

interface FileState {
  sessionKey: string;
  parentSessionId: string;
  isSubagent: boolean;
  project: string;
  timestamps: number[];
  userMessages: number;
  turns: number;
  assistantMessages: number;
  toolCalls: number;
  /** tool calls per tool name (names only) */
  toolNames: Map<string, number>;
  models: Set<string>;
  version?: string;
  title?: string;
  agentName?: string;
}

const AGENT_FILE_RE = /^agent-(.+)\.jsonl$/i;

function isUserPrompt(rec: Record<string, unknown>): boolean {
  if (rec.isMeta === true) return false;
  const msg = obj(rec.message);
  if (!msg) return false;
  const content = msg.content;
  if (typeof content === 'string') return true;
  if (Array.isArray(content)) {
    if (content.length === 0) return false;
    return !content.some((b) => obj(b)?.type === 'tool_result');
  }
  return false;
}

interface ParseCtx {
  seenRequests: Set<string>;
  seenToolUses: Set<string>;
  seenLines: Set<number>;
  events: UsageEvent[];
}

/**
 * One transcript reduced to what a load needs, before the cross-file dedupe (which can only run once
 * all files are ordered chronologically). Duplicates within the file are already gone. Everything
 * here only ever grows as lines are appended, so a stored value can be continued.
 */
interface ParsedFile {
  recordSessionId?: string;
  project: string;
  version?: string;
  title?: string;
  agentName?: string;
  /** JSONL lines so far (names events without ids) */
  lineNo: number;
  firstTs: number;
  lastTs: number;
  /** file creation time (0 if unknown); breaks ties between an original and its fork, which share firstTs */
  birthMs: number;
  /** usage lines; `sessionId`, `rootSessionId` and an unknown `project` are filled in when the file is applied */
  events: UsageEvent[];
  /** tool_use blocks: id (for dedupe) and tool name only */
  toolUses: Array<{ id?: string; name?: string }>;
  /** lines with a timestamp or a prompt: uuid hash (0 = no uuid), timestamp (NaN = none), and prompt kind */
  lineIds: number[];
  lineTs: number[];
  /** 0 = not a prompt, 1 = prompt (turn only, sidechain), 2 = prompt that also counts as a user message */
  linePrompts: number[];
  /** usage-limit refusals: API-error entries flagged as rate limits */
  limitHits: Array<{ uuid?: string; ts: number; resetsAt?: number }>;
}

/** 53-bit hash of a record uuid (cyrb53): a set of numbers is far smaller than one of 36-character strings. */
function hashId(s: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0) || 1;
}

/** Request events are deduped by their id; ones built from a uuid or line number have no request ids to match. */
const isRequestId = (id: string, file: string) => !id.startsWith(`${TOOL}:uuid:`) && !id.startsWith(`${TOOL}:${file}:`);

// Request / response payload records that only repeat what other lines carry: no uuid, timestamp or usage.
const BLOB_RE = /^\{"type":"api-request-blob","sessionId":"([^"\\]+)","hash":"/;

function readTranscript(file: string, birthMs: number, prev?: { value: ParsedFile; offset: number }): { value: ParsedFile; offset: number } {
  const isSubagentFile = AGENT_FILE_RE.test(path.basename(file));
  const pf: ParsedFile = prev?.value ?? {
    project: '',
    lineNo: 0,
    firstTs: Infinity,
    lastTs: -Infinity,
    birthMs,
    events: [],
    toolUses: [],
    lineIds: [],
    lineTs: [],
    linePrompts: [],
    limitHits: [],
  };
  const seenRequests = new Set<string>();
  for (const e of pf.events) if (isRequestId(e.id, file)) seenRequests.add(e.id);
  const seenTools = new Set<string>();
  for (const t of pf.toolUses) if (t.id) seenTools.add(t.id);
  const seenLines = new Set<number>();
  for (const id of pf.lineIds) if (id) seenLines.add(id);
  // most lines repeat the previous line's directory
  let rawCwd = '';
  let normCwd = '';
  const project = (cwd: string) => (cwd === rawCwd ? normCwd : ((rawCwd = cwd), (normCwd = normPath(cwd))));

  const offset = scanLines(file, prev?.offset ?? 0, (parse, buf, start, end) => {
    if (end - start > 1024 && buf[start + 9] === 97 /* {"type":"a */) {
      const blob = BLOB_RE.exec(buf.toString('latin1', start, start + 160));
      if (blob) {
        pf.lineNo++;
        pf.recordSessionId ??= blob[1];
        return;
      }
    }
    const raw = parse();
    pf.lineNo++;
    const rec = obj(raw);
    if (!rec) return;
    const type = rec.type;
    if (!pf.recordSessionId) pf.recordSessionId = str(rec.sessionId);
    const ts = parseTs(rec.timestamp);
    if (ts !== undefined) {
      if (ts < pf.firstTs) pf.firstTs = ts;
      if (ts > pf.lastTs) pf.lastTs = ts;
    }
    const uuid = str(rec.uuid);
    const cwd = str(rec.cwd);
    if (cwd && !pf.project) pf.project = project(cwd);
    const version = str(rec.version);
    if (version) pf.version = version;

    const prompt = type === 'user' && isUserPrompt(rec) ? (rec.isSidechain === true ? 1 : 2) : 0;
    if (ts !== undefined || prompt) {
      const id = uuid ? hashId(uuid) : 0;
      if (!id || !seenLines.has(id)) {
        if (id) seenLines.add(id);
        pf.lineIds.push(id);
        pf.lineTs.push(ts ?? NaN);
        pf.linePrompts.push(prompt);
      }
    }

    if (type === 'custom-title') {
      const t = str(rec.customTitle) ?? str(rec.title);
      if (t) pf.title = t;
      return;
    }
    if (type === 'summary') {
      const t = str(rec.summary);
      if (t && !pf.title) pf.title = t;
      return;
    }
    if (type === 'agent-name') {
      const t = str(rec.agentName);
      if (t) pf.agentName = t;
      return;
    }
    if (type !== 'assistant') return;

    const msg = obj(rec.message);
    if (ts !== undefined) {
      const hit = limitHitOf(rec, msg, ts);
      if (hit) pf.limitHits.push({ ...(uuid ? { uuid } : {}), ...hit });
    }
    if (!msg) return;
    // tool calls: content blocks are split across duplicate lines, so collect from every line
    if (Array.isArray(msg.content)) {
      for (const b of msg.content) {
        const block = obj(b);
        if (block?.type !== 'tool_use') continue;
        const id = str(block.id);
        if (id) {
          if (seenTools.has(id)) continue;
          seenTools.add(id);
        }
        const name = toolCallName(block.name);
        pf.toolUses.push({ ...(id ? { id } : {}), ...(name ? { name } : {}) });
      }
    }
    const usage = obj(msg.usage);
    if (!usage) return;
    const model = str(msg.model);
    if (!model || model === '<synthetic>') return;
    if (ts === undefined) return;

    const msgId = str(msg.id);
    const reqId = str(rec.requestId);
    let id: string;
    if (msgId && reqId) {
      id = `${TOOL}:${msgId}:${reqId}`;
      if (seenRequests.has(id)) return;
      seenRequests.add(id);
    } else {
      // no dedupe possible (very old logs)
      id = uuid ? `${TOOL}:uuid:${uuid}` : `${TOOL}:${file}:${pf.lineNo}`;
    }

    const cacheWrite = num(usage.cache_creation_input_tokens);
    const cc = obj(usage.cache_creation);
    // absent split => treat all writes as 5m
    const cacheWrite1h = cc ? Math.min(cacheWrite, num(cc.ephemeral_1h_input_tokens)) : 0;
    const outDetails = obj(usage.output_tokens_details);
    const serverTools = obj(usage.server_tool_use);

    const ev: UsageEvent = {
      tool: TOOL,
      id,
      timestamp: ts,
      sessionId: '', // filled when the file is applied
      rootSessionId: '',
      isSubagent: isSubagentFile || rec.isSidechain === true,
      project: cwd ? project(cwd) : '',
      model,
      provider: 'anthropic',
      inputTokens: num(usage.input_tokens),
      outputTokens: num(usage.output_tokens),
      cacheReadTokens: num(usage.cache_read_input_tokens),
      cacheWriteTokens: cacheWrite,
      cacheWrite1hTokens: cacheWrite1h,
      reasoningTokens: num(outDetails?.thinking_tokens),
      costUSD: 0,
    };
    if (typeof rec.costUSD === 'number' && Number.isFinite(rec.costUSD)) ev.recordedCostUSD = rec.costUSD;
    const speed = str(usage.speed);
    if (speed) ev.speed = speed;
    const ws = num(serverTools?.web_search_requests);
    if (ws) ev.webSearchRequests = ws;
    pf.events.push(ev);
  });
  return { value: pf, offset };
}

type StoredFile = Omit<ParsedFile, 'events' | 'lineIds' | 'lineTs' | 'linePrompts'> & {
  events: EventColumns;
  lineIds: Float64Array;
  lineTs: Float64Array;
  linePrompts: Uint8Array;
};

const transcriptReader: IndexedReader<ParsedFile> = {
  kind: 'claude-code/1',
  read: readTranscript,
  encode: (pf): StoredFile => ({
    ...pf,
    events: encodeEvents(pf.events),
    lineIds: Float64Array.from(pf.lineIds),
    lineTs: Float64Array.from(pf.lineTs),
    linePrompts: Uint8Array.from(pf.linePrompts),
  }),
  decode: (stored) => {
    const s = stored as StoredFile;
    return { ...s, events: decodeEvents(s.events), lineIds: Array.from(s.lineIds), lineTs: Array.from(s.lineTs), linePrompts: Array.from(s.linePrompts) };
  },
};

/** The session a transcript belongs to, from its path (falling back to its records); null when unknown. */
function fileState(file: string, projectsDir: string, pf: ParsedFile): FileState | null {
  const fileName = path.basename(file);
  const fileAgentId = AGENT_FILE_RE.exec(fileName)?.[1];
  // Session id from path: main file is <sessionId>.jsonl; subagent file lives under <sessionId>/subagents/...
  const rel = path.relative(projectsDir, file).split(path.sep);
  let pathSessionId: string | undefined;
  const subIdx = rel.indexOf('subagents');
  if (subIdx > 0) pathSessionId = rel[subIdx - 1];
  else if (!fileAgentId) pathSessionId = fileName.replace(/\.jsonl$/i, '');
  const parentId = pathSessionId ?? pf.recordSessionId;
  if (!parentId) return null;
  return {
    // Subagent files share the parent's sessionId, so give them their own key `<parent>:<agentId>`.
    sessionKey: fileAgentId ? `${parentId}:${fileAgentId}` : parentId,
    parentSessionId: parentId,
    isSubagent: !!fileAgentId,
    project: pf.project,
    timestamps: [],
    userMessages: 0,
    turns: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolNames: new Map(),
    models: new Set(),
    ...(pf.version ? { version: pf.version } : {}),
    ...(pf.title ? { title: pf.title } : {}),
    ...(pf.agentName ? { agentName: pf.agentName } : {}),
  };
}

// Claude Code writes a synthetic assistant entry when the API refuses a request for a usage limit.
// Only that synthetic error text is ever inspected, and only to match these fixed formats.
const LIMIT_TEXT = /^(?:Claude AI usage limit reached\|(\d{9,13})|.{0,40}\blimit reached\b.{0,60})$/i;

function limitHitOf(rec: Record<string, unknown>, msg: Record<string, unknown> | undefined, ts: number): { ts: number; resetsAt?: number } | null {
  if (rec.isApiErrorMessage !== true) return null;
  if (rec.error === 'rate_limit' || num(rec.apiErrorStatus) === 429) return { ts };
  if (!msg || str(msg.model) !== '<synthetic>' || !Array.isArray(msg.content)) return null;
  const first = obj(msg.content[0]);
  const text = first?.type === 'text' ? str(first.text) : undefined;
  if (!text || text.length > 120) return null;
  const m = LIMIT_TEXT.exec(text.trim());
  if (!m) return null;
  if (!m[1]) return { ts };
  const n = Number(m[1]);
  return { ts, resetsAt: n < 1e12 ? n * 1000 : n };
}

/**
 * Global dedupe, applied to files in chronological order (earliest record first) so that history
 * copied into a resumed / forked session file stays attributed to the session where it happened.
 * - requests: by `${message.id}:${requestId}` (ccusage key); first occurrence wins
 * - tool calls: by tool_use id (the same block is repeated on every line of a split response)
 * - session stats (timestamps, prompts): records copied verbatim carry the same `uuid`, so lines
 *   whose uuid was already seen are skipped (lines without uuid are always counted)
 */
function applyFile(file: string, pf: ParsedFile, st: FileState, ctx: ParseCtx): void {
  for (let i = 0; i < pf.lineIds.length; i++) {
    const id = pf.lineIds[i]!;
    if (id) {
      if (ctx.seenLines.has(id)) continue;
      ctx.seenLines.add(id);
    }
    const ts = pf.lineTs[i]!;
    if (!Number.isNaN(ts)) st.timestamps.push(ts);
    const prompt = pf.linePrompts[i]!;
    if (prompt) {
      st.turns++;
      if (prompt === 2) st.userMessages++;
    }
  }
  for (const { id, name } of pf.toolUses) {
    if (id) {
      if (ctx.seenToolUses.has(id)) continue;
      ctx.seenToolUses.add(id);
    }
    st.toolCalls++;
    countToolCall(st.toolNames, name);
  }
  for (const ev of pf.events) {
    if (isRequestId(ev.id, file)) {
      if (ctx.seenRequests.has(ev.id)) continue;
      ctx.seenRequests.add(ev.id);
    }
    ev.sessionId = st.sessionKey;
    ev.rootSessionId = st.parentSessionId;
    if (!ev.project) ev.project = st.project;
    st.models.add(ev.model);
    st.assistantMessages++;
    ctx.events.push(ev);
  }
}

// ---------------------------------------------------------------------------------------------
// desktop metadata (titles only)
// ---------------------------------------------------------------------------------------------

async function loadDesktopTitles(warn?: (m: string) => void): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const local = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !local) return titles;
  const base = path.join(local, 'Claude-Data');
  if (!(await isDir(base))) return titles;
  try {
    const files = await walk(
      base,
      (p) => /[\\/]claude-code-sessions[\\/]/i.test(p) && /^local_.*\.json$/i.test(path.basename(p)),
    );
    for (const f of files) {
      try {
        const o = obj(JSON.parse(await readFile(f, 'utf8')));
        const sid = str(o?.cliSessionId);
        const title = str(o?.title);
        if (sid && title) titles.set(sid, title);
      } catch {
        // ignore unreadable metadata
      }
    }
  } catch (e) {
    warn?.(`claude-code: could not read desktop session metadata: ${(e as Error).message}`);
  }
  return titles;
}

// ---------------------------------------------------------------------------------------------
// stats-cache.json
// ---------------------------------------------------------------------------------------------

/**
 * stats-cache.json only stores a combined per-day per-model token total (`dailyModelTokens`);
 * the input/output/cacheRead/cacheWrite split exists only lifetime-per-model (`modelUsage`).
 * We therefore distribute each day's total using that model's lifetime ratio (an ESTIMATE),
 * rounding and assigning the rounding remainder to cacheRead so the day total is exact.
 * If a model has no `modelUsage` entry the whole day total is reported as inputTokens.
 * dailyActivity (messages / sessions / toolCalls) is per day, not per model; it is attached to the
 * day's largest model row only, so summing rows never double counts.
 * Only days that have no transcript events are emitted.
 */
export function parseStatsCache(data: unknown, excludeDates: Set<string>): DailyAggregate[] {
  const root = obj(data);
  if (!root) return [];
  const modelUsage = obj(root.modelUsage) ?? {};
  const activity = new Map<string, Record<string, unknown>>();
  if (Array.isArray(root.dailyActivity)) {
    for (const a of root.dailyActivity) {
      const o = obj(a);
      const d = str(o?.date);
      if (o && d) activity.set(d, o);
    }
  }
  const out: DailyAggregate[] = [];
  if (!Array.isArray(root.dailyModelTokens)) return out;
  for (const day of root.dailyModelTokens) {
    const d = obj(day);
    const date = str(d?.date);
    const byModel = obj(d?.tokensByModel);
    if (!date || !byModel || excludeDates.has(date)) continue;
    const rows: DailyAggregate[] = [];
    for (const [model, totalRaw] of Object.entries(byModel)) {
      const total = num(totalRaw);
      if (total <= 0 || model === '<synthetic>') continue;
      const mu = obj(modelUsage[model]);
      const li = num(mu?.inputTokens);
      const lo = num(mu?.outputTokens);
      const lr = num(mu?.cacheReadInputTokens);
      const lw = num(mu?.cacheCreationInputTokens);
      const lt = li + lo + lr + lw;
      let input: number, output: number, cacheRead: number, cacheWrite: number;
      if (lt > 0) {
        input = Math.round((total * li) / lt);
        output = Math.round((total * lo) / lt);
        cacheWrite = Math.round((total * lw) / lt);
        cacheRead = total - input - output - cacheWrite;
        if (cacheRead < 0) {
          // pathological rounding: fold back into the largest bucket
          cacheWrite += cacheRead;
          cacheRead = 0;
        }
      } else {
        input = total;
        output = cacheRead = cacheWrite = 0;
      }
      rows.push({
        tool: TOOL,
        date,
        model,
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        source: 'stats-cache',
      });
    }
    if (rows.length === 0) continue;
    const act = activity.get(date);
    if (act) {
      const sum = (r: DailyAggregate) => r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
      const top = rows.reduce((a, b) => (sum(b) > sum(a) ? b : a));
      top.messages = num(act.messageCount);
      top.sessions = num(act.sessionCount);
      top.toolCalls = num(act.toolCallCount);
    }
    out.push(...rows);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// parser
// ---------------------------------------------------------------------------------------------

function isTranscript(p: string): boolean {
  const b = path.basename(p).toLowerCase();
  return b.endsWith('.jsonl') && b !== 'journal.jsonl';
}

/** Changes whenever a load would read something different. */
async function fingerprint(opts: LoadOptions): Promise<string> {
  const override = opts.paths?.[TOOL];
  const parts: string[] = [];
  const add = (f: string) => {
    const st = statSync(f, { throwIfNoEntry: false });
    if (st) parts.push(`${f}|${st.size}|${st.mtimeMs}`);
  };
  for (const { root, projects } of await resolveRoots(override && override.length ? override : candidateRoots())) {
    for (const f of await walk(projects, isTranscript)) add(f);
    add(path.join(root, 'stats-cache.json'));
  }
  add(claudeUsageHistoryFile());
  return parts.join('\n');
}

async function load(opts: LoadOptions): Promise<ParseResult> {
  const warn = opts.warn;
  const override = opts.paths?.[TOOL];
  const roots = await resolveRoots(override && override.length ? override : candidateRoots());
  const ctx: ParseCtx = { seenRequests: new Set(), seenToolUses: new Set(), seenLines: new Set(), events: [] };
  const states: FileState[] = [];
  const parsed: Array<{ file: string; pf: ParsedFile; st: FileState }> = [];

  for (const { projects } of roots) {
    const files = await walk(projects, isTranscript);
    const results = await readIndexed(files, transcriptReader, (f, err) => warn?.(`claude-code: failed to read ${f}: ${err.message}`));
    results.forEach((pf, i) => {
      const st = pf && fileState(files[i]!, projects, pf);
      if (st) parsed.push({ file: files[i]!, pf, st });
    });
  }
  // Chronological by first record. A fork / resumed copy shares the original's first timestamp, so
  // ties go to the file created first, then the one that ends first (the fork extends the copy),
  // then main files before subagent files, then by path.
  const isSub = (f: string) => (/[\\/]subagents[\\/]/.test(f) ? 1 : 0);
  parsed.sort(
    (a, b) =>
      cmpNum(a.pf.firstTs, b.pf.firstTs) ||
      (a.pf.birthMs && b.pf.birthMs ? cmpNum(a.pf.birthMs, b.pf.birthMs) : 0) ||
      cmpNum(a.pf.lastTs, b.pf.lastTs) ||
      isSub(a.file) - isSub(b.file) ||
      a.file.localeCompare(b.file),
  );
  for (const { file, pf, st } of parsed) {
    applyFile(file, pf, st, ctx);
    states.push(st);
  }

  const desktopTitles = override ? new Map<string, string>() : await loadDesktopTitles(warn);

  // merge states that share a session key (same session in two roots)
  const byKey = new Map<string, FileState>();
  for (const st of states) {
    const prev = byKey.get(st.sessionKey);
    if (!prev) {
      byKey.set(st.sessionKey, st);
      continue;
    }
    prev.timestamps.push(...st.timestamps);
    prev.userMessages += st.userMessages;
    prev.turns += st.turns;
    prev.assistantMessages += st.assistantMessages;
    prev.toolCalls += st.toolCalls;
    for (const [name, n] of st.toolNames) countToolCall(prev.toolNames, name, n);
    for (const m of st.models) prev.models.add(m);
    prev.project ||= st.project;
    prev.version ??= st.version;
    prev.title ??= st.title;
    prev.agentName ??= st.agentName;
  }

  const sessions: SessionInfo[] = [];
  for (const st of byKey.values()) {
    if (st.timestamps.length === 0) continue;
    let min = Infinity;
    let max = -Infinity;
    for (const t of st.timestamps) {
      if (t < min) min = t;
      if (t > max) max = t;
    }
    const s: SessionInfo = {
      tool: TOOL,
      sessionId: st.sessionKey,
      rootSessionId: st.parentSessionId,
      isSubagent: st.isSubagent,
      project: st.project,
      startedAt: min,
      endedAt: max,
      activeMs: activeMsFrom(st.timestamps),
      userMessages: st.userMessages,
      assistantMessages: st.assistantMessages,
      toolCalls: st.toolCalls,
      turns: st.turns,
      models: [...st.models].sort(),
    };
    const title = st.isSubagent ? (st.agentName ?? st.title) : (st.title ?? desktopTitles.get(st.sessionKey));
    const byName = toolCallsRecord(st.toolNames);
    if (byName) s.toolCallsByName = byName;
    if (title) s.title = title;
    if (st.version) s.version = st.version;
    sessions.push(s);
  }

  // historical: stats-cache days with no transcript events
  const eventDays = new Set(ctx.events.map((e) => Math.floor(e.timestamp / 86_400_000)));
  const eventDates = new Set([...eventDays].map((d) => utcDate(d * 86_400_000)));
  const historical: DailyAggregate[] = [];
  const histSeen = new Set<string>();
  for (const { root } of roots) {
    const file = path.join(root, 'stats-cache.json');
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    try {
      for (const row of parseStatsCache(JSON.parse(text), eventDates)) {
        // two roots may both cover a day; keep the first root's rows
        const k = `${row.date}|${row.model}`;
        if (histSeen.has(k)) continue;
        histSeen.add(k);
        historical.push(row);
      }
    } catch (e) {
      warn?.(`claude-code: invalid stats-cache.json at ${file}: ${(e as Error).message}`);
    }
  }

  // Limit refusals, deduped by line uuid (resumed sessions copy earlier lines) and to one per hour.
  const seenHit = new Set<string>();
  const hitList = parsed
    .flatMap(({ pf }) => pf.limitHits)
    .filter((h) => !h.uuid || (!seenHit.has(h.uuid) && seenHit.add(h.uuid)))
    .sort((a, b) => a.ts - b.ts);
  const limitHits: LimitHit[] = [];
  for (const h of hitList) {
    const prev = limitHits[limitHits.length - 1];
    if (prev && h.ts - prev.timestamp < 60 * 60_000) continue;
    limitHits.push({ tool: TOOL, timestamp: h.ts, ...(h.resetsAt ? { resetsAt: h.resetsAt } : {}) });
  }

  return {
    tool: TOOL,
    events: ctx.events,
    sessions,
    historical,
    sources: roots.map((r) => r.root),
    limitHits,
    // Claude's real limits as fetched by the opt-in usage check (clausage's own cache)
    limits: readClaudeUsageHistory(),
  };
}

export const claudeCodeParser: ToolParser = {
  tool: TOOL,
  defaultPaths(): string[] {
    return candidateRoots();
  },
  load,
  fingerprint,
};
