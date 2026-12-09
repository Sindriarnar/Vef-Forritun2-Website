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

export async function withTransaction<Result>(
  operation: (client: PoolClient) => Promise<Result>,
): Promise<Result> {
  await ensureSchema();
  const client = await getDb().connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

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
