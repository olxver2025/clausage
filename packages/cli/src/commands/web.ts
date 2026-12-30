import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CliOptions } from '../args.js';
import { c } from '../format.js';

/** The monorepo root when the CLI runs from a clone (packages/cli/dist/commands → root), else undefined. */
export function findRepoRoot(from: string = dirname(fileURLToPath(import.meta.url))): string | undefined {
  const root = resolve(from, '..', '..', '..', '..');
  const webPkg = join(root, 'apps', 'web', 'package.json');
  const rootPkg = join(root, 'package.json');
  if (!existsSync(webPkg) || !existsSync(rootPkg)) return undefined;
  try {
    const pkg = JSON.parse(readFileSync(rootPkg, 'utf8')) as { workspaces?: string[] };
    return Array.isArray(pkg.workspaces) ? root : undefined;
  } catch {
    return undefined;
  }
}

function instructions(port: number): string {
  return [
    '',
    ` ${c.bold('clausage web dashboard')}`,
    '',
    ' The dashboard ships with the source repository, not with the published CLI. From a clone run:',
    '',
    `   ${c.cyan('npm install')}`,
    `   ${c.cyan('npm run build')}       ${c.dim('# builds @clausage/core and the CLI')}`,
    `   ${c.cyan(`node packages/cli/dist/index.js web -P ${port}`)}`,
    '',
    ` Then open ${c.cyan(`http://localhost:${port}`)}. Everything stays local; no data leaves your machine`,
    ' except the LiteLLM pricing download.',
    '',
  ].join('\n');
}

const NOT_BUILT_FROM = /^\.|^node_modules$|^dist$|\.tsbuildinfo$|\.test\.tsx?$|\.md$/;

/** Newest modification time of the files under `path` that the build is made from. */
function newestMtime(path: string): number {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return 0;
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = 0;
  for (const name of readdirSync(path)) {
    if (NOT_BUILT_FROM.test(name)) continue;
    newest = Math.max(newest, newestMtime(join(path, name)));
  }
  return newest;
}

/** Build the dashboard unless its last build is newer than its source. Returns an error message on failure. */
function ensureBuilt(root: string): string | undefined {
  const web = join(root, 'apps', 'web');
  // The server is written last, so an interrupted build is not taken for a finished one.
  const built = statSync(join(web, 'dist', 'server', 'index.js'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (built && existsSync(join(web, 'dist', 'client', 'index.html')) && built >= newestMtime(web)) return undefined;
  if (!existsSync(join(root, 'node_modules', 'vite')) && !existsSync(join(web, 'node_modules', 'vite'))) {
    return `The web app's dependencies are missing. Run ${c.cyan('npm install')} in ${root} first.`;
  }
  process.stdout.write(` ${c.dim('Building the dashboard (only needed after an update)…')}\n`);
  // One command string: npm is a .cmd shim on Windows that needs a shell.
  const res = spawnSync('npm run build -w web', { cwd: root, shell: true, encoding: 'utf8' });
  if (res.status === 0) return undefined;
  return `The dashboard could not be built.\n${res.error?.message ?? `${res.stdout ?? ''}${res.stderr ?? ''}`.trim()}`;
}

interface WebServer {
  startServer(opts: { port: number; host?: string }): Promise<{ close(): Promise<void> }>;
}

export async function runWeb(opts: Pick<CliOptions, 'port' | 'host'>): Promise<number> {
  const { port, host } = opts;
  const fail = (message: string): number => {
    process.stderr.write(`${c.red('error: ')}${message}\n`);
    return 1;
  };
  const root = findRepoRoot();
  if (!root) {
    process.stdout.write(instructions(port) + '\n');
    return 0;
  }
  if (!existsSync(join(root, 'packages', 'core', 'dist', 'index.js'))) {
    return fail(`@clausage/core is not built. Run ${c.cyan('npm run build')} in ${root} first.`);
  }
  const problem = ensureBuilt(root);
  if (problem) return fail(problem);

  const { startServer } = (await import(pathToFileURL(join(root, 'apps', 'web', 'dist', 'server', 'index.js')).href)) as WebServer;
  let server: Awaited<ReturnType<WebServer['startServer']>>;
  try {
    server = await startServer({ port, host });
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    return fail(code === 'EADDRINUSE' ? `Port ${port} is already in use. Choose another with ${c.cyan('--port <n>')}.` : `Could not start the dashboard: ${message}`);
  }
  const anyAddress = !host || host === '0.0.0.0' || host === '::';
  const url = `http://${anyAddress ? 'localhost' : host.includes(':') ? `[${host}]` : host}:${port}`;
  process.stdout.write(`\n ${c.bold('clausage web')}  the dashboard is at ${c.cyan(url)}  ${c.dim('(Ctrl+C to stop)')}\n`);
  if (host) process.stdout.write(` ${c.yellow('Open to your network:')} anyone who can reach this address can see your usage and change its settings.\n`);
  process.stdout.write('\n');

  await new Promise<void>((stop) => {
    process.once('SIGINT', () => stop());
    process.once('SIGTERM', () => stop());
  });
  await server.close();
  return 0;
}
