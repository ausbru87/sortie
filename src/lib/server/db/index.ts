import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema';
import * as relations from './relations';
import { resolve } from 'node:path';

const DB_PATH = process.env.DATABASE_PATH || resolve(process.cwd(), 'data', 'sortie.db');

const sqlite = new Database(DB_PATH);
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('foreign_keys = ON');

export const db = drizzle(sqlite, { schema: { ...schema, ...relations } });
export { sqlite };
