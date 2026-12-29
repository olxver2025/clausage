import { AUTOSTART_TOOLS, loadAutostartConfig, loadAutostartState, planAutostart, type AutostartTool, type ToolLimitStatus } from "@clausage/core";
import type { AutostartView } from "@/components/blocks/AutostartSwitch";
import { activityHeatmap, blockTimeline, summarizeBlocks, type BlockSummary, type Heatmap, type TimelineItem } from "@/components/blocks/blocks-data";
import type { Filters } from "@/lib/filters";
import { formatRelative, formatTime } from "@/lib/format";
import { getLimitStatus, getUsage, reportFrom, type LimitStatus } from "../data";

export const BLOCK_HOURS = 5;
export const RECENT_BLOCKS = 60;
const HITS_MS = 35 * 86_400_000;

export interface BlocksModel {
  filters: Filters;
  now: number;
  timezone: string;
  limits: Omit<LimitStatus, "checking">;
  /** the auto-start switch of each shown tool that has one */
  autostart: Partial<Record<AutostartTool, AutostartView>>;
  active: BlockSummary[];
  /** the newest block, active or not */
  last?: BlockSummary;
  stats: { blocks: number; totalTokens: number; costUSD: number; largest: number; avgActiveMs: number };
  /** up to RECENT_BLOCKS blocks and the gaps between them, newest first */
  recent: TimelineItem[];
  heat: Heatmap;
  checking: boolean;
}

const AUTOSTART_VIA: Record<AutostartTool, string> = { "claude-code": "Claude Code (Haiku)", codex: "Codex" };

function autostartViews(tools: ToolLimitStatus[], now: number, tz: string): BlocksModel["autostart"] {
  const config = loadAutostartConfig();
  const state = loadAutostartState();
  const out: BlocksModel["autostart"] = {};
  for (const tool of AUTOSTART_TOOLS) {
    const status = tools.find((t) => t.tool === tool);
    if (!status) continue;
    const s = state[tool];
    const plan = planAutostart(tool, status, s, now);
    const last = s?.lastStartedAt !== undefined ? `Last started a window ${formatRelative(s.lastStartedAt, now)}.` : "";
    const next =
      plan.reason === "Weekly limit reached"
        ? "Paused: the weekly limit is used up."
        : plan.nextStartAt !== undefined && plan.nextStartAt > now + 30_000
          ? `Starts the next window at ${formatTime(plan.nextStartAt, tz)} (${formatRelative(plan.nextStartAt, now)}).`
          : "Starting a new window…";
    out[tool] = {
      enabled: config.tools[tool] === true,
      via: AUTOSTART_VIA[tool],
      status: [next, last].filter(Boolean).join(" "),
      ...(s?.lastError ? { error: `Last try failed: ${s.lastError}` } : {}),
    };
  }
  return out;
}

export async function blocksModel(filters: Filters): Promise<BlocksModel> {
  const [data, { checking, ...limits }] = await Promise.all([getUsage(filters), getLimitStatus(filters)]);
  const blocks = summarizeBlocks(reportFrom(data, "blocks", filters, { order: "desc", sessionLengthHours: BLOCK_HOURS, limits: true }));
  const recent: TimelineItem[] = [];
  let shown = 0;
  for (const item of blockTimeline(blocks, BLOCK_HOURS * 3_600_000)) {
    if (item.kind === "block" && ++shown > RECENT_BLOCKS) break;
    recent.push(item);
  }
  return {
    filters,
    now: Date.now(),
    timezone: data.timezone,
    limits: { ...limits, tools: limits.tools.map((t) => ({ ...t, hits: t.hits.filter((h) => limits.now - h.timestamp < HITS_MS) })) },
    autostart: autostartViews(limits.tools, limits.now, limits.timezone),
    active: blocks.filter((b) => b.isActive),
    last: blocks[0],
    stats: {
      blocks: blocks.length,
      totalTokens: blocks.reduce((s, b) => s + b.totalTokens, 0),
      costUSD: blocks.reduce((s, b) => s + b.costUSD, 0),
      largest: blocks.reduce((m, b) => Math.max(m, b.totalTokens), 0),
      avgActiveMs: blocks.length ? blocks.reduce((s, b) => s + (b.lastMs - b.firstMs), 0) / blocks.length : 0,
    },
    recent,
    heat: activityHeatmap(data.events, data.timezone),
    checking,
  };
}
