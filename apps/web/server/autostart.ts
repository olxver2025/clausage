/** Starts the next 5-hour window when one resets, while the dashboard runs. Sends nothing until it is turned on for a tool. */
import { startAutostartScheduler, type AutostartScheduler } from "@clausage/core";
import { getAutostartLimitStatus } from "./data";

/** One per process, on globalThis so that Vite's dev reloads don't start a second one. */
const running = globalThis as { __clausageAutostart?: AutostartScheduler };

export function startAutostart(): void {
  running.__clausageAutostart ??= startAutostartScheduler(getAutostartLimitStatus, {
    onCheck: (check) => {
      for (const { tool, result } of check.started) {
        if (result.ok) console.log(`[clausage] auto-start: started a new 5-hour window for ${tool}`);
        else console.warn(`[clausage] auto-start: couldn’t start ${tool}’s window: ${result.error}`);
      }
    },
    onError: (err) => console.warn(`[clausage] auto-start check failed: ${err.message}`),
  });
}

export function stopAutostart(): void {
  running.__clausageAutostart?.stop();
  running.__clausageAutostart = undefined;
}

/** Look again now, after a setting changed. */
export function wakeAutostart(): void {
  running.__clausageAutostart?.wake();
}
