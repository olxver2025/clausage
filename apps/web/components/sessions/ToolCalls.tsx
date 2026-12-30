import { ShareBars, type ShareItem } from "@/components/charts/ShareBars";
import { formatNumber } from "@/lib/format";
import type { ToolCallData } from "@/server/tool-calls";

/** Bar list of tool calls by tool name (names only, never arguments). */
export function ToolCallBars({
  title,
  data,
  limit,
  showSessions = false,
}: {
  title: string;
  data: ToolCallData;
  limit?: number;
  /** add "in N sessions" under each name (for lists across sessions) */
  showSessions?: boolean;
}) {
  const { calls, named } = data;
  const items: ShareItem[] = data.tools.map((s) => ({
    key: s.name,
    label: <span title={s.name}>{s.name}</span>,
    text: s.name,
    value: s.calls,
    hint: showSessions ? `${formatNumber(s.sessions)} ${s.sessions === 1 ? "session" : "sessions"}` : undefined,
  }));
  const empty = calls > 0 ? "This tool's logs do not record tool names." : "No tool calls recorded.";
  return (
    <>
      <ShareBars title={title} items={items} format={formatNumber} total={Math.max(calls, named)} limit={limit} emptyMessage={empty} />
      {items.length > 0 && named < calls && (
        <p className="mt-2 text-xs text-fg-3">{calls - named === 1 ? "1 call without a recorded tool name is" : `${formatNumber(calls - named)} calls without a recorded tool name are`} not listed.</p>
      )}
    </>
  );
}

/** One line per MCP server (tool names `mcp__<server>__<tool>`), or nothing when there are none. */
export function McpServerLine({ servers }: Pick<ToolCallData, "servers">) {
  if (!servers.length) return null;
  return (
    <p className="mt-3 text-xs text-fg-3">
      <span className="text-fg-2">MCP servers: </span>
      {servers.slice(0, 6).map((s, i) => (
        <span key={s.server}>
          {i > 0 && <span aria-hidden="true"> · </span>}
          <span className="text-fg">{s.server}</span> <span className="tabular">{formatNumber(s.calls)}</span>
        </span>
      ))}
      {servers.length > 6 && <span> · +{servers.length - 6} more</span>}
    </p>
  );
}
