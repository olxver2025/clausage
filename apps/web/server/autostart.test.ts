// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAutostartState } from "@clausage/core";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { parseFilters } from "@/lib/filters";
import { runAction } from "./actions";
import { startAutostart, stopAutostart } from "./autostart";
import { closeData } from "./data";
import { blocksModel } from "./pages/blocks";

const root = mkdtempSync(join(tmpdir(), "clausage-autostart-"));
const calls = join(root, "calls");
const sent = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);

beforeAll(() => {
  // Only a stand-in `claude` is on PATH, so no real message can be sent.
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "$1 $3 $4" >> "${calls}"\n`);
  chmodSync(join(bin, "claude"), 0o755);
  vi.stubEnv("PATH", bin);
  vi.stubEnv("HOME", root);
  vi.stubEnv("XDG_CACHE_HOME", join(root, "cache"));
  vi.stubEnv("CLAUSAGE_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, ".claude"));
  vi.stubEnv("CODEX_HOME", join(root, ".codex"));
  vi.stubGlobal("fetch", async () => new Response("offline", { status: 503 }));
  vi.spyOn(console, "log").mockImplementation(() => {});
  mkdirSync(join(root, ".claude", "projects", "-work-app"), { recursive: true });
  // a window that ended an hour ago
  const at = new Date(Date.now() - 6.5 * 3_600_000).toISOString();
  const usage = { input_tokens: 100, output_tokens: 50 };
  writeFileSync(
    join(root, ".claude", "projects", "-work-app", "s1.jsonl"),
    `${JSON.stringify({ type: "assistant", uuid: "a1", requestId: "r1", sessionId: "s1", cwd: "/work/app", timestamp: at, message: { id: "m1", role: "assistant", model: "claude-sonnet-4-5", usage } })}\n`,
  );
});

afterAll(async () => {
  stopAutostart();
  await closeData();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

test("turning auto-start on starts the window that is due, once", async () => {
  startAutostart();
  const view = async () => (await blocksModel(parseFilters({}))).autostart["claude-code"];
  expect(await view()).toMatchObject({ enabled: false, via: "Claude Code (Haiku)" });
  expect(sent()).toEqual([]);

  expect(await runAction("setAutostart", ["claude-code", true])).toEqual({ ok: true });
  await vi.waitFor(() => expect(loadAutostartState()["claude-code"]?.lastStartedAt).toBeDefined(), { timeout: 5000 });
  expect(sent()).toEqual(["-p --model haiku"]);
  const on = await view();
  expect(on).toMatchObject({ enabled: true, status: expect.stringContaining("Last started a window") });
  expect(on?.error).toBeUndefined();

  // off and on again: the window it started still counts
  await runAction("setAutostart", ["claude-code", false]);
  await runAction("setAutostart", ["claude-code", true]);
  await new Promise((r) => setTimeout(r, 300));
  expect(sent()).toHaveLength(1);
});

test("only tools with a 5-hour window can be started", async () => {
  expect(await runAction("setAutostart", ["grok", true])).toMatchObject({ ok: false });
  expect(readFileSync(join(root, "config", "config.json"), "utf8")).not.toContain("grok");
});
