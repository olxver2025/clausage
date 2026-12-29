import {
  buildReport,
  cacheEfficiency,
  createUsageStore,
  dailySeries,
  dailySpikes,
  forecastMonth,
  sessionSpikes,
  endOfDay,
  limitStatus,
  loadLimitConfig,
  loadSyncConfig,
  readCodexRateLimits,
  reportedWindows,
  resolveTimezone,
  startOfDay,
  type BuildReportOptions,
  type CacheEfficiency,
  type CacheGroup,
  type MonthForecast,
  type Spike,
  type CodexRateLimits,
  type LimitConfig,
  type ToolLimitStatus,
  type LoadUsageOptions,
  type LoadUsageResult,
  type ModelPricing,
  type PricingTable,
  type Report,
  type ReportKind,
  type SyncConfig,
  type SyncStatus,
  type ToolId,
  type UsageStore,
} from "@clausage/core";
import { addDays, parseFilters, todayIn, type Filters } from "@/lib/filters";
import { detectSubscriptions, type DetectedSubscriptions } from "@/lib/subscriptions";

export type { Filters } from "@/lib/filters";

/** how long loaded usage answers without checking the logs again */
const TTL_MS = 30_000;
/** filter sets kept at once; each holds references to its events, not copies */
const MAX_ENTRIES = 12;

export interface PricingInfo {
  source: "live" | "cache" | "embedded";
  fetchedAt?: string;
  models: number;
}

export interface UsageData extends Omit<LoadUsageResult, "pricing"> {
  pricing: PricingInfo;
  /** deduplicated warnings, in first-seen order */
  uniqueWarnings: string[];
  /** epoch ms when the logs were parsed */
  loadedAt: number;
  /** resolved IANA zone used for date boundaries */
  timezone: string;
  /** the load options' epoch range, for display */
  sinceMs?: number;
  untilMs?: number;
}

interface Entry {
  at: number;
  promise: Promise<UsageData>;
}

interface State {
  store: UsageStore;
  usage: Map<string, Entry>;
  sweep?: NodeJS.Timeout;
  rate?: { at: number; promise: Promise<CodexRateLimits | null> };
  sync?: { at: number; config: SyncConfig };
  limits?: { at: number; config: LimitConfig };
}

/** One per process, on globalThis so that Vite's dev reloads keep the loaded logs. */
const state: State = ((globalThis as { __clausage?: State }).__clausage ??= {
  store: createUsageStore({ offload: true, recordLimits: true }),
  usage: new Map(),
});

/** Stop timers and close the index. */
export async function closeData(): Promise<void> {
  clearTimeout(state.sweep);
  state.usage.clear();
  await state.store.close();
}

/** This computer's sync config, re-read at most every few seconds (it's a tiny local file). */
export function syncConfig(): SyncConfig {
  const now = Date.now();
  const hit = state.sync;
  if (hit && now - hit.at < 5_000) return hit.config;
  const config = loadSyncConfig();
  state.sync = { at: now, config };
  return config;
}

/** Usage-limit settings (config.json), re-read at most every few seconds. */
export function limitConfig(): LimitConfig {
  const now = Date.now();
  const hit = state.limits;
  if (hit && now - hit.at < 5_000) return hit.config;
  const config = loadLimitConfig();
  state.limits = { at: now, config };
  return config;
}

export function loadOptionsFor(filters: Filters): LoadUsageOptions {
  const timezone = resolveTimezone(filters.tz);
  return {
    sync: syncConfig(),
    machines: filters.machines,
    tools: filters.tools,
    since: filters.since ? startOfDay(filters.since, timezone) : undefined,
    until: filters.until ? endOfDay(filters.until, timezone) : undefined,
    mode: filters.mode,
    includeSubagents: filters.subagents,
    project: filters.project,
    timezone,
  };
}

function keyFor(opts: LoadUsageOptions): string {
  return JSON.stringify([
    [...(opts.tools ?? [])].sort(),
    opts.since ?? null,
    opts.until ?? null,
    opts.mode ?? "auto",
    opts.includeSubagents !== false,
    opts.project ?? null,
    opts.timezone ?? null,
    [...(opts.machines ?? [])].sort(),
    opts.sync ? [opts.sync.machineName, opts.sync.folder ?? null] : null,
  ]);
}

const pricingTables = new WeakMap<UsageData, PricingTable>();

/** Resolve a model's price with the same table the usage data was costed with. */
export function lookupPricing(data: UsageData, model: string, tool?: ToolId): ModelPricing | null {
  return pricingTables.get(data)?.lookup(model, tool) ?? null;
}

/** Prompt-cache hit rate and savings at list prices, with the table the data was costed with. */
export function cacheEfficiencyFor(data: UsageData, group: CacheGroup): CacheEfficiency[] {
  const table = pricingTables.get(data);
  return table ? cacheEfficiency(data.events, table, group, { timezone: data.timezone }) : [];
}

export interface Insights {
  forecast: MonthForecast;
  /** unusual days in the selected range, newest first */
  days: Spike[];
  /** unusual sessions in the selected range, most unusual first */
  sessions: Spike[];
}

/**
 * Month-end forecast (always this month and the last weeks, whatever the page's range) and unusual
 * days and sessions within the page's range and filters. `sessionRows` saves building the session
 * report again when the caller has it.
 */
export async function getInsights(filters: Filters, now = Date.now(), sessionRows?: Report["rows"]): Promise<Insights> {
  const today = todayIn(filters.tz, now);
  const [data, recent] = await Promise.all([
    getUsage(filters),
    getUsage({ ...filters, range: "custom", since: addDays(today, -45), until: today, fresh: false }),
  ]);
  const forecast = forecastMonth(recent.events, recent.historical, { timezone: recent.timezone, now });
  const days = dailySpikes(dailySeries(data.events, data.historical, { timezone: data.timezone }));
  const sessions = sessionSpikes(sessionRows ?? reportFrom(data, "session", filters, { breakdown: false }).rows);
  return { forecast, days, sessions };
}

async function load(opts: LoadUsageOptions, fresh: boolean): Promise<UsageData> {
  const res = await state.store.loadUsage(opts, { fresh, maxAgeMs: TTL_MS });
  const { pricing, ...rest } = res;
  const data: UsageData = {
    ...rest,
    pricing: { source: pricing.source, fetchedAt: pricing.fetchedAt, models: pricing.size },
    uniqueWarnings: [...new Set(res.warnings)],
    loadedAt: Date.now(),
    timezone: opts.timezone ?? resolveTimezone(),
    sinceMs: opts.since,
    untilMs: opts.until,
  };
  pricingTables.set(data, pricing);
  return data;
}

/** Expired entries are never served again; drop them so they don't keep an old dataset alive. */
function sweep(): void {
  const now = Date.now();
  for (const [k, e] of state.usage) if (now - e.at >= TTL_MS) state.usage.delete(k);
  clearTimeout(state.sweep);
  if (state.usage.size) state.sweep = setTimeout(sweep, TTL_MS).unref();
}

/** Costed usage for the filters. Cached for 30s per filter set; `filters.fresh` bypasses it. */
export async function getUsage(filters: Filters): Promise<UsageData> {
  const opts = loadOptionsFor(filters);
  const key = keyFor(opts);
  const now = Date.now();
  const hit = state.usage.get(key);
  if (hit && !filters.fresh && now - hit.at < TTL_MS) return hit.promise;

  const promise = load(opts, filters.fresh);
  state.usage.delete(key);
  state.usage.set(key, { at: now, promise });
  promise.catch(() => {
    if (state.usage.get(key)?.promise === promise) state.usage.delete(key);
  });
  sweep();
  for (const k of state.usage.keys()) {
    if (state.usage.size <= MAX_ENTRIES) break;
    if (k !== key) state.usage.delete(k);
  }
  return promise;
}

/** Check the logs and settings again on the next load. Only files that changed are read. */
export function clearUsageCache(): void {
  state.usage.clear();
  state.sync = undefined;
  state.limits = undefined;
  state.rate = undefined;
  state.store.invalidate();
}

export type ReportOptions = Pick<BuildReportOptions, "order" | "breakdown" | "sessionLengthHours" | "startOfWeek"> & {
  /** anchor blocks to reported limit windows and add limit usage (blocks only) */
  limits?: boolean;
};

const HISTORICAL_KINDS: ReadonlySet<ReportKind> = new Set(["daily", "weekly", "monthly", "models", "tools"]);

export function reportFrom(data: UsageData, kind: ReportKind, filters: Filters, opts: ReportOptions = {}): Report {
  const { limits, ...rest } = opts;
  const report = buildReport(kind, data.events, data.sessions, {
    timezone: filters.tz,
    historical: HISTORICAL_KINDS.has(kind) ? data.historical : undefined,
    ...rest,
    ...(limits && kind === "blocks" ? { blockLimits: blockLimitsFor(data) } : {}),
  });
  report.warnings = data.uniqueWarnings;
  return report;
}

export async function getReport(kind: ReportKind, filters: Filters, opts: ReportOptions = {}): Promise<Report> {
  return reportFrom(await getUsage(filters), kind, filters, opts);
}

/** Latest Codex rate-limit snapshot (cached 30s). Never includes balances. */
export async function getCodexRateLimits(fresh = false): Promise<CodexRateLimits | null> {
  const now = Date.now();
  const hit = state.rate;
  if (hit && !fresh && now - hit.at < TTL_MS) return hit.promise;
  const promise = Promise.resolve(readCodexRateLimits()).catch(() => null);
  state.rate = { at: now, promise };
  return promise;
}

export interface SourcesSummary {
  sources: Record<ToolId, string[]>;
  pricing: PricingInfo;
  warnings: string[];
  loadedAt: number;
  timezone: string;
}

/** Data sources, pricing and warnings for an unfiltered load (all tools, all time). */
export async function getSourcesSummary(): Promise<SourcesSummary> {
  const data = await getUsage(parseFilters({ range: "all" }));
  return {
    sources: data.sources,
    pricing: data.pricing,
    warnings: data.uniqueWarnings,
    loadedAt: data.loadedAt,
    timezone: data.timezone,
  };
}

/** Sync folder status: this computer's snapshot and the other computers found. */
export function getSyncStatus(): SyncStatus {
  return state.store.syncStatus(syncConfig());
}

/** Write this computer's snapshot now. */
export async function publishSnapshot(): Promise<SyncStatus> {
  state.sync = undefined;
  const config = syncConfig();
  if (!config.folder) throw new Error("Choose a sync folder first.");
  return config.publish === false ? state.store.syncStatus(config) : state.store.syncPublish(config);
}

function blockLimitsFor(data: UsageData) {
  const config = limitConfig();
  const fiveHourTokens: Partial<Record<ToolId, number>> = {};
  for (const [tool, c] of Object.entries(config)) if (c?.fiveHourTokens) fiveHourTokens[tool as ToolId] = c.fiveHourTokens;
  return { anchors: reportedWindows(data.limits), fiveHourTokens, hits: data.limitHits ?? [] };
}

export interface ClaudeUsageState {
  enabled: boolean;
  /** why the last fetch failed, in plain words */
  error?: string;
  fetchedAt?: number;
}

export interface LimitStatus {
  tools: ToolLimitStatus[];
  now: number;
  timezone: string;
  claude: ClaudeUsageState;
  /** an account is being asked for its limits right now; ask again shortly for its answer */
  checking: boolean;
}

/**
 * Current 5-hour and weekly limit status per tool. Uses the last 35 days regardless of the page's
 * date range (the current windows, and the history the window-size estimate needs), with the page's
 * tool and computer filters. Never waits for a provider's answer unless `wait` is set.
 */
export async function getLimitStatus(filters: Filters, wait = false): Promise<LimitStatus> {
  const today = todayIn(filters.tz);
  const localName = syncConfig().machineName;
  const localSelected = !filters.machines.length || filters.machines.includes(localName);
  const live = () => ({
    claude: localSelected && filters.tools.includes("claude-code") ? state.store.claudeUsage() : null,
    codex: localSelected && filters.tools.includes("codex") ? state.store.codexUsage() : null,
  });
  let { claude: claudeLive, codex: codexLive } = live();
  const recent = await getUsage({ ...filters, range: "custom", since: addDays(today, -35), until: today, project: undefined, subagents: true, mode: "auto" });
  if (wait) {
    await state.store.limitsSettled();
    ({ claude: claudeLive, codex: codexLive } = live());
  }
  const claudeResult = claudeLive?.result;
  const codexResult = codexLive?.result;
  // the fresh fetch may be newer than the history the cached parse has
  const limits = [...(recent.limits ?? [])];
  if (claudeResult?.ok) limits.push({ ...claudeResult.snapshot, machine: localName });
  if (codexResult?.ok) limits.push({ ...codexResult.snapshot, machine: localName });
  const claude: ClaudeUsageState = {
    enabled: claudeLive !== null,
    ...(claudeResult ? (claudeResult.ok ? { fetchedAt: claudeResult.snapshot.timestamp } : { error: claudeResult.error }) : {}),
  };
  const asOf = Date.now();
  const tools = limitStatus({
    events: recent.events,
    limits,
    limitHits: recent.limitHits,
    config: limitConfig(),
    now: asOf,
    timezone: recent.timezone,
    ...(filters.allTools ? {} : { tools: filters.tools }),
  });
  const codex = tools.find((t) => t.tool === "codex");
  if (codex && codexResult && !codexResult.ok) codex.resetError = codexResult.error;
  return { tools, now: asOf, timezone: recent.timezone, claude, checking: Boolean(claudeLive?.checking || codexLive?.checking) };
}

/** Limit status for the auto-start scheduler: every computer, with the providers' own answers. */
export async function getAutostartLimitStatus(tools: ToolId[]): Promise<ToolLimitStatus[]> {
  return (await getLimitStatus(parseFilters({ range: "30d", tools: tools.join(",") }), true)).tools;
}

export async function getDetectedSubscriptions(): Promise<{ detected: DetectedSubscriptions; checking: boolean }> {
  const status = await getLimitStatus(parseFilters({ range: "30d" }));
  return { detected: detectSubscriptions(status.tools), checking: status.checking };
}
