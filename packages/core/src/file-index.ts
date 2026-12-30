/**
 * Persistent per-file index of parsed logs: `<cache dir>/index.sqlite`.
 *
 * Agent logs are append-only and mostly finished: hundreds of megabytes that boil down to a few
 * thousand token counts. Each file's reduced form (metadata and numbers, the same data the parsers
 * always kept, never prompt or response text) is stored with the file's size and mtime, so
 *
 * - an unchanged file costs one stat;
 * - a file that grew is read from where the last read stopped, not from the start;
 * - every process (CLI, status line, MCP server, dashboard) shares the work.
 *
 * The index is only a cache. If it is missing, locked, corrupt, from another version, or node:sqlite
 * is unavailable, files are simply parsed again. `CLAUSAGE_NO_INDEX=1` turns it off.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { cacheDir } from './paths.js';
import { getSqlite } from './parsers/sqlite-util.js';
import { readJsonlFile, scanLines } from './parsers/util.js';

/** Bump to discard every stored row (row layout or a shared codec changed). */
const INDEX_VERSION = 1;
/** Bytes before the resume offset that must be unchanged for a grown file to be continued. */
const TAIL_BYTES = 2048;
/** With an offloader set (the dashboard), more unread bytes than this are indexed in a child process. */
const OFFLOAD_BYTES = 24 * 1024 * 1024;

interface Statement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}
interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

interface Row {
  path: string;
  size: number;
  mtime: number;
  ino: number;
  offset: number;
  tail: string;
  data: Uint8Array;
}

/** Where a previous read of an append-only file stopped. */
export interface ReadResult<T> {
  value: T;
  /** bytes consumed; a grown file continues here (0 = always read whole) */
  offset: number;
  /** extra state only needed to continue the file, loaded on demand */
  resume?: Uint8Array;
}

export interface IndexedReader<T> {
  /** row namespace; include a version so a changed format is never misread */
  kind: string;
  /** read the file, continuing from `prev` when given (its value may be mutated and returned) */
  read(file: string, birthMs: number, prev?: { value: T; offset: number; resume: Uint8Array | null }): ReadResult<T> | Promise<ReadResult<T>>;
  /** compact form for storage; default: the value itself (structured clone) */
  encode?(value: T): unknown;
  decode?(stored: unknown): T;
}

let current: { file: string; db: Promise<Database | null> } | undefined;

export function indexFile(): string {
  return join(cacheDir(), 'index.sqlite');
}

function removeIndex(file: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
}

async function openIndex(file: string): Promise<Database | null> {
  const sqlite = (await getSqlite()) as { DatabaseSync: new (path: string) => Database } | null;
  if (!sqlite) return null;
  const open = (): Database => {
    // Session titles and project paths are in here: owner only. Created first, so SQLite's side files match.
    closeSync(openSync(file, 'a', 0o600));
    const db = new sqlite.DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout = 2000; PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA cache_size = -1024;');
      const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
      if (version !== INDEX_VERSION) {
        db.exec(`BEGIN IMMEDIATE;
          DROP TABLE IF EXISTS files;
          CREATE TABLE files (
            kind TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, ino INTEGER NOT NULL,
            offset INTEGER NOT NULL, tail TEXT NOT NULL, data BLOB NOT NULL, resume BLOB, PRIMARY KEY (kind, path));
          PRAGMA user_version = ${INDEX_VERSION};
          COMMIT;`);
      }
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  };
  try {
    mkdirSync(cacheDir(), { recursive: true });
    return open();
  } catch (err) {
    // SQLITE_CORRUPT (11) / SQLITE_NOTADB (26): start over. Anything else (locked, read-only): do without.
    const code = (err as { errcode?: number }).errcode;
    if (code !== 11 && code !== 26) return null;
    try {
      removeIndex(file);
      return open();
    } catch {
      return null;
    }
  }
}

function getIndex(): Promise<Database | null> {
  if (process.env.CLAUSAGE_NO_INDEX) return Promise.resolve(null);
  const file = indexFile();
  if (current?.file !== file) {
    const old = current;
    void old?.db.then((db) => db?.close()).catch(() => {});
    current = { file, db: openIndex(file) };
  }
  return current.db;
}

/** Close the index (it is reopened on the next load). */
export async function closeIndex(): Promise<void> {
  const open = current;
  current = undefined;
  (await open?.db)?.close();
}

let offloader: (() => Promise<void>) | undefined;

/**
 * For long-running hosts: index large unread logs through `run` (a child process that loads every
 * tool and exits) instead of in this process, whose memory would keep the peak of that work.
 */
export function setIndexOffloader(run: (() => Promise<void>) | undefined): void {
  offloader = run;
}

function tailHash(file: string, offset: number): string {
  if (offset <= 0) return '';
  const start = Math.max(0, offset - TAIL_BYTES);
  const buf = Buffer.allocUnsafe(offset - start);
  const fd = openSync(file, 'r');
  try {
    let n = 0;
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, start + n);
      if (!got) return '';
      n += got;
    }
  } finally {
    closeSync(fd);
  }
  return createHash('sha1').update(buf).digest('base64');
}

function decodeRow<T>(reader: IndexedReader<T>, data: Uint8Array): T {
  const stored: unknown = deserialize(data);
  return reader.decode ? reader.decode(stored) : (stored as T);
}

/**
 * The reduced form of every file, in order; null (after `onError`) for files that can't be read.
 * Values are fresh objects the caller may mutate.
 */
export async function readIndexed<T>(files: readonly string[], reader: IndexedReader<T>, onError: (file: string, err: Error) => void): Promise<Array<T | null>> {
  if (!files.length) return [];
  let index = await getIndex();
  const stats = files.map((f) => statSync(f, { throwIfNoEntry: false }));

  const lookup = (): Map<string, Row> => {
    const rows = new Map<string, Row>();
    if (!index) return rows;
    try {
      const wanted = new Set(files);
      const sql = 'SELECT path, size, mtime, ino, offset, tail, data FROM files WHERE kind = ?';
      const found =
        files.length > 8
          ? index.prepare(sql).all(reader.kind)
          : files.flatMap((f) => index!.prepare(`${sql} AND path = ?`).all(reader.kind, f));
      for (const r of found as Row[]) if (wanted.has(r.path)) rows.set(r.path, r);
    } catch {
      index = null;
    }
    return rows;
  };
  const isFresh = (row: Row | undefined, i: number) => !!row && row.size === stats[i]!.size && row.mtime === stats[i]!.mtimeMs;

  let rows = lookup();
  if (offloader && index) {
    let unread = 0;
    files.forEach((f, i) => {
      const st = stats[i];
      const row = rows.get(f);
      if (st && !isFresh(row, i)) unread += row && row.offset <= st.size ? st.size - row.offset : st.size;
    });
    if (unread > OFFLOAD_BYTES) {
      await offloader();
      rows = lookup();
    }
  }

  const out: Array<T | null> = [];
  const puts: Array<{ file: string; size: number; mtime: number; ino: number; res: ReadResult<unknown>; data: Uint8Array }> = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const st = stats[i];
    if (!st) {
      out.push(null); // gone since the directory was listed
      continue;
    }
    const row = rows.get(file);
    rows.delete(file); // let the blob go once it has been used
    if (isFresh(row, i)) {
      try {
        out.push(decodeRow(reader, row!.data));
        continue;
      } catch {
        // written by a newer Node, or damaged: read the file again
      }
    }
    try {
      let prev: { value: T; offset: number; resume: Uint8Array | null } | undefined;
      if (index && row && row.offset > 0 && row.ino === st.ino && st.size >= row.offset && st.size > row.size && tailHash(file, row.offset) === row.tail) {
        try {
          const extra = index.prepare('SELECT resume FROM files WHERE kind = ? AND path = ? AND offset = ?').get(reader.kind, file, row.offset) as
            | { resume: Uint8Array | null }
            | undefined;
          if (extra) prev = { value: decodeRow(reader, row.data), offset: row.offset, resume: extra.resume };
        } catch {
          prev = undefined;
        }
      }
      const res = await reader.read(file, st.birthtimeMs || 0, prev);
      if (index) {
        // Encoded now: the caller may mutate the value it gets back.
        const data = serialize(reader.encode ? reader.encode(res.value) : res.value);
        puts.push({ file, size: st.size, mtime: st.mtimeMs, ino: st.ino, res, data });
      }
      out.push(res.value);
    } catch (err) {
      onError(file, err as Error);
      out.push(null);
    }
  }
  if (index) store(index, reader.kind, puts, files);
  return out;
}

/** kinds whose deleted files have been looked for in this process */
const pruned = new Set<string>();

function store(db: Database, kind: string, puts: Array<{ file: string; size: number; mtime: number; ino: number; res: ReadResult<unknown>; data: Uint8Array }>, live: readonly string[]): void {
  try {
    // Rows of deleted files are dropped (checked once per run); files merely outside this load (another --path) stay.
    const gone: string[] = [];
    if (puts.length && !pruned.has(kind)) {
      pruned.add(kind);
      const known = new Set(live);
      for (const { path } of db.prepare('SELECT path FROM files WHERE kind = ?').all(kind) as Array<{ path: string }>) {
        if (!known.has(path) && !existsSync(path)) gone.push(path);
      }
    }
    if (!puts.length && !gone.length) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      const put = db.prepare('INSERT OR REPLACE INTO files (kind, path, size, mtime, ino, offset, tail, data, resume) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const p of puts) put.run(kind, p.file, p.size, p.mtime, p.ino, p.res.offset, tailHash(p.file, p.res.offset), p.data, p.res.resume ?? null);
      const del = db.prepare('DELETE FROM files WHERE kind = ? AND path = ?');
      for (const f of gone) del.run(kind, f);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } catch {
    // busy, full disk, read-only cache: the next load tries again
  }
}

/** Index one whole-file parse (JSON documents, formats that can't be continued). */
export async function readIndexedFile<T>(kind: string, file: string, read: () => T | Promise<T>): Promise<T> {
  let failure: Error | undefined;
  // boxed: null is a valid result (a file with nothing in it)
  const [box] = await readIndexed<{ value: T }>([file], { kind, read: async () => ({ value: { value: await read() }, offset: 0 }) }, (_f, err) => {
    failure = err;
  });
  if (failure) throw failure;
  return box ? box.value : read();
}

/**
 * readJsonlFile through the index: `map` reduces each record on its own (undefined leaves it out), so
 * a grown file only needs its new lines mapped. `.zst` files are read whole.
 */
export async function readJsonlIndexed<T>(kind: string, file: string, map: (value: unknown) => T | undefined): Promise<T[]> {
  const reader: IndexedReader<T[]> = {
    kind,
    read: async (f, _birth, prev) => {
      if (f.toLowerCase().endsWith('.zst')) return { value: (await readJsonlFile(f, map)) as T[], offset: 0 };
      const value = prev?.value ?? [];
      const offset = scanLines(f, prev?.offset ?? 0, (line) => {
        const v = map(line());
        if (v !== undefined) value.push(v);
      });
      return { value, offset };
    },
  };
  let failure: Error | undefined;
  const [value] = await readIndexed([file], reader, (_f, err) => {
    failure = err;
  });
  if (failure) throw failure;
  return value ?? [];
}
