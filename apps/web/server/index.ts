/** The built dashboard: static files, index.html with the first page's data in it, and the API. */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { handleApi, hostAllowed } from "./app";
import { startAutostart, stopAutostart } from "./autostart";
import { closeData } from "./data";
import { pageResult } from "./pages";

const CLIENT = fileURLToPath(new URL("../client/", import.meta.url));

const TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/** How long index.html waits for the first page's data; later than this, the page asks for it itself. */
const FIRST_DATA_MS = 400;
const DATA_SLOT = "<!--page-data-->";

function sendFile(res: ServerResponse, pathname: string): boolean {
  const file = normalize(join(CLIENT, pathname));
  const type = TYPES[extname(file)];
  if (!type || !file.startsWith(CLIENT.endsWith(sep) ? CLIENT : CLIENT + sep)) return false;
  let body: Buffer;
  try {
    body = readFileSync(file);
  } catch {
    return false;
  }
  // Built files carry a content hash in their name.
  const cache = pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "public, max-age=3600";
  res.writeHead(200, { "content-type": type, "cache-control": cache, "content-length": body.length });
  res.end(body);
  return true;
}

async function sendPage(res: ServerResponse, url: URL): Promise<void> {
  const html = readFileSync(join(CLIENT, "index.html"), "utf8");
  const timeout = new Promise<undefined>((resolve) => setTimeout(resolve, FIRST_DATA_MS, undefined).unref());
  // A failed load is left to the page, which shows the error.
  const result = await Promise.race([pageResult(url.pathname, url.searchParams).catch(() => undefined), timeout]);
  const data = result ? `<script type="application/json" id="page-data">${JSON.stringify(result).replaceAll("<", "\\u003c")}</script>` : "";
  const body = Buffer.from(html.replace(DATA_SLOT, () => data));
  res.writeHead(result?.page === "not-found" ? 404 : 200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-length": body.length });
  res.end(body);
}

async function handle(req: IncomingMessage, res: ServerResponse, host?: string): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname.startsWith("/api/")) return handleApi(req, res, host);
  if (!hostAllowed(req.headers.host, host)) return void res.writeHead(403).end("Unknown host");
  if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405).end();
  if (sendFile(res, url.pathname)) return;
  if (extname(url.pathname) in TYPES || url.pathname.startsWith("/assets/")) return void res.writeHead(404).end("Not found");
  return sendPage(res, url);
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export interface ServerOptions {
  port: number;
  /** address to listen on; the default is this computer only (127.0.0.1 and ::1) */
  host?: string;
}

export async function startServer({ port, host }: ServerOptions): Promise<{ close(): Promise<void> }> {
  const servers: Server[] = [];
  for (const address of host ? [host] : ["127.0.0.1", "::1"]) {
    const server = createServer((req, res) => {
      handle(req, res, host).catch((err: Error) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(err.message);
      });
    });
    try {
      await listen(server, port, address);
      servers.push(server);
    } catch (err) {
      // No IPv6 on this computer: 127.0.0.1 is enough.
      if (address === "::1" && ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes((err as NodeJS.ErrnoException).code ?? "")) continue;
      for (const s of servers) s.close();
      throw err;
    }
  }
  startAutostart();
  return {
    async close() {
      stopAutostart();
      await Promise.all(
        servers.map(
          (s) =>
            new Promise<void>((resolve) => {
              s.close(() => resolve());
              s.closeAllConnections();
            }),
        ),
      );
      await closeData();
    },
  };
}
