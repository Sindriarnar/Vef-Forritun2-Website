import fs from "node:fs";
import path from "node:path";
import { Pool, types, type PoolClient, type QueryResult, type QueryResultRow } from "pg";

type GlobalWithDb = typeof globalThis & {
  __hvadPgPool?: Pool;
  __hvadPgSchema?: Promise<void>;
};

const globalForDb = globalThis as GlobalWithDb;

types.setTypeParser(1184, (value) => toIso(new Date(value)));

export function getDb(): Pool {
  if (!globalForDb.__hvadPgPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL must be set to connect to the Supabase PostgreSQL database");
    }
    globalForDb.__hvadPgPool = new Pool({ connectionString });
  }
  return globalForDb.__hvadPgPool;
}

/** Creates the schema once per process before the app or scraper queries it. */
export async function ensureSchema(): Promise<void> {
  if (!globalForDb.__hvadPgSchema) {
    const schemaPath = path.join(process.cwd(), "db", "schema.postgres.sql");
    const schema = fs.readFileSync(schemaPath, "utf8");
    globalForDb.__hvadPgSchema = getDb()
      .query(schema)
      .then(() => undefined)
      .catch((error: unknown) => {
        delete globalForDb.__hvadPgSchema;
        throw error;
      });
  }
  await globalForDb.__hvadPgSchema;
}

export async function query<Row extends QueryResultRow = QueryResultRow>(
  text: string,
  values: readonly unknown[] = [],
): Promise<QueryResult<Row>> {
  await ensureSchema();
  return getDb().query<Row>(text, [...values]);
}

/**
 * Columns added to db/schema.sql after the first version. CREATE TABLE IF
 * NOT EXISTS skips tables that already exist, so databases created before
 * get them here (before the views that use them are re-created).
 */
const ADDED_COLUMNS: { table: string; column: string; definition: string }[] = [
  { table: "items", column: "min_age", definition: "INTEGER" },
  { table: "items", column: "audience", definition: "TEXT CHECK (audience IN ('born', 'fjolskylda'))" },
  { table: "items", column: "version", definition: "TEXT" },
  { table: "items", column: "sold_count", definition: "INTEGER" },
  { table: "items", column: "stock_left", definition: "INTEGER" },
	{ table: "items", column: "schedule_text", definition: "TEXT" },
  { table: "accounts", column: "display_name", definition: "TEXT" },
];

export async function closeDb(): Promise<void> {
  const pool = globalForDb.__hvadPgPool;
  if (pool) {
    await pool.end();
    delete globalForDb.__hvadPgPool;
    delete globalForDb.__hvadPgSchema;
  }
}

/** ISO-8601 UTC without milliseconds, the format used in every table. */
export function toIso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}
