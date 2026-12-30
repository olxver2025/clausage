import type { CapacityEstimate, ToolLimitStatus, WindowStatus } from "@clausage/core";
import { Link } from "@/client/router";
import type { CSSProperties } from "react";
import { ToolIcon } from "@/components/icons/BrandIcon";
import { formatCompact, formatCost, formatDateTime, formatDuration, formatRelative, formatTime } from "@/lib/format";
import { TOOL_LABELS, toolColor } from "@/lib/tools";
import { AutostartSwitch, type AutostartView } from "./AutostartSwitch";
import { UsageResets } from "./UsageResets";

const WINDOW_LABEL = { five_hour: "5-hour window", weekly: "Weekly" } as const;

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export interface ClaudeUsageNote {
  enabled: boolean;
  error?: string;
}

export function UsageLimits({
  tools,
  now,
  timeZone,
  claude,
  autostart,
}: {
  tools: ToolLimitStatus[];
  now: number;
  timeZone: string;
  claude?: ClaudeUsageNote;
  /** the auto-start toggle per tool that supports it */
  autostart?: Partial<Record<ToolLimitStatus["tool"], AutostartView>>;
}) {
  if (!tools.length) {
    return <p className="panel px-3 py-4 text-sm text-fg-3 sm:px-4">No tool activity in the last week.</p>;
  }
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      {tools.map((t) => (
        <LimitCard key={t.tool} status={t} now={now} timeZone={timeZone} claude={t.tool === "claude-code" ? claude : undefined} autostart={autostart?.[t.tool]} />
      ))}
    </div>
  );
}

function LimitCard({
  status,
  now,
  timeZone,
  claude,
  autostart,
}: {
  status: ToolLimitStatus;
  now: number;
  timeZone: string;
  claude?: ClaudeUsageNote;
  autostart?: AutostartView;
}) {
  const reportedAt = status.fiveHour?.reportedAt ?? status.weekly?.reportedAt;
  const configured = Boolean(status.config?.fiveHourTokens || status.config?.weeklyTokens);
  return (
    <article className="panel flex min-w-0 flex-col gap-4 p-3 sm:p-4" aria-labelledby={`limits-${status.tool}`}>
      <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 id={`limits-${status.tool}`} className="flex items-center gap-2 text-sm font-semibold">
          <ToolIcon tool={status.tool} size="1rem" />
          {TOOL_LABELS[status.tool]}
          {status.planType && <span className="rounded-[4px] border border-line px-1.5 py-px text-[0.6875rem] font-medium text-fg-2">{capitalize(status.planType)}</span>}
        </h3>
        <span className="text-xs text-fg-3">
          {reportedAt !== undefined ? (
            <>
              Updated {formatRelative(reportedAt, now)}
            </>
          ) : status.tool === "claude-code" && !claude?.enabled && !configured ? (
            <Link href="/settings#limits" className="underline decoration-line-strong underline-offset-2 hover:text-fg">
              Show real limits
            </Link>
          ) : configured ? (
            <Link href="/settings#limits" className="underline decoration-line-strong underline-offset-2 hover:text-fg">
              Your limits
            </Link>
          ) : (
            <Link href="/settings#limits" className="underline decoration-line-strong underline-offset-2 hover:text-fg">
              Set limits to track %
            </Link>
          )}
        </span>
      </header>
      {status.fiveHour ? (
        <WindowRow w={status.fiveHour} capacity={status.fiveHourCapacity} tool={status.tool} now={now} timeZone={timeZone} />
      ) : !status.weeklyOnly && (
        <EmptyWindow label={WINDOW_LABEL.five_hour} text="No active window. The next one starts with your next request." />
      )}
      {autostart && !status.weeklyOnly && <AutostartSwitch tool={status.tool} view={autostart} />}
      {status.weekly && (
        <WindowRow
          w={status.weekly}
          capacity={status.weeklyCapacity}
          tool={status.tool}
          now={now}
          timeZone={timeZone}
          shares={status.weekly.source === "reported" ? status.extra.filter((x) => x.shareOfWeekly && x.endMs > now) : []}
        />
      )}
      {status.extra.map((w) => (
        <WindowRow key={w.label} w={w} tool={status.tool} now={now} timeZone={timeZone} />
      ))}
      {claude?.error && (
        <p role="status" className="text-xs text-warning">
          Couldn’t get Claude’s limits: {claude.error}
        </p>
      )}
      <Hits status={status} now={now} timeZone={timeZone} />
      <UsageResets status={status} now={now} timeZone={timeZone} />
    </article>
  );
}

function EmptyWindow({ label, text }: { label: string; text: string }) {
  return (
    <div>
      <div className="text-xs font-medium text-fg-2">{label}</div>
      <p className="mt-1 text-xs text-fg-3">{text}</p>
    </div>
  );
}

/** "Weekly · Fable" → "Fable" */
function scopeName(w: WindowStatus): string {
  return (w.label ?? "").replace(/^Weekly · /, "") || "Scoped";
}

function WindowRow({
  w,
  capacity,
  tool,
  now,
  timeZone,
  shares = [],
}: {
  w: WindowStatus;
  capacity?: CapacityEstimate;
  tool: ToolLimitStatus["tool"];
  now: number;
  timeZone: string;
  /** scoped limits drawn from this (weekly) limit, shown as segments of its meter */
  shares?: WindowStatus[];
}) {
  const label = w.label ?? (w.rolling ? "Last 7 days" : WINDOW_LABEL[w.kind]);
  const pct = w.usedPercent;
  const when = (ms: number) => (w.kind === "weekly" ? formatWhen(ms, now, timeZone) : formatTime(ms, timeZone));
  const usage = (
    <span
      className="tabular"
      title={capacity ? `A full window ≈ ${formatCompact(capacity.tokens)} tokens (≈ ${formatCost(capacity.costUSD)} at API prices), from ${capacity.windows} window${capacity.windows === 1 ? "" : "s"}` : undefined}
    >
      {formatCompact(w.tokens)} · {formatCost(w.costUSD)}
    </span>
  );

  if (w.expired && w.tokens === 0) {
    return <EmptyWindow label={label} text="No active window. The next starts with your next request." />;
  }

  const level = pct === undefined ? null : pct >= 100 ? "critical" : pct >= 80 || (w.projectedLimitAt !== undefined && pct >= 50) ? "warning" : null;
  const fill = level ? `var(--${level})` : toolColor(tool);
  const projected = w.projectedPercent !== undefined && pct !== undefined ? Math.min(100, Math.max(pct, w.projectedPercent)) : undefined;
  const share = (x: WindowStatus) => `${Math.round(x.shareOfWeekly!.usedPercent)}% of ${Math.round(x.shareOfWeekly!.allowancePercent)}%`;

  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-xs font-medium text-fg-2">{label}</span>
        <span className="text-xs text-fg-3">
          {pct !== undefined ? (
            <span className={`figure text-base font-semibold ${level === "critical" ? "text-critical" : "text-fg"}`}>{Math.round(pct)}%</span>
          ) : (
            usage
          )}
        </span>
      </div>
      {pct !== undefined && (
        <div
          role="meter"
          aria-label={`${label} limit used`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.min(100, Math.round(pct))}
          aria-valuetext={`${Math.round(pct)}% used${w.projectedPercent !== undefined ? `, ${Math.round(w.projectedPercent)}% projected by reset` : ""}${shares
            .map((x) => `, ${scopeName(x)} ${share(x)} allowed`)
            .join("")}`}
          className="limit-track mt-1.5"
          style={{ "--fill": fill } as CSSProperties}
        >
          {projected !== undefined && projected > pct && <span className="limit-projected" style={{ width: `${projected}%` }} />}
          <span className="limit-fill" style={{ width: `${Math.min(100, Math.max(1, pct))}%` }} />
          {shares.map((x) => (
            <span key={x.label} className="limit-share" style={{ insetInlineStart: 0, width: `${Math.min(100, Math.min(pct, x.shareOfWeekly!.usedPercent))}%` }} />
          ))}
          {shares.map((x) => (
            <span key={`${x.label}-cap`} className="limit-cap" style={{ insetInlineStart: `${Math.min(100, x.shareOfWeekly!.allowancePercent)}%` }} />
          ))}
        </div>
      )}
      <p className="limit-meta mt-1.5 flex flex-wrap gap-y-0.5 text-xs text-fg-3" style={{ "--fill": fill } as CSSProperties}>
        {pct !== undefined && usage}
        {!w.rolling && w.endMs > now && (
          <span>
            resets <span className="tabular">{when(w.endMs)}</span>
          </span>
        )}
        {w.expired && <span>not reported yet</span>}
        {w.projectedLimitAt !== undefined ? (
          <span className="font-medium text-warning">
            limit ~<span className="tabular">{when(w.projectedLimitAt)}</span>
          </span>
        ) : (
          w.projectedPercent !== undefined && pct !== undefined && pct < 100 && <span>on pace for {Math.round(w.projectedPercent)}%</span>
        )}
        {w.source === "configured" && w.limitTokens && <span>of {formatCompact(w.limitTokens)}</span>}
        {shares.map((x) => (
          <span key={x.label} title={`${scopeName(x)} has used ${share(x)} of the weekly limit it may use`}>
            <span className="limit-swatch" aria-hidden />
            {scopeName(x)} <span className="tabular">{share(x)}</span>
          </span>
        ))}
        {w.shareOfWeekly && (
          <span title="Fable draws from the weekly limit, up to a capped share of it">
            <span className="tabular">{share(w)}</span> of weekly
          </span>
        )}
        {!w.rolling && w.kind === "five_hour" && w.source !== "reported" && (
          <span>
            started <span className="tabular">{formatTime(w.startMs, timeZone)}</span> ({formatDuration(Math.max(0, now - w.startMs))} ago)
          </span>
        )}
      </p>
    </div>
  );
}

/** "Fri 08:00" within the coming week, else "Nov 28, 08:00". */
function formatWhen(ms: number, now: number, timeZone: string): string {
  const soon = Math.abs(ms - now) < 6 * 86_400_000;
  return new Intl.DateTimeFormat("en-GB", {
    ...(soon ? { weekday: "short" } : { month: "short", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(ms);
}

function Hits({ status, now, timeZone }: { status: ToolLimitStatus; now: number; timeZone: string }) {
  const recent = status.hits.filter((h) => now - h.timestamp < 35 * 86_400_000);
  if (!recent.length) return null;
  const last = recent[0]!;
  return (
    <p className="text-xs text-fg-2">
      <span className="font-medium text-critical">
        Limit reached {recent.length} time{recent.length === 1 ? "" : "s"}
      </span>{" "}
      in the last 35 days · last <span className="tabular">{formatDateTime(last.timestamp, timeZone)}</span>
      {last.resetsAt && <> (reset {formatTime(last.resetsAt, timeZone)})</>}
      {last.machine && <> on {last.machine}</>}
    </p>
  );
}
