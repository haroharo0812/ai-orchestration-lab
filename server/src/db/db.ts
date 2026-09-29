import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../util/logger.ts';

const log = createLogger('db');
const here = dirname(fileURLToPath(import.meta.url));

export type Row = Record<string, unknown>;

let instance: DatabaseSync | null = null;
let currentPath = '';

export function openDb(path?: string): DatabaseSync {
  if (instance) return instance;
  const target = path ?? process.env.DB_PATH ?? resolve(here, '../../../data/lab.db');
  if (target !== ':memory:') mkdirSync(dirname(target), { recursive: true });
  const db = new DatabaseSync(target);
  db.exec(readFileSync(join(here, 'schema.sql'), 'utf8'));
  instance = db;
  currentPath = target;
  log.info('データベースを開きました', { path: target });
  return db;
}

export function db(): DatabaseSync {
  return instance ?? openDb();
}

export function dbPath(): string {
  return currentPath;
}

export function closeDb(): void {
  if (instance) {
    instance.close();
    instance = null;
    currentPath = '';
  }
}

/** SELECT 複数行 */
export function all<T = Row>(sql: string, ...params: unknown[]): T[] {
  return db().prepare(sql).all(...(params as never[])) as T[];
}

/** SELECT 1 行 */
export function one<T = Row>(sql: string, ...params: unknown[]): T | undefined {
  return db().prepare(sql).get(...(params as never[])) as T | undefined;
}

/** INSERT / UPDATE / DELETE */
export function run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number } {
  const r = db().prepare(sql).run(...(params as never[]));
  return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
}

export function tx<T>(fn: () => T): T {
  const d = db();
  d.exec('BEGIN');
  try {
    const out = fn();
    d.exec('COMMIT');
    return out;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

export function toJson(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  try {
    return JSON.stringify(v);
  } catch {
    return JSON.stringify({ _unserializable: String(v) });
  }
}

export function fromJson<T = unknown>(v: unknown, fallback: T): T {
  if (typeof v !== 'string' || v === '') return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}
