/**
 * Usage data for long-running hosts (the web dashboard, the MCP server): one merged dataset kept in
 * memory and shared by every filter combination.
 *
 * - A load within `maxAgeMs` of the last check answers from memory.
 * - After that the logs' sizes and mtimes are checked, and only tools whose files changed are read
 *   again (through the file index, so only their new lines are parsed).
 * - A selection holds references to the dataset's events. Treat events and sessions as read-only.
 * - Nothing is kept once the host has been idle for a while.
 */
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendClaudeUsage, fetchClaudeUsage, loadClaudeUsageConfig, type ClaudeUsageResult } from './claude-usage.js';
import { appendCodexUsage, fetchCodexUsage, type CodexUsageResult } from './codex-usage.js';
import { closeIndex, setIndexOffloader } from './file-index.js';
import { buildDataset, loadTool, PARSERS, parseTools, selectedTools, selectUsage, type LoadUsageOptions, type LoadUsageResult, type ToolLoad, type UsageDataset } from './loader.js';
import { costEvent, defaultPricingCacheDir, loadPricing, PRICING_CACHE_FILE, PRICING_CACHE_TTL_MS, type PricingTable } from './pricing.js';
import { listRemoteMachines, localSnapshotInfo, readRemoteSnapshots, writeSnapshot, type MachineSnapshot, type RemoteMachine, type SyncConfig } from './sync.js';
import { TOOL_IDS, type CostMode, type LoadOptions, type ToolId, type UsageEvent } from './types.js';

export interface SyncStatus {
  config: SyncConfig;
  /** this computer's snapshot in the folder, if written */
  local: { file: string; exportedAt: number; bytes: number } | null;
  remotes: RemoteMachine[];
  warnings: string[];
}

export type StoreLoadOptions = Omit<LoadUsageOptions, 'warn' | 'refreshPricing'>;

/** What is known about an account's limits right now, without waiting for the check in progress. */
export interface LiveUsage<T> {
  /** the last answer, if any */
  result?: T;
  /** a request is under way; ask again shortly */
  checking: boolean;
}

export interface UsageStoreOptions {
  /** index large unread logs in a child process, so this one's memory never holds that peak */
  offload?: boolean;
  /** drop the dataset after this long without a load (default 5 min) */
  idleMs?: number;
  /** keep Claude's (opt-in) and Codex's limit history going while loads happen */
  recordLimits?: boolean;
}

export interface UsageStore {
  loadUsage(opts?: StoreLoadOptions, load?: { fresh?: boolean; maxAgeMs?: number }): Promise<LoadUsageResult>;
  syncStatus(config: SyncConfig): SyncStatus;
  /** write this computer's snapshot now, then return the status */
  syncPublish(config: SyncConfig): Promise<SyncStatus>;
  /** Claude's real usage limits (opt-in; null when off), asked for at most once a minute */
  claudeUsage(): LiveUsage<ClaudeUsageResult> | null;
  codexUsage(): LiveUsage<CodexUsageResult>;
  /** resolves when no limit check is under way */
  limitsSettled(): Promise<void>;
  /** check every file again on the next load */
  invalidate(): void;
  /** forget everything */
  close(): Promise<void>;
}

const DEFAULT_MAX_AGE_MS = 30_000;
const LIMITS_EVERY_MS = 60_000;
/** this computer's snapshot is rewritten at most this often, after a load */
const PUBLISH_EVERY_MS = 60_000;
/** how long to wait after a failed price download */
const PRICING_RETRY_MS = 10 * 60_000;

// ---------------------------------------------------------------------------------------------

/** Index every tool's logs in a child process. */
function indexInChild(paths: LoadOptions['paths']): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./index-child.js', import.meta.url)), JSON.stringify(paths ?? {})], {
      stdio: 'ignore',
      windowsHide: true,
      // Bundled hosts and debuggers set flags the child must not inherit.
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    child.on('error', reject);
    child.on('exit', () => resolve());
  });
}

/** Asks `fetch` at most once per LIMITS_EVERY_MS, one request at a time, never making a caller wait. */
function limitChecker<T>(fetch: () => Promise<T>, onResult: (r: T) => void) {
  let result: T | undefined;
  let attempt = 0;
  let inflight: Promise<void> | undefined;
  return {
    get(): LiveUsage<T> {
      if (!inflight && Date.now() - attempt >= LIMITS_EVERY_MS) {
        attempt = Date.now();
        inflight = fetch()
          .then((r) => {
            result = r;
            onResult(r);
          })
          .catch(() => {})
          .finally(() => (inflight = undefined));
      }
      return { ...(result !== undefined ? { result } : {}), checking: !!inflight };
    },
    reset() {
      result = undefined;
      attempt = 0;
    },
    settled: () => inflight ?? Promise.resolve(),
  };
}

/** The price table, kept until its cache file changes and refreshed off the request path. */
function pricingSource() {
  let current: { key: string; table: PricingTable; warnings: string[] } | undefined;
  let retryAt = 0;
  let refreshing: Promise<void> | undefined;
  const print = (dir: string) => {
    const st = statSync(join(dir, PRICING_CACHE_FILE), { throwIfNoEntry: false });
    return st ? `${st.size}|${st.mtimeMs}` : '';
  };
  const load = async (dir: string, offline: boolean): Promise<void> => {
    const warnings: string[] = [];
    const table = await loadPricing({ offline, cacheDir: dir, warn: (m) => warnings.push(m) });
    current = { key: `${dir}|${print(dir)}`, table, warnings };
    if (!offline && warnings.length) retryAt = Date.now() + PRICING_RETRY_MS;
  };
  return async (opts: StoreLoadOptions): Promise<{ table: PricingTable; warnings: string[] }> => {
    const dir = opts.pricingCacheDir ?? defaultPricingCacheDir();
    const file = print(dir);
    if (!opts.offline && !file && Date.now() >= retryAt) await load(dir, false); // first run: nothing better to show
    else if (current?.key !== `${dir}|${file}`) await load(dir, true);
    const { table, fetchedAt } = { table: current!.table, fetchedAt: Date.parse(current!.table.fetchedAt ?? '') };
    if (!opts.offline && !refreshing && Date.now() >= retryAt && !(Date.now() - fetchedAt < PRICING_CACHE_TTL_MS)) {
      refreshing = load(dir, false)
        .catch(() => {})
        .finally(() => (refreshing = undefined));
    }
    return { table, warnings: current!.warnings };
  };
}

// ---------------------------------------------------------------------------------------------

interface CostedEvents {
  events: UsageEvent[];
  /** events whose price is missing or approximate */
  warnings: Map<UsageEvent, string>;
}

function costed(events: UsageEvent[], pricing: PricingTable, mode: CostMode): CostedEvents {
  const warnings = new Map<UsageEvent, string>();
  for (const e of events) {
    const message = costEvent(e, pricing, mode);
    if (message) warnings.set(e, message);
  }
  return { events, warnings };
}

interface Tool {
  load: ToolLoad;
  /** state of its files; undefined when the parser can't tell */
  print: string | undefined;
  checkedAt: number;
}

interface Data {
  /** what the dataset was built from, besides the tools */
  key: string;
  dataset: UsageDataset;
  warnings: string[];
  costs: Map<CostMode, CostedEvents>;
  pricing?: PricingTable;
}

async function fingerprint(tool: ToolId, paths: LoadOptions['paths']): Promise<string | undefined> {
  const parser = PARSERS[tool];
  if (parser.fingerprint) return parser.fingerprint({ paths });
  // Not installed is the common case; anything else is simply read again.
  const roots = paths?.[tool]?.length ? paths[tool] : parser.defaultPaths();
  return roots.some((r) => statSync(r, { throwIfNoEntry: false })) ? undefined : '';
}

export function createUsageStore(options: UsageStoreOptions = {}): UsageStore {
  const idleMs = options.idleMs ?? 5 * 60_000;
  const pricingFor = pricingSource();
  let tools = new Map<ToolId, Tool>();
  let pathsKey = '';
  let data: Data | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let idle: NodeJS.Timeout | undefined;

  const forget = () => {
    tools = new Map();
    data = undefined;
  };

  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      forget();
      void closeIndex();
    }, idleMs);
    idle.unref();
  };

  /** Bring the tools' parses up to date; true if anything was read. */
  const refresh = async (wanted: readonly ToolId[], paths: LoadOptions['paths'], maxAgeMs: number): Promise<boolean> => {
    const key = JSON.stringify(paths ?? {});
    if (key !== pathsKey) forget();
    pathsKey = key;
    let child: Promise<void> | undefined;
    if (options.offload) setIndexOffloader(() => (child ??= indexInChild(paths).finally(() => (child = undefined))));
    const now = Date.now();
    const changed = await Promise.all(
      wanted.map(async (tool) => {
        const known = tools.get(tool);
        if (known && now - known.checkedAt < maxAgeMs) return false;
        const print = await fingerprint(tool, paths).catch(() => undefined);
        if (known && print !== undefined && print === known.print) {
          known.checkedAt = now;
          return false;
        }
        const load = await loadTool(tool, { paths });
        tools.set(tool, { load, print, checkedAt: now });
        return true;
      }),
    );
    return changed.includes(true);
  };

  const merge = (sync: SyncConfig | undefined, changed: boolean): Data => {
    const warnings: string[] = [];
    const remotes: MachineSnapshot[] = sync ? readRemoteSnapshots(sync, (m) => warnings.push(m)) : [];
    const key = JSON.stringify([
      sync ? [sync.machineId, sync.machineName, sync.folder] : null,
      remotes.map((r) => [r.machineId, r.machineName, r.exportedAt]),
      [...tools.keys()].sort(),
    ]);
    if (data && !changed && data.key === key) {
      data.warnings = warnings;
      return data;
    }
    const loads = TOOL_IDS.flatMap((t) => tools.get(t)?.load ?? []);
    return (data = { key, dataset: buildDataset(loads, sync, remotes), warnings, costs: new Map() });
  };

  const eventsFor = (d: Data, pricing: PricingTable, mode: CostMode): CostedEvents => {
    if (d.pricing !== pricing) {
      d.pricing = pricing;
      d.costs.clear();
    }
    let auto = d.costs.get('auto');
    if (!auto) d.costs.set('auto', (auto = costed(d.dataset.events, pricing, 'auto')));
    // The modes only differ for events that recorded a cost of their own.
    if (mode === 'auto' || (mode === 'calculate' && !d.dataset.events.some((e) => e.recordedCostUSD !== undefined))) return auto;
    let own = d.costs.get(mode);
    if (!own) d.costs.set(mode, (own = costed(d.dataset.events.map((e) => ({ ...e })), pricing, mode)));
    return own;
  };

  const loadUsage: UsageStore['loadUsage'] = (opts = {}, load = {}) => {
    const run = async (): Promise<LoadUsageResult> => {
      const wanted = selectedTools(opts.tools);
      const maxAgeMs = load.fresh ? 0 : (load.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
      const [pricing, changed] = await Promise.all([pricingFor(opts), refresh(wanted, opts.paths, maxAgeMs)]);
      const d = merge(opts.sync, changed);
      const mode = opts.mode ?? 'auto';
      const { events, warnings: priceWarnings } = eventsFor(d, pricing.table, mode);

      const warnings = [...pricing.warnings];
      for (const t of d.dataset.toolWarnings) if (wanted.includes(t.tool)) warnings.push(...t.warnings);
      warnings.push(...d.warnings);
      const historicalWarnings: string[] = [];
      const res = selectUsage(d.dataset, { ...opts, tools: wanted }, pricing.table, (m) => historicalWarnings.push(m), events);
      if (priceWarnings.size) {
        const seen = new Set<string>();
        for (const e of res.events) {
          const message = priceWarnings.get(e);
          if (message) seen.add(message);
        }
        warnings.push(...seen);
      }
      warnings.push(...historicalWarnings);
      touch();
      return { ...res, warnings };
    };
    // One at a time: loads share the dataset, and the second of two equal ones is then free.
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    void p.then(
      () => {
        maybePublish(opts.sync);
        if (options.recordLimits) {
          claudeUsage();
          if (!opts.tools?.length || opts.tools.includes('codex')) codexUsage();
        }
      },
      () => {},
    );
    return p;
  };

  // ----- sync

  let lastPublish = 0;
  let publishing: Promise<void> | undefined;
  let publishError: string | undefined;
  const publish = (config: SyncConfig): Promise<void> =>
    (publishing ??= (async () => {
      try {
        // Parsed again rather than taken from the dataset, whose events are tagged and costed.
        writeSnapshot(config, await parseTools(TOOL_IDS));
        publishError = undefined;
      } catch (err) {
        publishError = `sync: could not write this computer's snapshot: ${(err as Error).message}`;
      } finally {
        lastPublish = Date.now();
        publishing = undefined;
      }
    })());
  const maybePublish = (config: SyncConfig | undefined): void => {
    if (!config?.folder || config.publish === false || Date.now() - lastPublish < PUBLISH_EVERY_MS) return;
    lastPublish = Date.now();
    setTimeout(() => void publish(config), 0);
  };
  const syncStatus = (config: SyncConfig): SyncStatus => {
    const warnings = publishError ? [publishError] : [];
    return { config, local: localSnapshotInfo(config), remotes: listRemoteMachines(config, (m) => warnings.push(m)), warnings };
  };

  // ----- account limits

  const record = <T extends { ok: boolean }>(append: (r: T) => void) => (r: T) => {
    if (!r.ok) return;
    try {
      append(r);
    } catch {
      // cache dir not writable: the live result still shows
    }
  };
  const claude = limitChecker(() => fetchClaudeUsage(), record<ClaudeUsageResult>((r) => r.ok && appendClaudeUsage(r.snapshot)));
  const codex = limitChecker(() => fetchCodexUsage(), record<CodexUsageResult>((r) => r.ok && appendCodexUsage(r.snapshot)));
  const claudeUsage = (): LiveUsage<ClaudeUsageResult> | null => {
    if (loadClaudeUsageConfig().enabled) return claude.get();
    claude.reset();
    return null;
  };
  const codexUsage = (): LiveUsage<CodexUsageResult> => codex.get();

  return {
    loadUsage,
    syncStatus,
    async syncPublish(config) {
      await publishing;
      await publish(config);
      return syncStatus(config);
    },
    claudeUsage,
    codexUsage,
    async limitsSettled() {
      await Promise.all([claude.settled(), codex.settled()]);
    },
    invalidate() {
      for (const t of tools.values()) t.checkedAt = 0;
    },
    async close() {
      clearTimeout(idle);
      await queue;
      clearTimeout(idle);
      forget();
      if (options.offload) setIndexOffloader(undefined);
      await closeIndex();
    },
  };
}
