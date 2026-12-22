import "server-only";
import { startAutostartScheduler, type AutostartScheduler } from "@clausage/core";
import { getAutostartLimitStatus } from "./data";

const store = globalThis as unknown as { __clausageAutostart?: AutostartScheduler };

/**
 * Start the auto-start scheduler once per server process (dev reloads keep the first one). It sends
 * nothing until auto-start is turned on for a tool.
 */
export function startDashboardAutostart(): AutostartScheduler {
  return (store.__clausageAutostart ??= startAutostartScheduler(getAutostartLimitStatus, {
    onCheck: (check) => {
      for (const { tool, result } of check.started) {
        if (result.ok) console.log(`[clausage] auto-start: started a new 5-hour window for ${tool}`);
        else console.warn(`[clausage] auto-start: couldn’t start ${tool}'s window: ${result.error}`);
      }
    },
    onError: (err) => console.warn(`[clausage] auto-start check failed: ${err.message}`),
  }));
}

/** Look again now, after a setting changed. */
export function wakeAutostart(): void {
  startDashboardAutostart().wake();
}
