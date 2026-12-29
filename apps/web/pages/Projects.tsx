import { Link } from "@/client/router";
import { DataTable, type DataColumn, type DataRow } from "@/components/charts/DataTable";
import { StackedBarChart } from "@/components/charts/StackedBarChart";
import { ToolChips } from "@/components/models-projects/cells";
import { PageHeader, Panel } from "@/components/Panel";
import { GroupControl } from "@/components/shell/GroupControl";
import { describeRange, filtersToQuery, type Filters } from "@/lib/filters";
import { formatCost, formatDateTime, formatNumber, formatRelative, formatTokens } from "@/lib/format";
import type { ProjectRow, ProjectsModel } from "@/server/pages/projects";

const columns: DataColumn[] = [
  { key: "project", header: "Project" },
  { key: "tools", header: "Tools", sortable: false, hideBelow: "md" },
  { key: "sessions", header: "Sessions", numeric: true, hideBelow: "sm" },
  { key: "tokens", header: "Tokens", numeric: true, hideBelow: "sm" },
  { key: "cost", header: "Cost", numeric: true },
  { key: "last", header: "Last active", numeric: true, hideBelow: "lg" },
];

const plural = (n: number, word: string) => `${formatNumber(n)} ${word}${n === 1 ? "" : "s"}`;

function basename(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? p;
}

const projectHref = (filters: Filters, project?: string) => `/projects${filtersToQuery({ ...filters, project }, {})}`;

export function Projects({ model }: { model: ProjectsModel }) {
  const { filters, now, timezone, totals: t, rows: projects } = model;

  const toRow = (row: ProjectRow): DataRow => {
    const { path, sessions, lastActive: last } = row;
    const known = path !== "";
    const name = known ? basename(path) : "(unknown)";
    const selected = filters.project === path;
    return {
      id: row.key || "__unknown",
      cells: {
        project: (
          <span className="flex min-w-0 flex-col gap-0.5">
            {known ? (
              <Link
                href={projectHref(filters, selected ? undefined : path)}
                aria-current={selected ? "true" : undefined}
                className="font-medium text-fg underline decoration-line-strong underline-offset-2 hover:decoration-accent aria-[current]:decoration-accent"
              >
                {name}
              </Link>
            ) : (
              <span className="font-medium text-fg-2">{name}</span>
            )}
            {known && <span className="font-mono text-[0.6875rem] break-all text-fg-3">{path}</span>}
            <span className="md:hidden">
              <ToolChips tools={row.tools} />
            </span>
          </span>
        ),
        tools: <ToolChips tools={row.tools} />,
        sessions: formatNumber(sessions),
        tokens: formatTokens(row.totalTokens),
        cost: formatCost(row.costUSD),
        last: last ? (
          <time dateTime={new Date(last).toISOString()} title={formatDateTime(last, timezone)} className="whitespace-nowrap">
            {formatRelative(last, now)}
          </time>
        ) : (
          "—"
        ),
      },
      sort: { project: name, sessions, tokens: row.totalTokens, cost: row.costUSD, last: last ?? null },
    };
  };
  const footer = {
    project: plural(projects.length, "project"),
    sessions: formatNumber(projects.reduce((s, r) => s + r.sessions, 0)),
    tokens: formatTokens(t.totalTokens),
    cost: formatCost(t.costUSD),
  };

  return (
    <>
      <PageHeader title="Projects" description="Usage grouped by working directory. Select a project to see its activity over time." />
      <div className="flex flex-col gap-3">
        {model.detail && <ProjectDetail detail={model.detail} filters={filters} />}
        {model.groups.length > 0 ? (
          model.groups.map(({ name: machine, label }) => {
            const own = projects.filter((r) => (r.machine ?? "") === machine);
            const cost = own.reduce((n, r) => n + r.costUSD, 0);
            return (
              <Panel key={machine || "__unknown"} title={label} description={`${formatCost(cost)} across ${plural(own.length, "project")}`}>
                <DataTable
                  caption={`Usage per project on ${machine || "an unknown computer"}`}
                  columns={columns}
                  rows={own.map(toRow)}
                  defaultSort={{ key: "cost", dir: "desc" }}
                  maxHeight="40rem"
                  emptyMessage="No usage in this range."
                />
              </Panel>
            );
          })
        ) : (
        <Panel
          title={filters.project ? "Matching projects" : "All projects"}
          description={`${describeRange(filters)} · ${formatCost(t.costUSD)} across ${plural(projects.length, "project")}`}
        >
          <DataTable
            caption="Usage per project"
            columns={columns}
            rows={projects.map(toRow)}
            defaultSort={{ key: "cost", dir: "desc" }}
            maxHeight="40rem"
            footer={footer}
            emptyMessage={filters.project ? "No usage for this project in this range." : "No usage in this range."}
          />
        </Panel>
        )}
      </div>
    </>
  );
}

function ProjectDetail({ detail: { project, series, costUSD, totalTokens }, filters }: { detail: NonNullable<ProjectsModel["detail"]>; filters: Filters }) {
  const unit = filters.group === "daily" ? "day" : filters.group === "weekly" ? "week" : "month";

  return (
    <Panel
      title={basename(project)}
      description={
        <>
          <span className="font-mono break-all">{project}</span> · {formatCost(costUSD)} · {formatTokens(totalTokens)} tokens
        </>
      }
      actions={
        <>
          <GroupControl />
          <Link href={projectHref(filters, undefined)} className="text-xs text-fg-2 underline underline-offset-2 hover:text-fg">
            All projects
          </Link>
        </>
      }
    >
      <StackedBarChart title={`Cost per ${unit} by tool for ${basename(project)}`} data={series} format="cost" />
    </Panel>
  );
}
