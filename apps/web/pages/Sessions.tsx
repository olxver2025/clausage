import { KpiTile } from "@/components/charts/KpiTile";
import { PageHeader, Panel } from "@/components/Panel";
import { SessionsTable } from "@/components/sessions/SessionsTable";
import { McpServerLine, ToolCallBars } from "@/components/sessions/ToolCalls";
import { describeRange, filtersToQuery } from "@/lib/filters";
import { formatCost, formatDuration, formatNumber, formatTokens } from "@/lib/format";
import type { SessionsModel } from "@/server/pages/sessions";

export function Sessions({ model }: { model: SessionsModel }) {
  const { filters, rows, calls, costPerCall: perCall, totals, timezone } = model;
  const count = rows.length;
  const cost = totals.costUSD;
  const active = rows.reduce((s, r) => s + (r.activeMs || 0), 0);
  const query = filtersToQuery(filters);

  return (
    <>
      <PageHeader title="Sessions" description="Root sessions with their subagents folded in, most recently active first." />
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          <KpiTile label="Sessions" value={formatNumber(count)} sub={describeRange(filters)} />
          <KpiTile label="Cost" value={formatCost(cost)} sub={count ? `${formatCost(cost / count)} per session` : undefined} />
          <KpiTile label="Tokens" value={formatTokens(totals.totalTokens)} sub={`${formatNumber(totals.events)} requests`} />
          <KpiTile label="Active time" value={formatDuration(active)} sub={count ? `${formatDuration(active / count)} per session` : undefined} />
        </div>
        {calls.calls > 0 && (
          <Panel title="Top tool calls" description={`Tool names only, across the ${formatNumber(count)} sessions listed below, subagents included`}>
            <dl className="mb-3 grid grid-cols-3 gap-3 text-xs">
              <ToolCallFigure label="Tool calls" value={formatNumber(calls.calls)} />
              <ToolCallFigure label="Per session" value={formatAverage(count ? calls.calls / count : 0)} />
              <ToolCallFigure label="Cost per call" value={perCall === null ? "–" : formatCost(perCall)} title="Cost of the sessions that made tool calls, divided by their calls" />
            </dl>
            <ToolCallBars title="Top tool calls" data={calls} limit={10} showSessions />
            <McpServerLine servers={calls.servers} />
          </Panel>
        )}
        {model.groups.length > 0 ? (
          model.groups.map(({ name, label }) => {
            const own = rows.filter((r) => (r.machine ?? "") === name);
            return (
              <Panel key={name || "__unknown"} title={label} description={`${formatNumber(own.length)} sessions · ${formatCost(own.reduce((n, r) => n + r.costUSD, 0))}`}>
                <SessionsTable rows={own} timeZone={timezone} linkQuery={query} />
              </Panel>
            );
          })
        ) : (
          <Panel title="All sessions" description={`${describeRange(filters)} · ${timezone}`}>
            <SessionsTable rows={rows} timeZone={timezone} linkQuery={query} />
          </Panel>
        )}
      </div>
    </>
  );
}

function ToolCallFigure({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="min-w-0" title={title}>
      <dt className="filter-label">{label}</dt>
      <dd className="figure mt-0.5 text-base font-semibold text-fg">{value}</dd>
    </div>
  );
}

/** One decimal for small averages (2.4 calls per session), whole numbers above 100. */
function formatAverage(n: number): string {
  return n >= 100 ? formatNumber(n) : n.toFixed(1).replace(/\.0$/, "");
}
