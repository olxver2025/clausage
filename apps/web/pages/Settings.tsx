import type { ToolId } from "@clausage/core";
import { ToolIcon } from "@/components/icons/BrandIcon";
import { PageHeader } from "@/components/Panel";
import { LiveSettings } from "@/components/settings/LiveSettings";
import { SettingRow, SettingsSection } from "@/components/settings/SettingRow";
import { SyncNowButton, SyncSettings } from "@/components/settings/SyncSettings";
import { ThemeToggle } from "@/components/shell/ThemeToggle";
import { LimitSettings } from "@/components/settings/LimitSettings";
import { ClaudeUsageSwitch } from "@/components/settings/ClaudeUsageSwitch";
import { formatRelative } from "@/lib/format";
import { TOOL_IDS, TOOL_LABELS } from "@/lib/tools";
import { SubscriptionSettings } from "@/components/settings/SubscriptionSettings";
import type { SettingsModel } from "@/server/pages/settings";
import "@/components/settings/settings.css";

const SECTIONS = [
  { id: "appearance", title: "Appearance" },
  { id: "live", title: "Live updates" },
  { id: "subscriptions", title: "Subscriptions" },
  { id: "limits", title: "Usage limits" },
  { id: "computers", title: "Computers" },
  { id: "tools", title: "Tools" },
] as const;

export function Settings({ model }: { model: SettingsModel }) {
  return (
    <>
      <PageHeader title="Settings" />
      <div className="settings-layout">
        <nav aria-label="Settings sections" className="settings-index">
          {SECTIONS.map((s) => (
            <a key={s.id} href={`#${s.id}`}>
              {s.title}
            </a>
          ))}
        </nav>
        <div className="settings-sections">
          <SettingsSection id="appearance" title="Appearance">
            <SettingRow title="Theme" description="Auto follows your system’s light or dark setting.">
              <ThemeToggle />
            </SettingRow>
          </SettingsSection>

          <SettingsSection id="live" title="Live updates" description="Open pages re-read your logs in the background and roll their numbers to the new totals.">
            <LiveSettings />
          </SettingsSection>

          <SettingsSection id="subscriptions" title="Subscriptions" description="Your account’s reported plan automatically powers the value comparison on Overview. Overrides are optional when your bill differs from the list price.">
            <SubscriptionSettings detected={model.detected} />
          </SettingsSection>

          <SettingsSection
            id="limits"
            title="Usage limits"
            description="Token limits to track each tool’s 5-hour and weekly windows against on Blocks & limits. Providers don’t publish limits as token counts, so use your own pace: the largest block and week below are a starting point."
          >
            {model.claudeUsage && <ClaudeUsageSwitch enabled={model.claudeUsage.enabled} />}
            {model.limits.length ? <LimitSettings tools={model.limits} /> : <p className="settings-note text-fg-3">No tools found on this computer.</p>}
          </SettingsSection>

          <Computers sync={model.sync} now={model.now} />
          <Tools sources={model.sources} />
        </div>
      </div>
    </>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function Computers({ sync: { config, local, remotes, warnings, keyPath }, now }: { sync: SettingsModel["sync"]; now: number }) {
  return (
    <SettingsSection
      id="computers"
      title="Computers"
      description="Add up usage from all your computers. Totals combine every machine; sessions and projects are grouped by the computer they ran on."
    >
      <SyncSettings keyPath={keyPath} machineName={config.machineName} folder={config.folder ?? ""} publish={config.publish !== false} />
      {config.folder && (
        <div>
          <div className="flex items-center justify-between gap-3 px-4 pt-3.5 pb-1">
            <h3 className="text-sm font-medium">In the sync folder</h3>
            <SyncNowButton />
          </div>
          <ul className="machine-list">
            <li>
              <span className="font-medium text-fg">
                {config.machineName} <span className="font-normal text-fg-3">· this computer</span>
              </span>
              <span className="status-pill" data-tone={config.publish !== false && local ? "good" : undefined}>
                {config.publish === false ? "Not shared" : local ? `Shared ${formatRelative(local.exportedAt, now)} · ${formatBytes(local.bytes)}` : "Not written yet"}
              </span>
            </li>
            {remotes.map((m) => (
              <li key={m.machineId}>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium text-fg">{m.machineName}</span>
                  <span className="flex gap-1">
                    {m.tools.map((t: ToolId) => (
                      <ToolIcon key={t} tool={t} label size="0.8125rem" />
                    ))}
                  </span>
                </span>
                <span className="status-pill tabular-nums" data-tone={now - m.exportedAt < 86_400_000 ? "good" : undefined}>
                  Synced {formatRelative(m.exportedAt, now)} · {m.events.toLocaleString("en-US")} requests
                </span>
              </li>
            ))}
          </ul>
          {remotes.length === 0 && (
            <p className="settings-note text-pretty text-fg-3">
              No other computers found yet. Set up the same shared folder on each computer and wait for your folder service to transfer the files. The folder path may differ on each computer.
            </p>
          )}
          {warnings.map((w) => (
            <p key={w} className="settings-note text-warning">
              {w}
            </p>
          ))}
        </div>
      )}
    </SettingsSection>
  );
}

function Tools({ sources }: Pick<SettingsModel, "sources">) {
  const found = TOOL_IDS.filter((t) => sources[t]?.length).length;
  return (
    <SettingsSection
      id="tools"
      title="Tools"
      description={`${found} of ${TOOL_IDS.length} agents found on this computer. Set a tool’s data-directory environment variable to read logs from somewhere else.`}
    >
      <ul className="tool-grid">
        {TOOL_IDS.map((t) => {
          const dirs = sources[t] ?? [];
          return (
            <li key={t} className="tool-row" data-found={dirs.length ? "" : undefined}>
              <span className="flex w-full items-center justify-between gap-2">
                <span className="flex items-center gap-2 font-medium text-fg">
                  <ToolIcon tool={t} size="1rem" color={dirs.length ? undefined : "var(--text-3)"} />
                  <span className={dirs.length ? "" : "text-fg-3"}>{TOOL_LABELS[t]}</span>
                </span>
                <span className="status-pill" data-tone={dirs.length ? "good" : undefined}>
                  {dirs.length ? "Found" : "Not found"}
                </span>
              </span>
              {dirs.length > 0 && <span className="font-mono text-[0.6875rem] break-all text-fg-3">{dirs.join(", ")}</span>}
            </li>
          );
        })}
      </ul>
    </SettingsSection>
  );
}
