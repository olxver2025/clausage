import type {
  LimitHit,
  LimitSnapshot,
  CostMode,
  DailyAggregate,
  LoadOptions,
  ParseResult,
  SessionInfo,
  ToolId,
  ToolParser,
  UsageEvent,
} from './types.js';
import { TOOL_IDS } from './types.js';
import { dateKey } from './aggregate.js';
import { claudeCodeParser } from './parsers/claude-code.js';
import { codexParser } from './parsers/codex.js';
import { grokParser } from './parsers/grok.js';
import { opencodeParser } from './parsers/opencode.js';
import { hermesParser } from './parsers/hermes.js';
import { openclawParser, piParser } from './parsers/openclaw.js';
import { geminiParser } from './parsers/gemini.js';
import { ampParser } from './parsers/amp.js';
import { qwenParser } from './parsers/qwen.js';
import { copilotParser } from './parsers/copilot.js';
import { aiderParser } from './parsers/aider.js';
import { antigravityParser } from './parsers/antigravity.js';
import { applyCosts, costForAggregate, loadPricing, type PricingTable } from './pricing.js';
import { readRemoteSnapshots, type MachineSnapshot, type SyncConfig } from './sync.js';

export const PARSERS: Record<ToolId, ToolParser> = {
  'claude-code': claudeCodeParser,
  codex: codexParser,
  grok: grokParser,
  opencode: opencodeParser,
  hermes: hermesParser,
  openclaw: openclawParser,
  pi: piParser,
  gemini: geminiParser,
  amp: ampParser,
  qwen: qwenParser,
  copilot: copilotParser,
  aider: aiderParser,
  antigravity: antigravityParser,
};

export interface LoadUsageOptions extends LoadOptions {
  tools?: ToolId[];
  offline?: boolean;
  /** re-download the pricing table even when the cache is fresh */
  refreshPricing?: boolean;
  /** pricing cache directory override */
  pricingCacheDir?: string;
  mode?: CostMode;
  /** include subagent / sidechain events and sessions (default true) */
  includeSubagents?: boolean;
  /** case-insensitive substring filter on the project path */
  project?: string;
  /** keep historical aggregates for (tool, UTC day) pairs that also have event data (default false) */
  keepOverlappingHistorical?: boolean;
  /** IANA timezone of the report; used to match historical (calendar-date) rows to since/until */
  timezone?: string;
  /**
   * Multi-computer sync. Local events and sessions are tagged with `machineName`, and when a folder
   * is set every other computer's snapshot in it is merged in (tagged with its own name).
   */
  sync?: SyncConfig;
  /** only these computers (by name); default all */
  machines?: string[];
}

export interface MachineInfo {
  name: string;
  /** this computer */
  local: boolean;
  /** epoch ms of the snapshot (remote machines only) */
  exportedAt?: number;
  tools: ToolId[];
}

export interface LoadUsageResult {
  events: UsageEvent[];
  sessions: SessionInfo[];
  historical: DailyAggregate[];
  pricing: PricingTable;
  sources: Record<ToolId, string[]>;
  warnings: string[];
  /** computers in the load (just this one unless sync is set up) */
  machines: MachineInfo[];
  /** usage-limit snapshots reported by the tools (all time, oldest first) */
  limits: LimitSnapshot[];
  /** requests refused for a usage limit (all time, oldest first) */
  limitHits: LimitHit[];
}

/** One tool's raw (unfiltered, uncosted) parse. */
export interface ToolLoad {
  result: ParseResult;
  warnings: string[];
  /** session id -> project, before sessions are attributed to their root's project */
  projects: Map<string, string>;
}

function toolLoad(result: ParseResult, warnings: string[] = []): ToolLoad {
  const projects = new Map<string, string>();
  for (const s of result.sessions) if (s.project && (!s.isSubagent || !projects.has(s.sessionId))) projects.set(s.sessionId, s.project);
  return { result, warnings, projects };
}

/** Parse one tool. Failures become a warning and an empty result. */
export async function loadTool(tool: ToolId, opts: LoadOptions = {}, onWarn?: (m: string) => void): Promise<ToolLoad> {
  const warnings: string[] = [];
  const warn = (m: string) => {
    warnings.push(m);
    onWarn?.(m);
  };
  try {
    return toolLoad(await PARSERS[tool].load({ ...opts, warn }), warnings);
  } catch (err) {
    warn(`${tool}: failed to load usage data: ${(err as Error)?.message ?? String(err)}`);
    return toolLoad({ tool, events: [], sessions: [], historical: [], sources: [] }, warnings);
  }
}

/** Raw (unfiltered, uncosted) parses for the given tools. Tools that fail to load are left out. */
export async function parseTools(
  tools: readonly ToolId[],
  opts: { paths?: LoadOptions['paths']; warn?: (m: string) => void } = {},
): Promise<ParseResult[]> {
  const warn = opts.warn ?? (() => {});
  const settled = await Promise.allSettled(tools.filter((t) => t in PARSERS).map((t) => PARSERS[t].load({ paths: opts.paths, warn })));
  return settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
}

function utcDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

const mkey = (m: string | undefined) => m ?? '';

/**
 * Everything loaded, merged across tools and computers: tagged, attributed to projects, deduped and
 * in time order, but not yet filtered or costed. Selecting from it copies no events.
 */
export interface UsageDataset {
  events: UsageEvent[];
  sessions: SessionInfo[];
  historical: DailyAggregate[];
  /** `machine|tool:UTC day` pairs that have events */
  covered: Set<string>;
  limits: LimitSnapshot[];
  limitHits: LimitHit[];
  sources: Record<ToolId, string[]>;
  machines: MachineInfo[];
  /** in the order the tools were given */
  toolWarnings: Array<{ tool: ToolId; warnings: string[] }>;
}

/**
 * Merge raw parses with the other computers' snapshots. Tags and attributes the parsed events and
 * sessions in place (repeatable: the same loads can be merged again).
 */
export function buildDataset(loads: readonly ToolLoad[], sync?: SyncConfig, remotes: readonly MachineSnapshot[] = []): UsageDataset {
  const sources = Object.fromEntries(TOOL_IDS.map((t) => [t, [] as string[]])) as Record<ToolId, string[]>;
  const machines: MachineInfo[] = [];
  const parts: ToolLoad[] = [];
  for (const load of loads) {
    const r = load.result;
    sources[r.tool] = r.sources ?? [];
    if (!sync) {
      parts.push(load);
      continue;
    }
    const machine = sync.machineName;
    for (const e of r.events) e.machine = machine;
    for (const s of r.sessions) s.machine = machine;
    parts.push({
      ...load,
      result: {
        ...r,
        limits: r.limits?.map((l) => ({ ...l, machine })),
        limitHits: r.limitHits?.map((h) => ({ ...h, machine })),
        historical: (r.historical ?? []).map((h) => ({ ...h, machine })),
      },
    });
  }
  if (sync) {
    machines.push({
      name: sync.machineName,
      local: true,
      tools: loads.filter(({ result: r }) => r.events.length || r.historical?.length).map(({ result: r }) => r.tool),
    });
    const wanted = new Set(loads.map((l) => l.result.tool));
    const taken = new Set([sync.machineName]);
    for (const snap of remotes) {
      // Two computers with the same display name stay apart.
      let name = snap.machineName;
      for (let i = 2; taken.has(name); i++) name = `${snap.machineName} (${i})`;
      taken.add(name);
      machines.push({ name, local: false, exportedAt: snap.exportedAt, tools: snap.tools });
      for (const r of snap.results) {
        if (!wanted.has(r.tool)) continue;
        // copies: the snapshots are cached and shared
        parts.push(
          toolLoad({
            ...r,
            sources: [],
            events: r.events.map((e) => ({ ...e, machine: name, costUSD: 0, costUnknown: undefined })),
            sessions: r.sessions.map((s) => ({ ...s, machine: name })),
            historical: (r.historical ?? []).map((h) => ({ ...h, machine: name, costUSD: undefined, costUnknown: undefined })),
            limits: r.limits?.map((l) => ({ ...l, machine: name })),
            limitHits: r.limitHits?.map((h) => ({ ...h, machine: name })),
          }),
        );
      }
    }
  }

  const events: UsageEvent[] = [];
  const sessions: SessionInfo[] = [];
  const historical: DailyAggregate[] = [];
  const limits: LimitSnapshot[] = [];
  const limitHits: LimitHit[] = [];
  const covered = new Set<string>();
  const seenEvents = new Set<string>();
  const seenSessions = new Set<string>();
  for (const { result: r, projects } of parts) {
    // Attribute every event to its root session's project, so a session whose cwd
    // wandered into sub-directories (or whose subagents ran elsewhere) stays one project.
    for (const s of r.sessions) {
      const p = s.isSubagent && s.rootSessionId ? projects.get(s.rootSessionId) : undefined;
      if (p) s.project = p;
      const k = `${mkey(s.machine)}|${s.tool}:${s.sessionId}`;
      if (seenSessions.has(k)) continue;
      seenSessions.add(k);
      sessions.push(s);
    }
    // events: dedupe by id (first wins)
    let coveredUntil = -Infinity;
    let coveredFrom = Infinity;
    for (const e of r.events) {
      const p = projects.get(e.rootSessionId || e.sessionId);
      if (p) e.project = p;
      if (r.historical?.length && (e.timestamp >= coveredUntil || e.timestamp < coveredFrom)) {
        covered.add(`${mkey(e.machine)}|${e.tool}:${utcDay(e.timestamp)}`);
        coveredFrom = Math.floor(e.timestamp / 86_400_000) * 86_400_000;
        coveredUntil = coveredFrom + 86_400_000;
      }
      if (seenEvents.has(e.id)) continue;
      seenEvents.add(e.id);
      if (Number.isFinite(e.timestamp)) events.push(e);
    }
    // A historical row is a calendar date, as stored by the source
    for (const h of r.historical ?? []) if (/^\d{4}-\d{2}-\d{2}$/.test(h.date)) historical.push(h);
    for (const l of r.limits ?? []) limits.push(l);
    for (const h of r.limitHits ?? []) limitHits.push(h);
  }
  events.sort((a, b) => a.timestamp - b.timestamp);
  historical.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  limits.sort((a, b) => a.timestamp - b.timestamp);
  limitHits.sort((a, b) => a.timestamp - b.timestamp);

  return {
    events,
    sessions,
    historical,
    covered,
    limits,
    limitHits,
    sources,
    machines,
    toolWarnings: loads.map((l) => ({ tool: l.result.tool, warnings: l.warnings })),
  };
}

/** Index of the first event at or after `ts`. */
function lowerBound(events: readonly UsageEvent[], ts: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid]!.timestamp < ts) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export type UsageSelection = Pick<
  LoadUsageOptions,
  'since' | 'until' | 'mode' | 'includeSubagents' | 'project' | 'keepOverlappingHistorical' | 'timezone' | 'machines'
> & { tools: readonly ToolId[] };

/**
 * Filter a dataset by tool / date / project / computer / subagent. Events and sessions are the
 * dataset's own objects. `events` may be given separately (the same events, costed another way).
 */
export function selectUsage(
  ds: UsageDataset,
  sel: UsageSelection,
  pricing: PricingTable,
  warn: (m: string) => void,
  events: readonly UsageEvent[] = ds.events,
): Omit<LoadUsageResult, 'warnings'> {
  const { since, until } = sel;
  const tools = new Set(sel.tools);
  const machines = sel.machines?.length ? new Set(sel.machines) : undefined;
  const machineOk = (m: string | undefined) => !machines || machines.has(mkey(m));
  const includeSub = sel.includeSubagents !== false;
  const needle = sel.project?.toLowerCase();
  const matches = new Map<string, boolean>();
  const projectOk = (p: string): boolean => {
    if (!needle) return true;
    let ok = matches.get(p);
    if (ok === undefined) matches.set(p, (ok = (p || '').toLowerCase().includes(needle)));
    return ok;
  };

  const from = since === undefined ? 0 : lowerBound(events, since);
  let to = until === undefined ? events.length : lowerBound(events, until);
  while (to < events.length && events[to]!.timestamp === until) to++; // inclusive
  const picked: UsageEvent[] = [];
  for (let i = from; i < to; i++) {
    const e = events[i]!;
    if (tools.has(e.tool) && (includeSub || !e.isSubagent) && projectOk(e.project) && machineOk(e.machine)) picked.push(e);
  }

  // sessions overlapping the range
  const sessions = ds.sessions.filter(
    (s) =>
      tools.has(s.tool) &&
      (includeSub || !s.isSubagent) &&
      machineOk(s.machine) &&
      projectOk(s.project) &&
      !(since !== undefined && Number.isFinite(s.endedAt) && s.endedAt < since) &&
      !(until !== undefined && Number.isFinite(s.startedAt) && s.startedAt > until),
  );

  // historical: drop days already covered by events of the same tool
  const historical: DailyAggregate[] = [];
  if (!needle && ds.historical.length) {
    // Reports label a historical row with its date. Compare it as a date against the range's calendar
    // dates in the report timezone, so --since/--until D selects day D only, not a neighbouring day
    // that merely overlaps the range by the zone offset.
    const sinceDay = since !== undefined ? dateKey(since, sel.timezone) : undefined;
    const untilDay = until !== undefined ? dateKey(until, sel.timezone) : undefined;
    for (const h of ds.historical) {
      if (!tools.has(h.tool) || !machineOk(h.machine)) continue;
      if (sinceDay !== undefined && h.date < sinceDay) continue;
      if (untilDay !== undefined && h.date > untilDay) continue;
      if (!sel.keepOverlappingHistorical && ds.covered.has(`${mkey(h.machine)}|${h.tool}:${h.date}`)) continue;
      historical.push({ ...h });
    }
  }
  // historical aggregates are sums over many requests: priced untiered via costForAggregate
  const unpriced = new Set<string>();
  for (const h of historical) {
    if (sel.mode === 'display') {
      h.costUSD = 0;
      continue;
    }
    const { costUSD, pricing: p } = costForAggregate(h, pricing);
    h.costUSD = costUSD;
    if (!p) {
      h.costUnknown = true;
      const k = `${h.tool}|${h.model}`;
      if (!unpriced.has(k)) {
        unpriced.add(k);
        warn(`No price for model ${h.model} (${h.tool}, historical); cost counted as $0`);
      }
    }
  }

  return {
    events: picked,
    sessions,
    historical,
    pricing,
    sources: Object.fromEntries(TOOL_IDS.map((t) => [t, tools.has(t) ? ds.sources[t] : []])) as Record<ToolId, string[]>,
    machines: ds.machines.map((m) => (m.local ? { ...m, tools: m.tools.filter((t) => tools.has(t)) } : m)),
    // Limits are account-wide and needed beyond the date range (the current window, capacity history).
    limits: ds.limits.filter((l) => tools.has(l.tool) && machineOk(l.machine)),
    limitHits: ds.limitHits.filter((h) => tools.has(h.tool) && machineOk(h.machine)),
  };
}

/** The tools a load covers: the known ones asked for, or all of them. */
export function selectedTools(tools?: readonly ToolId[]): ToolId[] {
  return (tools?.length ? tools : TOOL_IDS).filter((t, i, a) => a.indexOf(t) === i && t in PARSERS);
}

/**
 * Run the selected parsers in parallel, merge and dedupe their output, filter by date /
 * project / subagent flags, and apply costs (to events and historical aggregates).
 */
export async function loadUsage(opts: LoadUsageOptions = {}): Promise<LoadUsageResult> {
  const warnings: string[] = [];
  const warn = (m: string) => {
    warnings.push(m);
    opts.warn?.(m);
  };
  const tools = selectedTools(opts.tools);
  const [pricing, loads] = await Promise.all([
    loadPricing({
      offline: opts.offline,
      refresh: opts.refreshPricing,
      warn,
      ...(opts.pricingCacheDir ? { cacheDir: opts.pricingCacheDir } : {}),
    }),
    Promise.all(tools.map((t) => loadTool(t, { paths: opts.paths, since: opts.since, until: opts.until }, warn))),
  ]);
  const remotes = opts.sync ? readRemoteSnapshots(opts.sync, warn) : [];
  const historicalWarnings: string[] = [];
  const res = selectUsage(buildDataset(loads, opts.sync, remotes), { ...opts, tools }, pricing, (m) => historicalWarnings.push(m));
  applyCosts(res.events, pricing, opts.mode ?? 'auto', warn);
  historicalWarnings.forEach(warn);
  return { ...res, warnings };
}
