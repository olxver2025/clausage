import type { LimitSnapshot, LimitWindow } from './types.js';

/** Codex can put its weekly-only limit in the primary slot (e.g. ChatGPT Pro). */
export function reportedLimitWindow(snapshot: LimitSnapshot, which: 'primary' | 'secondary'): LimitWindow | undefined {
  if (snapshot.tool !== 'codex') return snapshot[which];
  const other = which === 'primary' ? 'secondary' : 'primary';
  const minutes = which === 'primary' ? 300 : 10080;
  const otherMinutes = which === 'primary' ? 10080 : 300;
  const window = snapshot[which];
  if (window && window.windowMinutes !== otherMinutes) return window;
  if (snapshot[other]?.windowMinutes === minutes) return snapshot[other];
}
