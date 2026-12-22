/**
 * Auto-start the next 5-hour window.
 *
 * Subscription windows (Claude, Codex) don't roll over: when one resets, the next only starts with
 * your next request, so time between the reset and that request is unusable. With auto-start on
 * for a tool, clausage sends one tiny message through that tool's own CLI as soon as the window has
 * reset, so the next window starts right away and windows run back to back.
 *
 * - Claude Code: `claude -p "<message>" --model haiku --tools "" --strict-mcp-config`
 * - Codex: `codex exec --skip-git-repo-check --sandbox read-only "<message>"`
 *
 * Both run in a dedicated folder (`~/.cache/clausage/autostart`) so the request shows up as its own
 * project. Whether a window is active comes from the same limit status the dashboard shows (the
 * provider's reported window, else the 5-hour block from the logs). A request sent here is never
 * repeated for 10 minutes, and while the status hasn't caught up with a request this module sent,
 * the window counts as active for 5 hours after it.
 *
 * Settings live in config.json under `autostart`; the last attempt per tool in the cache folder.
 * The scheduler runs inside the dashboard server and `clausage autostart --watch`.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolLimitStatus } from './limits.js';
import { defaultPricingCacheDir } from './pricing.js';
import { readStored, writeStored } from './sync.js';

export const AUTOSTART_TOOLS = ['claude-code', 'codex'] as const;
export type AutostartTool = (typeof AUTOSTART_TOOLS)[number];

export const DEFAULT_AUTOSTART_MESSAGE = 'Reply with just the word: ok';

const MINUTE = 60_000;
const FIVE_HOURS = 5 * 60 * MINUTE;
/** wait this long after the reset time so the provider has certainly reset */
const GRACE_MS = MINUTE;
/** never send twice within this long */
const COOLDOWN_MS = 10 * MINUTE;
/** retry a failed start after this long */
const RETRY_MS = 15 * MINUTE;
const RUN_TIMEOUT_MS = 3 * MINUTE;
/** the scheduler re-checks at least this often (timers drift across sleep) */
const MAX_SLEEP_MS = 5 * MINUTE;
const MIN_SLEEP_MS = 30_000;

export function isAutostartTool(tool: string): tool is AutostartTool {
  return (AUTOSTART_TOOLS as readonly string[]).includes(tool);
}

// ---- settings ---------------------------------------------------------------------------------

export interface AutostartConfig {
  tools: Partial<Record<AutostartTool, boolean>>;
  /** the message sent to start a window */
  message: string;
}

export function loadAutostartConfig(): AutostartConfig {
  const raw = readStored().autostart as { tools?: Record<string, unknown>; message?: unknown } | undefined;
  const tools: AutostartConfig['tools'] = {};
  for (const t of AUTOSTART_TOOLS) if (raw?.tools?.[t] === true) tools[t] = true;
  const message = typeof raw?.message === 'string' && raw.message.trim() ? raw.message.trim().slice(0, 500) : DEFAULT_AUTOSTART_MESSAGE;
  return { tools, message };
}

/** Turn auto-start on or off for tools, or change the message ("" restores the default). */
export function saveAutostartConfig(patch: { tools?: Partial<Record<AutostartTool, boolean>>; message?: string }): AutostartConfig {
  const current = loadAutostartConfig();
  const tools = { ...current.tools };
  for (const [t, on] of Object.entries(patch.tools ?? {})) {
    if (!isAutostartTool(t)) throw new Error(`Auto-start isn’t available for ${t}`);
    if (on) tools[t] = true;
    else delete tools[t];
  }
  const message = patch.message !== undefined ? patch.message.trim().slice(0, 500) : current.message;
  writeStored({
    ...readStored(),
    autostart: { tools, ...(message && message !== DEFAULT_AUTOSTART_MESSAGE ? { message } : {}) },
  });
  return loadAutostartConfig();
}

export function enabledAutostartTools(config = loadAutostartConfig()): AutostartTool[] {
  return AUTOSTART_TOOLS.filter((t) => config.tools[t]);
}

// ---- state ------------------------------------------------------------------------------------

export interface AutostartToolState {
  /** epoch ms of the last request sent */
  lastAttemptAt?: number;
  /** epoch ms of the last request that succeeded */
  lastStartedAt?: number;
  /** why the last request failed (cleared by a success) */
  lastError?: string;
}

export type AutostartState = Partial<Record<AutostartTool, AutostartToolState>>;

export function autostartDir(): string {
  return join(defaultPricingCacheDir(), 'autostart');
}

function stateFile(): string {
  return join(defaultPricingCacheDir(), 'autostart-state.json');
}

export function loadAutostartState(): AutostartState {
  try {
    const v = JSON.parse(readFileSync(stateFile(), 'utf8')) as unknown;
    if (!v || typeof v !== 'object') return {};
    const out: AutostartState = {};
    for (const t of AUTOSTART_TOOLS) {
      const s = (v as Record<string, Record<string, unknown> | undefined>)[t];
      if (!s || typeof s !== 'object') continue;
      const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : undefined);
      const a = num(s.lastAttemptAt);
      const ok = num(s.lastStartedAt);
      out[t] = {
        ...(a !== undefined ? { lastAttemptAt: a } : {}),
        ...(ok !== undefined ? { lastStartedAt: ok } : {}),
        ...(typeof s.lastError === 'string' && s.lastError ? { lastError: s.lastError.slice(0, 400) } : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

function updateState(tool: AutostartTool, patch: AutostartToolState, clearError = false): void {
  const state = loadAutostartState();
  const next: AutostartToolState = { ...state[tool], ...patch };
  if (clearError) delete next.lastError;
  state[tool] = next;
  const file = stateFile();
  mkdirSync(join(file, '..'), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

// ---- deciding ---------------------------------------------------------------------------------

export interface AutostartPlan {
  tool: AutostartTool;
  /** send the message now */
  due: boolean;
  /** why it isn't due (or "window reset" when it is) */
  reason: string;
  /** epoch ms when the next window can be started (the active one's reset + grace), when known */
  nextStartAt?: number;
  /** epoch ms the scheduler should look again */
  checkAt: number;
}

/** Whether to start `tool`'s next window now, from its limit status and the last attempt. Pure. */
export function planAutostart(tool: AutostartTool, status: ToolLimitStatus | undefined, state: AutostartToolState | undefined, now: number): AutostartPlan {
  const plan = (due: boolean, reason: string, checkAt: number, nextStartAt?: number): AutostartPlan => ({
    tool,
    due,
    reason,
    checkAt: Math.max(now, checkAt),
    ...(nextStartAt !== undefined ? { nextStartAt } : {}),
  });

  const weekly = status?.weekly;
  if (status?.weeklyOnly) return plan(false, 'No five-hour limit', now + MAX_SLEEP_MS);
  if (weekly?.usedPercent !== undefined && weekly.usedPercent >= 100 && !weekly.expired) {
    const end = weekly.rolling ? now + 30 * MINUTE : weekly.endMs + GRACE_MS;
    return plan(false, 'Weekly limit reached', end, weekly.rolling ? undefined : end);
  }

  const reported = status?.fiveHour ?? undefined;
  // Codex reports an idle window as 0% used, resetting 5 hours after each check: not started yet
  const idle = reported?.source === 'reported' && (reported.usedPercent ?? 0) === 0 && reported.requests === 0;
  const five = idle ? undefined : reported;
  const activeEnd = five && !five.expired && !five.rolling && five.endMs > now ? five.endMs : undefined;
  // a window this module started that the status hasn't caught up with yet
  const ownEnd = state?.lastStartedAt !== undefined && (!five || five.startMs < state.lastStartedAt - 60 * MINUTE) ? state.lastStartedAt + FIVE_HOURS : undefined;
  const end = activeEnd ?? (ownEnd !== undefined && ownEnd > now ? ownEnd : undefined);

  if (state?.lastAttemptAt !== undefined) {
    const wait = state.lastError ? RETRY_MS : COOLDOWN_MS;
    if (now - state.lastAttemptAt < wait) {
      const at = state.lastAttemptAt + wait;
      return plan(false, state.lastError ? 'Retrying after an error' : 'Just started', end !== undefined ? Math.max(at, end + GRACE_MS) : at, end !== undefined ? end + GRACE_MS : undefined);
    }
  }
  if (end !== undefined) {
    if (now < end + GRACE_MS) return plan(false, 'Window active', end + GRACE_MS, end + GRACE_MS);
  }
  return plan(true, 'Window reset', now, now);
}

// ---- starting ---------------------------------------------------------------------------------

/** The command that sends `message` with `tool`'s CLI. */
export function autostartCommand(tool: AutostartTool, message: string): { file: string; args: string[] } {
  if (tool === 'claude-code') {
    return { file: 'claude', args: ['-p', message, '--model', 'haiku', '--tools', '', '--strict-mcp-config'] };
  }
  return { file: 'codex', args: ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', message] };
}

const CLI_NAME: Record<AutostartTool, string> = { 'claude-code': 'claude', codex: 'codex' };

/** The parent's environment minus what a dev server or a surrounding agent session sets. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(NEXT_|__NEXT|TURBOPACK)/.test(k) || ['NODE_OPTIONS', 'NODE_ENV', 'PORT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'].includes(k)) continue;
    env[k] = v;
  }
  return env;
}

export type AutostartResult = { ok: true; at: number } | { ok: false; at: number; error: string };

export interface StartWindowOptions {
  message?: string;
  now?: () => number;
  /** test seam: run the command, resolving with its exit code and output */
  run?: (file: string, args: string[], cwd: string) => Promise<{ code: number | null; output: string; error?: NodeJS.ErrnoException }>;
}

function runCommand(file: string, args: string[], cwd: string): Promise<{ code: number | null; output: string; error?: NodeJS.ErrnoException }> {
  return new Promise((done) => {
    let output = '';
    let settled = false;
    const finish = (r: { code: number | null; output: string; error?: NodeJS.ErrnoException }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(r);
    };
    // stdin closed: both CLIs append piped stdin to the prompt and would wait for it
    const child = spawn(file, args, { cwd, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const keep = (d: Buffer) => {
      output = (output + d.toString('utf8')).slice(-4000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ code: null, output: `${output}\nTimed out after ${RUN_TIMEOUT_MS / MINUTE} minutes.` });
    }, RUN_TIMEOUT_MS);
    timer.unref?.();
    child.on('error', (error) => finish({ code: null, output, error }));
    child.on('close', (code) => finish({ code, output }));
  });
}

function lastLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim())
    .filter(Boolean);
  return (lines.at(-1) ?? '').slice(0, 300);
}

/** Send the message with `tool`'s CLI now, and record the attempt. */
export async function startWindow(tool: AutostartTool, opts: StartWindowOptions = {}): Promise<AutostartResult> {
  const now = opts.now ?? Date.now;
  const message = opts.message ?? loadAutostartConfig().message;
  const at = now();
  updateState(tool, { lastAttemptAt: at });
  const dir = autostartDir();
  let result: AutostartResult;
  try {
    mkdirSync(dir, { recursive: true });
    const { file, args } = autostartCommand(tool, message);
    const r = await (opts.run ?? runCommand)(file, args, dir);
    if (r.error) {
      result = {
        ok: false,
        at,
        error: r.error.code === 'ENOENT' ? `Couldn’t find the ${CLI_NAME[tool]} command. Install it, or start the dashboard from a shell where it’s on PATH.` : r.error.message,
      };
    } else if (r.code !== 0) {
      result = { ok: false, at, error: lastLine(r.output) || `${CLI_NAME[tool]} exited with code ${r.code ?? 'unknown'}` };
    } else {
      result = { ok: true, at };
    }
  } catch (err) {
    result = { ok: false, at, error: (err as Error).message };
  }
  if (result.ok) updateState(tool, { lastStartedAt: result.at }, true);
  else updateState(tool, { lastError: result.error });
  return result;
}

// ---- scheduling -------------------------------------------------------------------------------

export type AutostartStatusSource = (tools: AutostartTool[]) => Promise<ToolLimitStatus[]>;

export interface AutostartCheck {
  plans: AutostartPlan[];
  started: Array<{ tool: AutostartTool; result: AutostartResult }>;
  /** epoch ms the scheduler should look again */
  checkAt: number;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Check every tool with auto-start on and start the windows that are due. Calls in the same
 * process run one after another, each with fresh settings and state.
 */
export function runAutostartCheck(getStatus: AutostartStatusSource, opts: { now?: () => number; start?: typeof startWindow } = {}): Promise<AutostartCheck> {
  const check = queue.then(() => checkOnce(getStatus, opts));
  queue = check.catch(() => {});
  return check;
}

async function checkOnce(getStatus: AutostartStatusSource, opts: { now?: () => number; start?: typeof startWindow }): Promise<AutostartCheck> {
  const now = opts.now ?? Date.now;
  const config = loadAutostartConfig();
  const tools = enabledAutostartTools(config);
  if (!tools.length) return { plans: [], started: [], checkAt: now() + MINUTE };
  const statuses = await getStatus(tools);
  const plans: AutostartPlan[] = [];
  const started: AutostartCheck['started'] = [];
  for (const tool of tools) {
    // re-read: another process (CLI --watch, a second dashboard) may have just started it
    const state = loadAutostartState()[tool];
    let plan = planAutostart(tool, statuses.find((s) => s.tool === tool), state, now());
    if (plan.due) {
      const result = await (opts.start ?? startWindow)(tool, { message: config.message, now });
      started.push({ tool, result });
      plan = planAutostart(tool, statuses.find((s) => s.tool === tool), loadAutostartState()[tool], now());
    }
    plans.push(plan);
  }
  const checkAt = Math.min(...plans.map((p) => p.checkAt));
  return { plans, started, checkAt };
}

export interface AutostartScheduler {
  /** look again now (after a setting changed) */
  wake(): void;
  stop(): void;
}

/** Keep checking: right after each active window resets, and at least every 5 minutes. */
export function startAutostartScheduler(
  getStatus: AutostartStatusSource,
  opts: { onCheck?: (check: AutostartCheck) => void; onError?: (err: Error) => void; now?: () => number } = {},
): AutostartScheduler {
  const now = opts.now ?? Date.now;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    timer = undefined;
    let next = now() + MINUTE;
    try {
      const check = await runAutostartCheck(getStatus, { now });
      opts.onCheck?.(check);
      next = check.checkAt;
    } catch (err) {
      opts.onError?.(err as Error);
    }
    if (stopped || timer) return;
    const wait = Math.min(MAX_SLEEP_MS, Math.max(MIN_SLEEP_MS, next - now()));
    timer = setTimeout(() => void tick(), wait);
    timer.unref?.();
  };
  timer = setTimeout(() => void tick(), 0);
  timer.unref?.();
  return {
    wake() {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void tick(), 0);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
