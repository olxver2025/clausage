import { Link } from "@/client/router";
import { ActiveBlockCard } from "@/components/blocks/ActiveBlockCard";
import { ActivityHeatmap } from "@/components/blocks/ActivityHeatmap";
import { BlocksTable } from "@/components/blocks/BlocksTable";
import { UsageLimits } from "@/components/blocks/UsageLimits";
import { KpiTile } from "@/components/charts/KpiTile";
import { PageHeader, Panel } from "@/components/Panel";
import "@/components/blocks/blocks.css";
import { describeRange } from "@/lib/filters";
import { formatCompact, formatCost, formatDuration, formatRelative, formatTime } from "@/lib/format";
import type { BlocksModel } from "@/server/pages/blocks";

const BLOCK_HOURS = 5;
const RECENT_BLOCKS = 60;

export function Blocks({ model }: { model: BlocksModel }) {
  return (
    <>
      <PageHeader
        title="Blocks & limits"
        description={`Usage against each tool's 5-hour and weekly limits, and ${BLOCK_HOURS}-hour blocks (the provider's reported windows where it reports them)`}
      />
      <div className="grid gap-4">
        <LimitsContent limits={model.limits} autostart={model.autostart} />
        <BlocksContent model={model} />
      </div>
    </>
  );
}

function BlocksContent({ model: { filters, now, timezone: tz, active, last, stats, recent, heat } }: { model: BlocksModel }) {
  const range = describeRange(filters);

  return (
    <>
      <section aria-labelledby="active-heading" className="grid gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="active-heading" className="text-sm font-semibold">
            Active {active.length === 1 ? "block" : "blocks"}
          </h2>
          <span className="text-xs text-fg-3">As of {formatTime(now, tz)} · times in {tz}</span>
        </div>
        {active.length ? (
          <div className="grid gap-3 lg:grid-cols-2">
            {active.map((b) => (
              <ActiveBlockCard key={b.id} block={b} now={now} timeZone={tz} />
            ))}
          </div>
        ) : (
          <p className="panel px-3 py-4 text-sm text-fg-3 sm:px-4">
            No active block.{last && <> The last one ({formatCompact(last.totalTokens)} tokens) ended {formatRelative(last.lastMs, now)}.</>}
          </p>
        )}
      </section>

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <KpiTile label="Blocks" value={stats.blocks.toLocaleString("en-US")} sub={range} />
        <KpiTile label="Avg tokens per block" value={formatCompact(stats.blocks ? stats.totalTokens / stats.blocks : 0)} sub={`Largest ${formatCompact(stats.largest)}`} />
        <KpiTile label="Avg cost per block" value={formatCost(stats.blocks ? stats.costUSD / stats.blocks : 0)} sub={`${formatCost(stats.costUSD)} total`} />
        <KpiTile label="Avg active span" value={formatDuration(stats.avgActiveMs)} sub="First to last request" />
      </div>

      <Panel
        title="Recent blocks"
        description={`Newest first, up to ${RECENT_BLOCKS} · 5h limit is the share of the 5-hour limit each block used (reported, or of your limit) · idle stretches of ${BLOCK_HOURS}h or more between blocks`}
      >
        <BlocksTable items={recent} timeZone={tz} caption={`Recent billing blocks, ${range}`} />
      </Panel>

      <Panel title="Activity by hour" description={`Tokens by weekday and hour of day, all selected tools · ${range} · ${tz}`}>
        <ActivityHeatmap
          title="Tokens by weekday and hour"
          description={`Heatmap of ${formatCompact(heat.total)} tokens by weekday (rows, Monday first) and hour of day (columns) in ${tz}. Darker cells mean more tokens.`}
          tokens={heat.tokens}
          events={heat.events}
          max={heat.max}
        />
      </Panel>
    </>
  );
}

function LimitsContent({ limits: { tools, now, timezone, claude }, autostart }: Pick<BlocksModel, "limits" | "autostart">) {
  const hits = tools.reduce((n, t) => n + t.hits.length, 0);
  return (
    <section aria-labelledby="limits-heading" className="grid gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="limits-heading" className="text-sm font-semibold">
          Usage limits
        </h2>
        <span className="text-xs text-fg-3">
          {hits ? `${hits} limit hit${hits === 1 ? "" : "s"} in the last 35 days · ` : ""}
          <Link href="/settings#limits" className="underline decoration-line-strong underline-offset-2 hover:text-fg">
            Limit settings
          </Link>
        </span>
      </div>
      <UsageLimits tools={tools} now={now} timeZone={timezone} claude={claude} autostart={autostart} />
    </section>
  );
}
