import { installedSyncKeyPath, loadClaudeUsageConfig, type SyncStatus, type ToolId, type ToolLimitConfig } from "@clausage/core";
import { parseFilters } from "@/lib/filters";
import type { DetectedSubscriptions } from "@/lib/subscriptions";
import { TOOL_IDS } from "@/lib/tools";
import { getDetectedSubscriptions, getSourcesSummary, getSyncStatus, getUsage, limitConfig, reportFrom, type UsageData } from "../data";

export interface ToolLimitRow {
  tool: ToolId;
  config: ToolLimitConfig;
  /** the provider reports this tool's limits */
  reported: boolean;
  largestBlock: number;
  largestWeek: number;
}

export interface SettingsModel {
  now: number;
  detected: DetectedSubscriptions;
  /** opt-in fetch of Claude's own limits; null when Claude Code isn't on this computer */
  claudeUsage: { enabled: boolean } | null;
  limits: ToolLimitRow[];
  sync: SyncStatus & { keyPath: string | null };
  sources: Record<ToolId, string[]>;
  checking: boolean;
}

export async function settingsModel(): Promise<SettingsModel> {
  const recent = parseFilters({ range: "30d" });
  const [{ sources }, data, { detected, checking }] = await Promise.all([getSourcesSummary(), getUsage(recent), getDetectedSubscriptions()]);
  const config = limitConfig();
  const claudeUsage = loadClaudeUsageConfig();
  const reported = new Set((data.limits ?? []).filter((l) => l.tool !== "claude-code").map((l) => l.tool));
  if (claudeUsage.enabled) reported.add("claude-code");
  const largestBlock = new Map<ToolId, number>();
  for (const row of reportFrom(data, "blocks", recent, { breakdown: false, limits: true }).rows) {
    const t = (row.meta as { tool: ToolId }).tool;
    largestBlock.set(t, Math.max(largestBlock.get(t) ?? 0, row.totalTokens));
  }
  const largestWeek = largestWeeks(data.events);
  return {
    now: Date.now(),
    detected,
    claudeUsage: sources["claude-code"]?.length ? { enabled: claudeUsage.enabled } : null,
    limits: TOOL_IDS.filter((t) => sources[t]?.length || config[t]).map((t) => ({
      tool: t,
      config: config[t] ?? {},
      reported: reported.has(t),
      largestBlock: largestBlock.get(t) ?? 0,
      largestWeek: largestWeek.get(t) ?? 0,
    })),
    sync: { ...getSyncStatus(), keyPath: installedSyncKeyPath() },
    sources,
    checking,
  };
}

/** The largest total in any 7 days, per tool. Events are sorted by time. */
function largestWeeks(events: UsageData["events"]): Map<ToolId, number> {
  const byTool = new Map<ToolId, Array<[number, number]>>();
  for (const e of events) {
    let l = byTool.get(e.tool);
    if (!l) byTool.set(e.tool, (l = []));
    l.push([e.timestamp, e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens]);
  }
  const out = new Map<ToolId, number>();
  for (const [t, list] of byTool) {
    list.sort((a, b) => a[0] - b[0]);
    let lo = 0;
    let sum = 0;
    let best = 0;
    for (const [ts, n] of list) {
      sum += n;
      while (list[lo]![0] < ts - 7 * 86_400_000) sum -= list[lo++]![1];
      best = Math.max(best, sum);
    }
    out.set(t, best);
  }
  return out;
}
