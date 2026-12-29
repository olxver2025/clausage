/** Changes the dashboard can make: settings in config.json, the sync key and snapshots. */
import { installSyncKey, importSyncKeyText, isAutostartTool, saveAutostartConfig, saveClaudeUsageConfig, saveLimitConfig, saveSyncConfig, type ToolId, type ToolLimitConfig } from "@clausage/core";
import type { ActionResult } from "@/lib/actions";
import { wakeAutostart } from "./autostart";
import { clearUsageCache, publishSnapshot } from "./data";

const failed = (err: unknown): ActionResult => ({ ok: false, error: (err as Error).message });

/** Create this computer's sync key, or import `text` (the contents of another computer's key file). */
async function setUpSyncKey(text?: string | null): Promise<ActionResult> {
  try {
    if (text === undefined || text === null) installSyncKey();
    else if (typeof text !== "string" || text.length > 128) return { ok: false, error: "Choose a clausage sync key file." };
    else importSyncKeyText(text);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return { ok: false, error: "This computer already has a sync key." };
    return failed(err);
  }
  clearUsageCache();
  return { ok: true, message: typeof text === "string" ? "Sync key imported." : "Sync key created." };
}

/** Rename this computer as other computers see it. */
async function saveMachineName(name: string): Promise<ActionResult> {
  try {
    saveSyncConfig({ machineName: String(name ?? "").slice(0, 64) });
  } catch (err) {
    return failed(err);
  }
  clearUsageCache();
  return { ok: true };
}

/** Set (or with "" clear) the shared sync folder, then publish this computer's snapshot into it. */
async function saveSyncFolder(folder: string): Promise<ActionResult> {
  const value = String(folder ?? "").trim();
  try {
    saveSyncConfig({ folder: value || null });
    clearUsageCache();
    if (value) {
      const status = await publishSnapshot();
      if (status.warnings.length) return { ok: false, error: status.warnings[0]! };
    }
  } catch (err) {
    return failed(err);
  }
  return { ok: true, message: value ? "Sync folder saved." : "Sync turned off." };
}

/** Whether this computer writes its own snapshot (off = read-only viewer of the others). */
async function savePublish(publish: boolean): Promise<ActionResult> {
  try {
    saveSyncConfig({ publish: Boolean(publish) });
  } catch (err) {
    return failed(err);
  }
  clearUsageCache();
  return { ok: true };
}

async function syncNow(): Promise<ActionResult> {
  try {
    clearUsageCache();
    const status = await publishSnapshot();
    if (status.warnings.length) return { ok: false, error: status.warnings[0]! };
  } catch (err) {
    return failed(err);
  }
  return { ok: true, message: "Synced." };
}

/** Save one tool's usage limits (5-hour and weekly token limits, weekly reset). */
async function saveToolLimits(tool: ToolId, config: ToolLimitConfig | null): Promise<ActionResult> {
  try {
    saveLimitConfig(tool, config);
  } catch (err) {
    return failed(err);
  }
  clearUsageCache();
  return { ok: true, message: "Saved." };
}

/** Turn the opt-in fetch of Claude's real limits (with the Claude Code login) on or off. */
async function setClaudeUsage(enabled: boolean): Promise<ActionResult> {
  try {
    saveClaudeUsageConfig({ enabled: Boolean(enabled) });
  } catch (err) {
    return failed(err);
  }
  clearUsageCache();
  return { ok: true, message: enabled ? "On. Blocks & limits now shows Claude’s real limits." : "Off." };
}

/** Turn auto-start of the next 5-hour window on or off for one tool. */
async function setAutostart(tool: ToolId, enabled: boolean): Promise<ActionResult> {
  try {
    if (!isAutostartTool(tool)) return { ok: false, error: "Auto-start isn’t available for this tool." };
    saveAutostartConfig({ tools: { [tool]: Boolean(enabled) } });
  } catch (err) {
    return failed(err);
  }
  wakeAutostart();
  return { ok: true };
}

const ACTIONS = { setUpSyncKey, saveMachineName, saveSyncFolder, savePublish, syncNow, saveToolLimits, setClaudeUsage, setAutostart };

/** What the browser may call, with its arguments; lib/actions.ts is the browser's side. */
export type Actions = { [K in keyof typeof ACTIONS]: (...args: Parameters<(typeof ACTIONS)[K]>) => Promise<ActionResult> };

/** Run the named action, or undefined when there is none by that name. */
export function runAction(name: string, args: unknown[]): Promise<ActionResult> | undefined {
  if (!Object.hasOwn(ACTIONS, name)) return undefined;
  return (ACTIONS[name as keyof typeof ACTIONS] as (...a: unknown[]) => Promise<ActionResult>)(...args);
}
