import type { ToolId } from "@clausage/core";
import type { Filters } from "@/lib/filters";
import { formatBucketKey } from "@/lib/format";
import { machineGroups, machineLabel } from "@/lib/machines";
import { fillDailyGaps, stackedSeries, type StackedDatum } from "@/lib/series";
import { getUsage, reportFrom } from "../data";

export interface ProjectRow {
  key: string;
  path: string;
  machine?: string;
  tools: ToolId[];
  sessions: number;
  totalTokens: number;
  costUSD: number;
  lastActive?: number;
}

export interface ProjectsModel {
  filters: Filters;
  now: number;
  timezone: string;
  totals: { costUSD: number; totalTokens: number };
  rows: ProjectRow[];
  /** computers to list separately; empty for one list */
  groups: Array<{ name: string; label: string }>;
  /** cost over time for `?project=` */
  detail?: { project: string; costUSD: number; totalTokens: number; series: StackedDatum[] };
}

export async function projectsModel(filters: Filters): Promise<ProjectsModel> {
  const data = await getUsage(filters);
  const report = reportFrom(data, "projects", filters, { breakdown: false });
  const groups = machineGroups(data.machines, report.rows.map((r) => r.meta?.machine as string | undefined));
  const lastActive = new Map<string, number>();
  for (const e of data.events) {
    const k = groups.length ? `${e.project || ""}@${e.machine ?? ""}` : e.project || "";
    if (e.timestamp > (lastActive.get(k) ?? 0)) lastActive.set(k, e.timestamp);
  }
  return {
    filters,
    now: data.loadedAt,
    timezone: data.timezone,
    totals: { costUSD: report.totals.costUSD, totalTokens: report.totals.totalTokens },
    rows: report.rows.map((r) => ({
      key: r.key,
      path: (r.meta?.project as string | undefined) ?? r.key,
      machine: r.meta?.machine as string | undefined,
      tools: r.tools,
      sessions: Number(r.meta?.sessions ?? 0),
      totalTokens: r.totalTokens,
      costUSD: r.costUSD,
      lastActive: lastActive.get(r.key),
    })),
    groups: groups.map((name) => ({ name, label: machineLabel(data.machines, name) })),
    detail: filters.project ? projectDetail(data, filters, filters.project) : undefined,
  };
}

function projectDetail(data: Awaited<ReturnType<typeof getUsage>>, filters: Filters, project: string): ProjectsModel["detail"] {
  const report = reportFrom(data, filters.group, filters);
  const label = (key: string) => formatBucketKey(key, filters.group);
  const series = stackedSeries(report, "costUSD", (r) => label(r.key));
  return {
    project,
    costUSD: report.totals.costUSD,
    totalTokens: report.totals.totalTokens,
    series: filters.group === "daily" ? fillDailyGaps(series, filters.since, filters.until, label) : series,
  };
}
