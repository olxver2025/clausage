/**
 * The dashboard's HTTP API, shared by the built server (index.ts) and the Vite dev server.
 *
 * It serves usage metadata from this computer and can change its settings, so it only answers this
 * computer's own pages: requests must name a local host (a DNS name pointed at 127.0.0.1 by another
 * site doesn't pass), and changes must come from the same origin.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { runAction } from "./actions";
import { pageResult } from "./pages";
import { usageResponse } from "./usage-api";

const MAX_BODY = 64 * 1024;

/** The Host header's name, without port or brackets. */
function hostName(host: string | undefined): string {
  return (host ?? "").toLowerCase().replace(/:\d+$/, "").replace(/^\[(.*)\]$/, "$1");
}

/** `opened` is the address the server was opened to the network on, if it was. */
export function hostAllowed(host: string | undefined, opened?: string): boolean {
  const name = hostName(host);
  if (name === "localhost" || name.endsWith(".localhost") || isIP(name) !== 0) return true;
  if (!opened) return false;
  const own = hostname().toLowerCase().replace(/\.local$/, "");
  return [opened.toLowerCase(), own, `${own}.local`].includes(name);
}

export function originAllowed(origin: string | undefined, host: string | undefined): boolean {
  try {
    return !!origin && !!host && new URL(origin).host === host.toLowerCase();
  } catch {
    return false;
  }
}

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    if ((size += chunk.length) > MAX_BODY) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function respond(req: IncomingMessage, url: URL): Promise<Response> {
  const read = req.method === "GET" || req.method === "HEAD";
  if (url.pathname === "/api/usage") return read ? usageResponse(url.searchParams) : json({ error: "Method not allowed" }, 405);
  if (url.pathname.startsWith("/api/page/") && read) {
    const result = await pageResult(url.pathname.slice("/api/page".length), url.searchParams, req.headers["x-clausage-fresh"] === "1");
    return json(result, result.page === "not-found" ? 404 : 200);
  }
  if (url.pathname.startsWith("/api/action/") && req.method === "POST") {
    if (!originAllowed(req.headers.origin, req.headers.host) || !req.headers["content-type"]?.startsWith("application/json")) {
      return json({ ok: false, error: "Changes are only accepted from the dashboard itself." }, 403);
    }
    const body = await readBody(req);
    if (body === undefined) return json({ ok: false, error: "Request too large" }, 413);
    let args: unknown;
    try {
      args = JSON.parse(body);
    } catch {
      args = undefined;
    }
    if (!Array.isArray(args)) return json({ ok: false, error: "Expected a JSON list of arguments" }, 400);
    const result = await runAction(url.pathname.slice("/api/action/".length), args);
    return result ? json(result) : json({ ok: false, error: "Unknown action" }, 404);
  }
  return json({ error: "Not found" }, 404);
}

/** Answers /api/… requests. `host` is the address the server was opened to the network on, if it was. */
export async function handleApi(req: IncomingMessage, res: ServerResponse, host?: string): Promise<void> {
  let response: Response;
  try {
    response = hostAllowed(req.headers.host, host) ? await respond(req, new URL(req.url ?? "/", "http://localhost")) : json({ error: "Unknown host" }, 403);
  } catch (err) {
    response = json({ error: (err as Error).message ?? String(err) }, 500);
  }
  const body = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, { ...Object.fromEntries(response.headers), "cache-control": "no-store", "content-length": body.length });
  res.end(req.method === "HEAD" ? undefined : body);
}
