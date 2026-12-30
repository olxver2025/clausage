import type { SessionMeta, ToolId } from "@clausage/core";
import { displayTitle } from "@/components/sessions/links";
import type { SessionListRow } from "@/components/sessions/SessionsTable";
import type { Filters } from "@/lib/filters";
import { machineGroups, machineLabel } from "@/lib/machines";
import { getUsage, reportFrom } from "../data";
import { getSessionDetail, type SessionDetail } from "../session-detail";
import { costPerCall, toolCallData, type ToolCallData } from "../tool-calls";

export interface SessionsModel {
  filters: Filters;
  timezone: string;
  totals: { costUSD: number; totalTokens: number; events: number };
  calls: ToolCallData;
  costPerCall: number | null;
  rows: SessionListRow[];
  /** computers to list separately; empty for one list */
  groups: Array<{ name: string; label: string }>;
}

export async function sessionsModel(filters: Filters): Promise<SessionsModel> {
  const data = await getUsage(filters);
  const report = reportFrom(data, "session", filters, { order: "desc", breakdown: false });
  const metas = report.rows.map((r) => ({ ...(r.meta as unknown as SessionMeta), costUSD: r.costUSD }));
  const rows = report.rows.map((r): SessionListRow => {
    const m = r.meta as unknown as SessionMeta;
    return {
      tool: m.tool,
      sessionId: m.sessionId,
      title: displayTitle(m.title) ?? null,
      project: m.project || "",
      startedAt: m.startedAt,
      endedAt: m.endedAt,
      activeMs: m.activeMs,
      turns: m.turns,
      userMessages: m.userMessages,
      toolCalls: m.toolCalls,
      subagents: m.subagents,
      models: r.models,
      totalTokens: r.totalTokens,
      costUSD: r.costUSD,
      costUnknown: r.meta?.costUnknown ? true : undefined,
      machine: m.machine,
    };
  });
  const { costUSD, totalTokens, events } = report.totals;
  return {
    filters,
    timezone: data.timezone,
    totals: { costUSD, totalTokens, events },
    calls: toolCallData(metas),
    costPerCall: costPerCall(metas),
    rows,
    groups: machineGroups(data.machines, rows.map((r) => r.machine)).map((name) => ({ name, label: machineLabel(data.machines, name) })),
  };
}

export interface SessionModel {
  filters: Filters;
  tool: ToolId;
  detail: SessionDetail;
}

export async function sessionModel(filters: Filters, tool: ToolId, id: string): Promise<SessionModel | null> {
  const detail = await getSessionDetail(filters, tool, id);
  return detail && { filters, tool, detail };
}
