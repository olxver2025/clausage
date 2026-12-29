import { router } from "@/client/router";
import type { Actions } from "@/server/actions";

export type ActionResult = { ok: true; message?: string } | { ok: false; error: string };

/** Run a change on the server, then show the page as it is after it. */
async function call<K extends keyof Actions>(name: K, ...args: Parameters<Actions[K]>): Promise<ActionResult> {
  let result: ActionResult;
  try {
    const res = await fetch(`/api/action/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
    result = (await res.json()) as ActionResult;
  } catch {
    return { ok: false, error: "The clausage server didn’t answer. Is it still running?" };
  }
  await router.refresh();
  return result;
}

/** Read the logs again and show the page with the result. */
export const refreshUsage = (): Promise<void> => router.refresh({ fresh: true });

/** Create this computer's sync key, or import the key file chosen under `key`. */
export async function setUpSyncKey(upload?: FormData): Promise<ActionResult> {
  if (upload === undefined) return call("setUpSyncKey");
  const file = upload.get("key");
  if (!(file instanceof File) || file.size > 128) return { ok: false, error: "Choose a clausage sync key file." };
  return call("setUpSyncKey", await file.text());
}

export const saveMachineName = (name: string) => call("saveMachineName", name);
export const saveSyncFolder = (folder: string) => call("saveSyncFolder", folder);
export const savePublish = (publish: boolean) => call("savePublish", publish);
export const syncNow = () => call("syncNow");
export const saveToolLimits = (...args: Parameters<Actions["saveToolLimits"]>) => call("saveToolLimits", ...args);
export const setClaudeUsage = (enabled: boolean) => call("setClaudeUsage", enabled);
export const setAutostart = (...args: Parameters<Actions["setAutostart"]>) => call("setAutostart", ...args);
