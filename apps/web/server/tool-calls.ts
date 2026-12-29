import { mcpServerStats, toolCallStats, type McpServerStat, type SessionMeta, type ToolCallStat } from "@clausage/core";

type WithToolCalls = Pick<SessionMeta, "toolCalls" | "toolCallsByName">;

/** Tool calls over a set of sessions: counts and tool names only, never arguments. */
export interface ToolCallData {
  /** all calls, named or not */
  calls: number;
  /** calls whose tool name is known */
  named: number;
  tools: ToolCallStat[];
  servers: McpServerStat[];
}

export function toolCallData(sessions: WithToolCalls[]): ToolCallData {
  const tools = toolCallStats(sessions);
  return {
    calls: sessions.reduce((n, s) => n + (s.toolCalls || 0), 0),
    named: tools.reduce((n, t) => n + t.calls, 0),
    tools,
    servers: mcpServerStats(sessions),
  };
}

/** Cost per tool call: the cost of the sessions that made calls, divided by their calls. */
export function costPerCall(sessions: Array<WithToolCalls & { costUSD: number }>): number | null {
  let cost = 0;
  let calls = 0;
  for (const s of sessions) {
    if (!(s.toolCalls > 0)) continue;
    cost += s.costUSD;
    calls += s.toolCalls;
  }
  return calls > 0 ? cost / calls : null;
}
