import type { ToolId } from "@clausage/core";
import { Link } from "@/client/router";
import { DataTable, type DataColumn, type DataRow } from "@/components/charts/DataTable";
import { KpiTile } from "@/components/charts/KpiTile";
import { Ticker } from "@/components/charts/Ticker";
import { ToolDot } from "@/components/charts/Legend";
import { modeDetails } from "@/components/models-projects/mode-breakdown";
import { ModelOrgIcon } from "@/components/icons/BrandIcon";
import { TodayStrip } from "@/components/overview/TodayStrip";
import { TokenComposition } from "@/components/overview/TokenComposition";
import { ToolCard } from "@/components/overview/ToolCard";
import { UsageChart } from "@/components/overview/UsageChart";
import { PageHeader, Panel } from "@/components/Panel";
import { Insights } from "@/components/overview/Insights";
import { describeRange, filtersToQuery, type Filters } from "@/lib/filters";
import { formatCost, formatDuration, formatNumber, formatPercent, formatTokens, shortPath } from "@/lib/format";
import { sumValues, type StackedDatum } from "@/lib/series";
import { TOOL_LABELS } from "@/lib/tools";
import { SubscriptionValueCards } from "@/components/subscriptions/SubscriptionValueCards";
import type { ComputerUsage, OverviewModel, OverviewUsage, PeriodTotals } from "@/server/pages/overview";

const UNIT = { daily: "day", weekly: "week", monthly: "month" } as const;

export function Overview({ model }: { model: OverviewModel }) {
  return (
    <>
      <PageHeader title="Overview" />
      <Content model={model} />
    </>
  );
}

function Content({ model }: { model: OverviewModel }) {
  const { filters, now, usage } = model;
  const todayStrip = <TodayStrip day={model.today} stats={model.todayStats} now={now} />;
  const subscriptions = <SubscriptionValueCards {...model.subscriptions} />;

  if (!usage) {
    return (
      <div className="flex flex-col gap-3">
        {todayStrip}
        {subscriptions}
        <EmptyState filters={filters} sourceCount={model.sourceCount} />
      </div>
    );
  }

  const { stats, daily, chartTotals } = usage;
  const chart = usage.grouped ?? daily;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-fg-3">
        {describeRange(filters)}
        {filters.since && ` · ${filters.since} – ${usage.until}`}
        {!filters.allTools && ` · ${filters.tools.map((t) => TOOL_LABELS[t]).join(", ")}`}
      </p>
      {todayStrip}
      {subscriptions}
      <KpiRow stats={stats} prev={usage.prev} days={usage.days} cost={daily.cost} tokens={daily.tokens} cacheSavedUSD={usage.cacheSavedUSD} />
      <Panel title="Usage over time" description={`Stacked by tool · ${formatCost(chartTotals.costUSD)} · ${formatTokens(chartTotals.totalTokens)} tokens`}>
        <UsageChart cost={chart.cost} tokens={chart.tokens} unit={UNIT[filters.group]} estimated={usage.estimatedPeriods} />
      </Panel>
      <Insights insights={usage.insights} filters={filters} />
      <ToolCards usage={usage} filters={filters} now={now} />
      <Computers computers={usage.computers} filters={filters} />
      <div className="grid gap-3 lg:grid-cols-2">
        <Panel title="Token composition" description={`${formatTokens(stats.totalTokens)} tokens`} className="lg:col-span-2">
          <TokenComposition {...stats} />
        </Panel>
        <TopModels models={usage.models} filters={filters} />
        <TopProjects projects={usage.projects} filters={filters} estimated={stats.estimatedDays > 0} />
      </div>
    </div>
  );
}

/** Relative change; null when there is nothing to compare with. */
function ratio(cur: number, prev: number | undefined): number | null {
  if (prev === undefined || !Number.isFinite(prev) || prev === 0) return null;
  return (cur - prev) / prev;
}

function KpiRow({
  stats,
  prev,
  days,
  cost,
  tokens,
  cacheSavedUSD,
}: {
  stats: PeriodTotals;
  prev?: PeriodTotals;
  days?: number;
  cost: StackedDatum[];
  tokens: StackedDatum[];
  /** what prompt caching saved versus uncached input, at list prices */
  cacheSavedUSD?: number;
}) {
  const vs = days ? `vs prev ${days}d` : undefined;
  // Percentages past +999% read as noise; those show the multiple in the sub line instead.
  const big = (cur: number, before: number | undefined) => {
    const r = prev ? ratio(cur, before) : null;
    return r !== null && r >= 10 ? `▲ ${Math.round(r + 1)}× ${vs ?? ""}`.trim() : undefined;
  };
  const delta = (cur: number, before: number | undefined) =>
    prev && !big(cur, before) ? { ratio: ratio(cur, before), goodWhen: "neutral" as const, label: vs } : undefined;
  const sub = (cur: number, before: number | undefined, rest?: string) => [big(cur, before), rest].filter(Boolean).join(" · ") || undefined;
  const hitPts = stats.cacheHit !== null && prev?.cacheHit != null ? (stats.cacheHit - prev.cacheHit) * 100 : null;
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
      <KpiTile
        label="Total cost"
        value={<Ticker value={stats.costUSD} format="cost" />}
        delta={delta(stats.costUSD, prev?.costUSD)}
        sub={sub(stats.costUSD, prev?.costUSD, stats.estimatedDays > 0 ? `incl. ${stats.estimatedDays} estimated day${stats.estimatedDays === 1 ? "" : "s"}` : undefined)}
        spark={cost.map((d) => sumValues(d.values))}
        sparkLabel="Daily cost"
        className="col-span-2 lg:col-span-1"
      />
      <KpiTile
        label="Total tokens"
        value={<Ticker value={stats.totalTokens} format="tokens" />}
        delta={delta(stats.totalTokens, prev?.totalTokens)}
        sub={sub(stats.totalTokens, prev?.totalTokens)}
        spark={tokens.map((d) => sumValues(d.values))}
        sparkLabel="Daily tokens"
        className="col-span-2 lg:col-span-1"
      />
      <KpiTile
        label="Sessions"
        value={<Ticker value={stats.sessions} format="number" />}
        delta={delta(stats.sessions, prev?.sessions)}
        sub={sub(stats.sessions, prev?.sessions, stats.sessions > 0 ? `${formatCost(stats.costUSD / stats.sessions)} avg` : undefined)}
      />
      <KpiTile
        label="Active time"
        value={<Ticker value={stats.activeMs} format="duration" />}
        delta={delta(stats.activeMs, prev?.activeMs)}
        sub={sub(stats.activeMs, prev?.activeMs, stats.sessions > 0 ? `${formatDuration(stats.activeMs / stats.sessions)} per session` : undefined)}
      />
      <KpiTile
        label="Cache-hit ratio"
        className="col-span-2 lg:col-span-1"
        value={stats.cacheHit === null ? "—" : <Ticker value={stats.cacheHit} format="percent" />}
        sub={
          [
            cacheSavedUSD !== undefined && cacheSavedUSD > 0 ? `saved ${formatCost(cacheSavedUSD)}` : undefined,
            hitPts !== null ? `${hitPts >= 0 ? "+" : "−"}${Math.abs(hitPts).toFixed(1)} pts ${vs ?? ""}`.trim() : undefined,
          ]
            .filter(Boolean)
            .join(" · ") || "cache read ÷ all input"
        }
      />
    </div>
  );
}

function ToolCards({ usage: { tools, shareOf, daily }, filters, now }: { usage: OverviewUsage; filters: Filters; now: number }) {
  return (
    <section aria-labelledby="by-tool-heading">
      <h2 id="by-tool-heading" className="sr-only">
        By tool
      </h2>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {tools.map(({ tool: t, ...summary }) => (
          <ToolCard
            key={t}
            tool={t}
            {...summary}
            spark={daily.cost.map((d) => d.values[t] ?? 0)}
            shareOf={shareOf}
            sessionsHref={`/sessions${filtersToQuery({ ...filters, tools: [t], allTools: false })}`}
            now={now}
          />
        ))}
      </div>
    </section>
  );
}

function ViewAll({ href, children }: { href: string; children: string }) {
  return (
    <Link href={href} className="text-xs text-fg-2 underline-offset-2 hover:text-fg hover:underline">
      {children} <span aria-hidden="true">→</span>
    </Link>
  );
}

function Tools({ tools }: { tools: ToolId[] }) {
  return (
    <span className="inline-flex shrink-0 gap-0.5">
      {tools.map((t) => (
        <ToolDot key={t} tool={t} />
      ))}
      <span className="sr-only">{tools.map((t) => TOOL_LABELS[t]).join(", ")}</span>
    </span>
  );
}

function TopModels({ models, filters }: { models: OverviewUsage["models"]; filters: Filters }) {
  const total = models.totalCost;
  const columns: DataColumn[] = [
    { key: "model", header: "Model", sortable: false },
    { key: "cost", header: "Cost", numeric: true, sortable: false },
    { key: "tokens", header: "Tokens", numeric: true, sortable: false, hideBelow: "sm" },
    { key: "share", header: "Share", numeric: true, sortable: false },
  ];
  const rows: DataRow[] = models.rows.map((r) => ({
    id: r.key,
    modeDetails: modeDetails(r.key, r.breakdown),
    cells: {
      model: (
        <span className="flex min-w-0 items-center gap-1.5">
          <ModelOrgIcon model={r.key} size="0.875rem" />
          <span className="truncate font-mono" title={`${r.key} · ${r.tools.map((t) => TOOL_LABELS[t]).join(", ")}`}>
            {r.label}
          </span>
        </span>
      ),
      cost: formatCost(r.costUSD),
      tokens: formatTokens(r.totalTokens),
      share: total > 0 ? formatPercent(r.costUSD / total) : "—",
    },
  }));
  return (
    <Panel title="Top models" description={`${formatNumber(models.count)} models · by cost`} actions={<ViewAll href={`/models${filtersToQuery(filters)}`}>All models</ViewAll>}>
      <DataTable caption="Top 5 models by cost" columns={columns} rows={rows} emptyMessage="No models in this range." />
    </Panel>
  );
}

function TopProjects({ projects, filters, estimated }: { projects: OverviewUsage["projects"]; filters: Filters; estimated: boolean }) {
  const columns: DataColumn[] = [
    { key: "project", header: "Project", sortable: false },
    { key: "cost", header: "Cost", numeric: true, sortable: false },
    { key: "sessions", header: "Sessions", numeric: true, sortable: false, hideBelow: "sm" },
    { key: "tokens", header: "Tokens", numeric: true, sortable: false, hideBelow: "md" },
  ];
  const rows: DataRow[] = projects.rows.map((r) => ({
    id: r.key || "(unknown)",
    cells: {
      project: (
        <span className="flex min-w-0 items-center gap-1.5">
          <Tools tools={r.tools} />
          <span className="truncate font-mono" title={r.path || undefined}>
            {r.path ? shortPath(r.path) : "(unknown)"}
          </span>
          {r.machine && <span className="truncate text-fg-3">{r.machine}</span>}
        </span>
      ),
      cost: formatCost(r.costUSD),
      sessions: formatNumber(r.sessions),
      tokens: formatTokens(r.totalTokens),
    },
  }));
  return (
    <Panel
      title="Top projects"
      description={`${formatNumber(projects.count)} projects · by cost${estimated ? " · excludes estimated days" : ""}`}
      actions={<ViewAll href={`/projects${filtersToQuery(filters)}`}>All projects</ViewAll>}
    >
      <DataTable caption="Top 5 projects by cost" columns={columns} rows={rows} emptyMessage="No projects in this range." />
    </Panel>
  );
}

function EmptyState({ filters, sourceCount: found }: { filters: Filters; sourceCount: number }) {
  const allTime = `/${filtersToQuery({ ...filters, range: "all", since: undefined, until: undefined })}`;
  const allTools = `/${filtersToQuery({ ...filters, tools: [], allTools: true })}`;
  return (
    <Panel title="No usage in this range">
      <div className="flex flex-col gap-3 text-sm text-fg-2">
        <p>
          Nothing was recorded in the selected range ({describeRange(filters)})
          {!filters.allTools && ` in ${filters.tools.map((t) => TOOL_LABELS[t]).join(", ")}`}
          {filters.project && ` for projects matching “${filters.project}”`}.
        </p>
        <p className="text-xs text-fg-3">
          {found > 0
            ? `${found} data folder${found === 1 ? " was" : "s were"} scanned. The footer lists them.`
            : "No data folders were found for the selected tools. Run Claude Code, Codex, Grok Build or OpenCode at least once, or set the tool's data directory environment variable."}
        </p>
        <div className="flex flex-wrap gap-4 text-xs">
          {filters.range !== "all" && <ViewAll href={allTime}>Show all time</ViewAll>}
          {!filters.allTools && <ViewAll href={allTools}>Show all tools</ViewAll>}
        </div>
      </div>
    </Panel>
  );
}

/** Cost and tokens per computer; only shown when usage from more than one computer is synced. */
function Computers({ computers, filters }: { computers: ComputerUsage[]; filters: Filters }) {
  if (!computers.length) return null;
  const total = computers.reduce((n, m) => n + m.costUSD, 0);
  const columns: DataColumn[] = [
    { key: "machine", header: "Computer", sortable: false },
    { key: "tools", header: "Tools", sortable: false, hideBelow: "sm" },
    { key: "cost", header: "Cost", numeric: true, sortable: false },
    { key: "tokens", header: "Tokens", numeric: true, sortable: false, hideBelow: "sm" },
    { key: "share", header: "Share", numeric: true, sortable: false },
  ];
  const rows: DataRow[] = computers.map((m) => ({
    id: m.name || "__unknown",
    cells: {
      machine: (
        <Link href={`/sessions${filtersToQuery({ ...filters, machines: [m.name] })}`} className="font-medium underline decoration-line-strong underline-offset-2 hover:decoration-accent">
          {m.label}
        </Link>
      ),
      tools: <Tools tools={m.tools} />,
      cost: formatCost(m.costUSD),
      tokens: formatTokens(m.totalTokens),
      share: total > 0 ? formatPercent(m.costUSD / total) : "—",
    },
  }));
  return (
    <Panel title="By computer" description={`${computers.length} computers · totals above include all of them`}>
      <DataTable caption="Usage per computer" columns={columns} rows={rows} />
    </Panel>
  );
}
