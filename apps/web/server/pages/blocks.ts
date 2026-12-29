import { activityHeatmap, blockTimeline, summarizeBlocks, type BlockSummary, type Heatmap, type TimelineItem } from "@/components/blocks/blocks-data";
import type { Filters } from "@/lib/filters";
import { getLimitStatus, getUsage, reportFrom, type LimitStatus } from "../data";

export const BLOCK_HOURS = 5;
export const RECENT_BLOCKS = 60;
const HITS_MS = 35 * 86_400_000;

export interface BlocksModel {
  filters: Filters;
  now: number;
  timezone: string;
  limits: Omit<LimitStatus, "checking">;
  active: BlockSummary[];
  /** the newest block, active or not */
  last?: BlockSummary;
  stats: { blocks: number; totalTokens: number; costUSD: number; largest: number; avgActiveMs: number };
  /** up to RECENT_BLOCKS blocks and the gaps between them, newest first */
  recent: TimelineItem[];
  heat: Heatmap;
  checking: boolean;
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
