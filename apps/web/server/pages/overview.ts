import type { ModelBreakdown, Report, ToolId, UsageRow } from "@clausage/core";
import { displayTitle } from "@/components/sessions/links";
import { previousPeriod, rangeDays, todayIn, type Filters } from "@/lib/filters";
import { formatBucketKey } from "@/lib/format";
import { machineGroups, machineLabel } from "@/lib/machines";
import { fillDailyGaps, toolValues, type Metric, type StackedDatum } from "@/lib/series";
import { cacheEfficiencyFor, getInsights, getUsage, reportFrom, type Insights, type UsageData } from "../data";
import { dayStats, lastActiveByTool, periodStats, sessionMeta, type DayStats, type PeriodStats } from "../stats";
import { subscriptionValueData, type SubscriptionValueData } from "../subscription-usage";

export type PeriodTotals = Omit<PeriodStats, "daily" | "sessionReport">;

export interface ToolSummary {
  tool: ToolId;
  costUSD: number;
  totalTokens: number;
  sessions: number;
  activeMs: number;
  share: number | null;
  topModel?: string;
  lastActive?: { at: number; estimated: boolean };
}

export interface TopModel {
  key: string;
  label: string;
  tools: ToolId[];
  costUSD: number;
  totalTokens: number;
  breakdown: ModelBreakdown[];
}

export interface TopProject {
  key: string;
  path: string;
  /** only when the row is one computer's share of the project */
  machine?: string;
  tools: ToolId[];
  costUSD: number;
  totalTokens: number;
  sessions: number;
}

export interface ComputerUsage {
  name: string;
  label: string;
  tools: ToolId[];
  costUSD: number;
  totalTokens: number;
}

/** The part of the page that needs usage in the selected range. */
export interface OverviewUsage {
  stats: PeriodTotals;
  prev?: PeriodTotals;
  /** days in the range, when it has a start */
  days?: number;
  until: string;
  cacheSavedUSD?: number;
  daily: { cost: StackedDatum[]; tokens: StackedDatum[] };
  /** the chart's series when it isn't daily */
  grouped?: { cost: StackedDatum[]; tokens: StackedDatum[] };
  chartTotals: { costUSD: number; totalTokens: number };
  estimatedPeriods: number;
  insights: Insights;
  tools: ToolSummary[];
  shareOf: "cost" | "tokens";
  computers: ComputerUsage[];
  models: { rows: TopModel[]; count: number; totalCost: number };
  projects: { rows: TopProject[]; count: number };
}

export interface OverviewModel {
  filters: Filters;
  now: number;
  today: string;
  todayStats: DayStats;
  subscriptions: SubscriptionValueData;
  /** data folders scanned for the selected tools */
  sourceCount: number;
  /** null when nothing was recorded in the range */
  usage: OverviewUsage | null;
  checking: boolean;
}

const TOP = 5;

export async function overviewModel(filters: Filters): Promise<OverviewModel> {
  const now = Date.now();
  const today = todayIn(filters.tz, now);
  const prevFilters = previousPeriod(filters, now);
  const rangeHasToday = (!filters.since || filters.since <= today) && (!filters.until || filters.until >= today);
  const [data, prev, todayData, { checking, ...subscriptions }] = await Promise.all([
    getUsage(filters),
    prevFilters ? getUsage(prevFilters).catch(() => undefined) : undefined,
    rangeHasToday ? undefined : getUsage({ ...filters, range: "custom", since: today, until: today, fresh: false }).catch(() => undefined),
    subscriptionValueData(filters, now),
  ]);
  return {
    filters,
    now,
    today,
    todayStats: dayStats((todayData ?? data).events, today, data.timezone),
    subscriptions,
    sourceCount: Object.values(data.sources).reduce((n, list) => n + list.length, 0),
    usage: data.events.length || data.historical.length ? await usageFor(data, prev && totalsOf(periodStats(prev, prevFilters!)), filters, now, today) : null,
    checking,
  };
}

async function usageFor(data: UsageData, prev: PeriodTotals | undefined, filters: Filters, now: number, today: string): Promise<OverviewUsage> {
  const period = periodStats(data, filters);
  const { daily, sessionReport } = period;
  const until = filters.until ?? today;
  const fill = (metric: Metric) => fillDailyGaps(series(daily, metric, "daily"), filters.since, until, (k) => formatBucketKey(k, "daily"));
  const cost = fill("costUSD");
  const ts = filters.group === "daily" ? daily : reportFrom(data, filters.group, filters);
  const { forecast, days, sessions } = await getInsights(filters, now, sessionReport.rows);
  const models = reportFrom(data, "models", filters);
  const projects = reportFrom(data, "projects", filters);
  return {
    stats: totalsOf(period),
    prev,
    days: rangeDays(filters, now),
    until,
    cacheSavedUSD: cacheEfficiencyFor(data, "total")[0]?.savedUSD,
    daily: { cost, tokens: fill("totalTokens") },
    ...(ts === daily ? {} : { grouped: { cost: series(ts, "costUSD", filters.group), tokens: series(ts, "totalTokens", filters.group) } }),
    chartTotals: { costUSD: ts.totals.costUSD, totalTokens: ts.totals.totalTokens },
    estimatedPeriods: ts.rows.filter((r) => r.meta?.historical).length,
    insights: {
      forecast,
      days: days.slice(0, TOP),
      // Some tools title a session with its whole first prompt; only a short label leaves the server.
      sessions: sessions.slice(0, TOP).map((s) => ({ ...s, label: displayTitle(s.label, 60) ?? "" })),
    },
    ...toolSummaries(data, filters, sessionReport),
    computers: computers(data),
    models: {
      rows: models.rows.slice(0, TOP).map((r) => ({ key: r.key, label: r.label, tools: r.tools, costUSD: r.costUSD, totalTokens: r.totalTokens, breakdown: r.breakdown })),
      count: models.rows.length,
      totalCost: models.totals.costUSD,
    },
    projects: { rows: projects.rows.slice(0, TOP).map(topProject), count: projects.rows.length },
  };
}

function topProject(r: UsageRow): TopProject {
  return {
    key: r.key,
    // rows are keyed "path@machine" when several computers are synced
    path: (r.meta?.project as string | undefined) ?? r.key,
    machine: typeof r.meta?.machine === "string" && r.key.includes("@") ? r.meta.machine : undefined,
    tools: r.tools,
    costUSD: r.costUSD,
    totalTokens: r.totalTokens,
    sessions: Number(r.meta?.sessions ?? 0),
  };
}

function series(report: Report, metric: Metric, group: Filters["group"]): StackedDatum[] {
  return report.rows.map((row: UsageRow) => {
    const base = formatBucketKey(row.key, group);
    const estimated = Boolean(row.meta?.historical);
    return {
      key: row.key,
      label: estimated ? `${base} (estimated)` : base,
      short: estimated ? `${base}*` : undefined,
      values: toolValues(row, metric),
    };
  });
}

function totalsOf(stats: PeriodStats): PeriodTotals {
  const { daily, sessionReport, ...totals } = stats;
  void daily;
  void sessionReport;
  return totals;
}

function toolSummaries(data: UsageData, filters: Filters, sessionReport: Report): Pick<OverviewUsage, "tools" | "shareOf"> {
  const tools = reportFrom(data, "tools", filters);
  const byTool = new Map(tools.rows.map((r) => [r.key as ToolId, r]));
  const sessions = new Map<ToolId, { count: number; activeMs: number }>();
  for (const row of sessionReport.rows) {
    const m = sessionMeta(row);
    const s = sessions.get(m.tool) ?? { count: 0, activeMs: 0 };
    s.count += 1;
    s.activeMs += m.activeMs || 0;
    sessions.set(m.tool, s);
  }
  const last = lastActiveByTool(data);
  const byCost = tools.totals.costUSD > 0;
  const total = byCost ? tools.totals.costUSD : tools.totals.totalTokens;
  const summaries = filters.tools.map((t): ToolSummary => {
    const row = byTool.get(t);
    const models = new Map<string, { model: string; costUSD: number; totalTokens: number }>();
    for (const b of row?.breakdown ?? []) {
      const sum = models.get(b.model) ?? { model: b.model, costUSD: 0, totalTokens: 0 };
      sum.costUSD += b.costUSD;
      sum.totalTokens += b.totalTokens;
      models.set(b.model, sum);
    }
    const top = [...models.values()].sort((a, b) => b.costUSD - a.costUSD || b.totalTokens - a.totalTokens)[0];
    const value = row ? (byCost ? row.costUSD : row.totalTokens) : 0;
    return {
      tool: t,
      costUSD: row?.costUSD ?? 0,
      totalTokens: row?.totalTokens ?? 0,
      sessions: sessions.get(t)?.count ?? 0,
      activeMs: sessions.get(t)?.activeMs ?? 0,
      share: total > 0 ? value / total : null,
      topModel: top?.model || undefined,
      lastActive: last[t],
    };
  });
  return { tools: summaries, shareOf: byCost ? "cost" : "tokens" };
}

/** Cost and tokens per computer; empty unless usage from more than one computer is synced. */
function computers(data: UsageData): ComputerUsage[] {
  const by = new Map<string, { cost: number; tokens: number; tools: Set<ToolId> }>();
  const add = (x: UsageData["events"][number] | UsageData["historical"][number]) => {
    const k = x.machine ?? "";
    let m = by.get(k);
    if (!m) by.set(k, (m = { cost: 0, tokens: 0, tools: new Set<ToolId>() }));
    m.cost += x.costUSD ?? 0;
    m.tokens += x.inputTokens + x.outputTokens + x.cacheReadTokens + x.cacheWriteTokens;
    m.tools.add(x.tool);
  };
  data.events.forEach(add);
  data.historical.forEach(add);
  return machineGroups(data.machines, by.keys()).map((name) => {
    const m = by.get(name)!;
    return { name, label: machineLabel(data.machines, name), tools: [...m.tools].sort(), costUSD: m.cost, totalTokens: m.tokens };
  });
}
