/**
 * `clausage autostart`: start the next 5-hour window as soon as the last one resets.
 *
 *   clausage autostart                 setting and next start per tool
 *   clausage autostart on|off [-t ..]  turn it on or off
 *   clausage autostart run             check once (cron / launchd)
 *   clausage autostart watch           keep checking
 */
import {
  AUTOSTART_TOOLS,
  isAutostartTool,
  limitStatus,
  loadAutostartConfig,
  loadAutostartState,
  loadLimitConfig,
  planAutostart,
  runAutostartCheck,
  saveAutostartConfig,
  startAutostartScheduler,
  type AutostartCheck,
  type AutostartTool,
  type ToolLimitStatus,
} from '@clausage/core';
import { UsageError, type CliOptions } from '../args.js';
import { loadData, printJson } from '../context.js';
import { c, fmtDuration } from '../format.js';
import { refreshClaudeLimits } from './statusline.js';

const LABEL: Record<AutostartTool, string> = { 'claude-code': 'Claude Code', codex: 'Codex' };

function selectedTools(opts: CliOptions): AutostartTool[] {
  if (!opts.tools) return [...AUTOSTART_TOOLS];
  const bad = opts.tools.filter((t) => !isAutostartTool(t));
  if (bad.length) throw new UsageError(`Auto-start works with Claude Code and Codex, not ${bad.join(', ')}.`);
  return opts.tools as AutostartTool[];
}

function statusSource(opts: CliOptions) {
  return async (tools: AutostartTool[]): Promise<ToolLimitStatus[]> => {
    if (tools.includes('claude-code')) await refreshClaudeLimits();
    const now = Date.now();
    // 8 days covers the 5-hour window and any weekly window
    const data = await loadData({ ...opts, tools, offline: true }, { since: now - 8 * 86_400_000, until: undefined, ignoreRange: true });
    return limitStatus({ events: data.events, limits: data.limits, limitHits: data.limitHits, config: loadLimitConfig(), now, timezone: opts.timezone, tools });
  };
}

function clock(ts: number, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ts));
}

function logCheck(check: AutostartCheck, tz: string): void {
  const now = Date.now();
  for (const { tool, result } of check.started) {
    const line = result.ok ? c.green(`started a new 5-hour window for ${LABEL[tool]}`) : c.red(`couldn’t start ${LABEL[tool]}’s window: ${result.error}`);
    process.stdout.write(`${c.dim(clock(now, tz))} ${line}\n`);
  }
}

export async function runAutostart(opts: CliOptions): Promise<number> {
  const [sub, ...rest] = opts.positionals;
  if (rest.length) throw new UsageError('Use clausage autostart [on|off|run|watch].');
  const tz = opts.timezone;

  if (sub === 'on' || sub === 'off') {
    const tools = selectedTools(opts);
    const config = saveAutostartConfig({ tools: Object.fromEntries(tools.map((t) => [t, sub === 'on'])) });
    if (opts.json) printJson(config);
    else {
      for (const t of tools) process.stdout.write(`${LABEL[t]}: auto-start ${sub}\n`);
      if (sub === 'on') process.stdout.write(c.dim('The dashboard checks while it runs; otherwise run "clausage autostart watch", or "clausage autostart run" from cron.\n'));
    }
    return 0;
  }

  if (sub === 'run') {
    const check = await runAutostartCheck(statusSource(opts));
    if (opts.json) printJson(check);
    else if (!check.plans.length) process.stdout.write('Auto-start is off for every tool. Turn it on with "clausage autostart on".\n');
    else logCheck(check, tz);
    return check.started.some((s) => !s.result.ok) ? 1 : 0;
  }

  if (sub === 'watch') {
    process.stdout.write(`${c.bold('clausage autostart')}  watching for window resets ${c.dim('(Ctrl+C to stop)')}\n`);
    await new Promise<void>((done) => {
      const scheduler = startAutostartScheduler(statusSource(opts), {
        onCheck: (check) => logCheck(check, tz),
        onError: (err) => process.stderr.write(`${c.yellow('warning: ')}${err.message}\n`),
      });
      // keep the process alive; the scheduler's timers are unref'd
      const keepAlive = setInterval(() => {}, 1 << 30);
      process.once('SIGINT', () => {
        scheduler.stop();
        clearInterval(keepAlive);
        done();
      });
    });
    return 0;
  }

  if (sub !== undefined) throw new UsageError(`Unknown autostart command "${sub}". Use on, off, run or watch.`);

  const tools = selectedTools(opts);
  const config = loadAutostartConfig();
  const state = loadAutostartState();
  const statuses = await statusSource(opts)(tools);
  const now = Date.now();
  const rows = tools.map((tool) => ({
    tool,
    enabled: config.tools[tool] === true,
    plan: planAutostart(tool, statuses.find((s) => s.tool === tool), state[tool], now),
    state: state[tool] ?? {},
  }));
  if (opts.json) {
    printJson({ message: config.message, tools: rows });
    return 0;
  }
  for (const r of rows) {
    const next =
      r.plan.nextStartAt === undefined
        ? ''
        : r.plan.nextStartAt <= now + 30_000
          ? 'window reset, starts on the next check'
          : `next window ${clock(r.plan.nextStartAt, tz)} (in ${fmtDuration(r.plan.nextStartAt - now)})`;
    const parts = [r.enabled ? c.green('on') : c.dim('off'), r.plan.reason === 'Weekly limit reached' ? c.yellow('weekly limit used up') : next];
    if (r.state.lastStartedAt) parts.push(c.dim(`last started ${clock(r.state.lastStartedAt, tz)}`));
    if (r.state.lastError) parts.push(c.red(`last try failed: ${r.state.lastError}`));
    process.stdout.write(`${LABEL[r.tool].padEnd(12)} ${parts.filter(Boolean).join(' · ')}\n`);
  }
  process.stdout.write(c.dim(`Message: "${config.message}"\n`));
  return 0;
}
