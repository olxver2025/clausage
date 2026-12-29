import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where clausage keeps its caches: `$XDG_CACHE_HOME/clausage` or `~/.cache/clausage`. */
export function cacheDir(): string {
  const xdg = process.env.XDG_CACHE_HOME;
  return join(xdg && xdg.trim() ? xdg : join(homedir(), '.cache'), 'clausage');
}
