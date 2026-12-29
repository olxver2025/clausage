// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { PageResult } from "@/lib/pages";

const root = mkdtempSync(join(tmpdir(), "clausage-web-"));
const SECRET = "SECRET-PROMPT-TAIL";
let server: Server;
let port: number;
let close: () => Promise<void>;

beforeAll(async () => {
  // Every tool looks below a home folder of our own, and nothing is downloaded or asked for.
  vi.stubEnv("HOME", root);
  vi.stubEnv("XDG_CACHE_HOME", join(root, "cache"));
  vi.stubEnv("CLAUSAGE_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, ".claude"));
  vi.stubEnv("CODEX_HOME", join(root, ".codex"));
  vi.stubGlobal("fetch", async () => new Response("offline", { status: 503 }));
  const dir = join(root, ".claude", "projects", "-work-app");
  mkdirSync(dir, { recursive: true });
  const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const base = { sessionId: "s1", cwd: "/work/app", version: "2.0.0" };
  writeFileSync(
    join(dir, "s1.jsonl"),
    [
      { ...base, type: "summary", summary: `Fix <b>the</b> bug\n${SECRET}` },
      { ...base, type: "user", uuid: "u1", timestamp: at(9), message: { role: "user", content: SECRET } },
      ...[8, 5].map((min) => ({
        ...base,
        type: "assistant",
        uuid: `a${min}`,
        requestId: `r${min}`,
        timestamp: at(min),
        message: { id: `m${min}`, role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "tool_use", name: "Bash", input: { command: SECRET } }], usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 } },
      })),
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );
  const [{ handleApi }, { closeData }] = await Promise.all([import("./app"), import("./data")]);
  close = closeData;
  server = createServer((req, res) => void handleApi(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

function call(path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; type?: string; text: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () => resolve({ status: res.statusCode!, type: res.headers["content-type"], text }));
    });
    req.on("error", reject).end(body);
  });
}

test("every page has a model, and none holds prompt text", async () => {
  const pages = { "/": "overview", "/sessions": "sessions", "/sessions/claude-code/s1": "session", "/models": "models", "/projects?project=/work/app": "projects", "/blocks": "blocks", "/settings": "settings" };
  for (const [path, page] of Object.entries(pages)) {
    const res = await call(`/api/page${path}`);
    expect(res.status, `${path}: ${res.text.slice(0, 200)}`).toBe(200);
    expect((JSON.parse(res.text) as PageResult).page).toBe(page);
    expect(res.text).not.toContain(SECRET);
  }
});

test("models carry the totals the reports have", async () => {
  const overview = JSON.parse((await call("/api/page/")).text) as Extract<PageResult, { page: "overview" }>;
  const sessions = JSON.parse((await call("/api/page/sessions")).text) as Extract<PageResult, { page: "sessions" }>;
  const report = JSON.parse((await call("/api/usage?kind=daily")).text);
  expect(overview.model.usage!.stats).toMatchObject({ totalTokens: 2700, sessions: 1, cacheReadTokens: 2000 });
  expect(overview.model.usage!.stats.costUSD).toBe(report.totals.costUSD);
  expect(sessions.model.rows).toHaveLength(1);
  expect(sessions.model.rows[0]).toMatchObject({ tool: "claude-code", sessionId: "s1", project: "/work/app", totalTokens: 2700 });
  expect(sessions.model.calls).toMatchObject({ calls: 2, named: 2, tools: [{ name: "Bash", calls: 2, sessions: 1 }] });
});

test("unknown pages and sessions are 404, and never an error", async () => {
  for (const path of ["/nope", "/sessions/claude-code/unknown", "/sessions/bogus/s1", "/models/x", "/sessions/claude-code/%E0%A4%A"]) {
    const res = await call(`/api/page${path}`);
    expect(res.status, path).toBe(404);
    expect(JSON.parse(res.text).page).toBe("not-found");
  }
});

test("reports download as CSV and reject unknown kinds", async () => {
  const csv = await call("/api/usage?kind=models&format=csv");
  expect(csv.type).toContain("text/csv");
  expect(csv.text).toContain("claude-sonnet-4-5");
  expect((await call("/api/usage?kind=nope")).status).toBe(400);
});

test("only local host names are answered", async () => {
  for (const host of ["localhost:3456", "127.0.0.1", "[::1]:3456", "clausage.localhost"]) expect((await call("/api/usage?kind=daily", { headers: { host } })).status, host).toBe(200);
  for (const host of ["evil.example", "localhost.evil.example:3456", "127.0.0.1.nip.io"]) expect((await call("/api/usage?kind=daily", { headers: { host } })).status, host).toBe(403);
});

test("changes need the dashboard's own origin and a JSON body", async () => {
  const path = "/api/action/saveMachineName";
  const own = { host: "localhost:3456", origin: "http://localhost:3456", "content-type": "application/json" };
  const body = JSON.stringify(["Studio"]);
  const refused: Array<Record<string, string>> = [
    { host: own.host, "content-type": own["content-type"] },
    { ...own, origin: "http://evil.example" },
    { ...own, origin: "http://localhost:9999" },
    { ...own, origin: "null" },
    { ...own, "content-type": "text/plain" },
  ];
  for (const headers of refused) expect((await call(path, { method: "POST", headers, body })).status, JSON.stringify(headers)).toBe(403);
  const saved = () => readFileSync(join(root, "config", "config.json"), "utf8");
  expect(saved()).not.toContain("Studio");

  expect(JSON.parse((await call(path, { method: "POST", headers: own, body })).text)).toEqual({ ok: true });
  expect(saved()).toContain("Studio");
  expect((await call("/api/action/toString", { method: "POST", headers: own, body: "[]" })).status).toBe(404);
  expect((await call(path, { method: "POST", headers: own, body: "{" })).status).toBe(400);
  expect((await call(path, { method: "POST", headers: own, body: `["${"x".repeat(70_000)}"]` })).status).toBe(413);
  expect((await call(path)).status).toBe(404);
});
