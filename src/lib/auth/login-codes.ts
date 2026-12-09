import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { withTransaction } from "@/lib/db";
import { sendLoginCodeEmail } from "./email";

/**
 * One-time email sign-in codes (issue #49). Server-only.
 *
 * - Requesting a code always gives the same answer whether or not an
 *   account exists (accounts are only created on a successful sign-in).
 * - Only an HMAC of each code is stored.
 * - A code is valid for CODE_TTL_MINUTES, for one sign-in, and only while
 *   it is the newest code for that email. Too many wrong guesses kill it.
 * - Requests and verifications are rate-limited per email and per IP.
 *
 * Keeping the user signed in (sessions) is #50; verifyLoginCode returns
 * the account id for that.
 */

export const CODE_TTL_MINUTES = 10;
const CODE_LENGTH = 6;
const MAX_ATTEMPTS_PER_CODE = 5;

// [max events, window in minutes]
// IP limits only apply when the IP is trustworthy (see app/login/actions.ts);
// the global limit caps how many emails the site sends in total.
const LIMITS = {
  "request:email": [5, 15],
  "request:ip": [20, 60],
  "request:global": [200, 60],
  "verify:ip": [30, 15],
} as const satisfies Record<string, readonly [number, number]>;
type LimitKind = keyof typeof LIMITS;

export type RequestResult = { ok: true } | { ok: false; reason: "invalid_email" | "rate_limited" | "send_failed" };
export type VerifyResult = { ok: true; accountId: number } | { ok: false; reason: "invalid_code" | "rate_limited" };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

function secret(): string {
  const s = process.env.LOGIN_CODE_SECRET;
  if (s) return s;
  if (process.env.NODE_ENV === "production") throw new Error("LOGIN_CODE_SECRET must be set in production");
  return "dev-only-login-code-secret";
}

function hashCode(email: string, code: string): string {
  return createHmac("sha256", secret()).update(`${email}\n${code}`).digest("hex");
}

function minutesFrom(now: Date, minutes: number): string {
  return new Date(now.getTime() + minutes * 60_000).toISOString();
}

/** Records an event and reports whether it was over the limit. */
async function hitRateLimit(client: PoolClient, kind: LimitKind, key: string, now: Date): Promise<boolean> {
  const [max, windowMin] = LIMITS[kind];
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${kind}:${key}`]);
  const result = await client.query<{ n: string }>(
    "SELECT COUNT(*) AS n FROM login_rate_events WHERE kind = $1 AND key = $2 AND created_at > $3",
    [kind, key, minutesFrom(now, -windowMin)],
  );
  if (Number(result.rows[0]?.n ?? 0) >= max) return true;
  await client.query(
    "INSERT INTO login_rate_events (kind, key, created_at) VALUES ($1, $2, $3)",
    [kind, key, now],
  );
  return false;
}

async function cleanup(client: PoolClient, now: Date): Promise<void> {
  const dayAgo = minutesFrom(now, -24 * 60);
  await client.query("DELETE FROM login_rate_events WHERE created_at < $1", [dayAgo]);
  await client.query("DELETE FROM login_codes WHERE created_at < $1", [dayAgo]);
}

export async function requestLoginCode(rawEmail: string, ip: string | null): Promise<RequestResult> {
  const email = normalizeEmail(rawEmail);
  if (!email) return { ok: false, reason: "invalid_email" };

  const now = new Date();
  const code = String(randomInt(0, 10 ** CODE_LENGTH)).padStart(CODE_LENGTH, "0");

  const limited = await withTransaction(async (client) => {
    await cleanup(client, now);
    if (
      (ip !== null && (await hitRateLimit(client, "request:ip", ip, now))) ||
      (await hitRateLimit(client, "request:email", email, now)) ||
      (await hitRateLimit(client, "request:global", "all", now))
    ) {
      return true;
    }

    await client.query(
      `UPDATE login_codes
          SET invalidated_at = $1
        WHERE email = $2 AND consumed_at IS NULL AND invalidated_at IS NULL`,
      [now, email],
    );
    await client.query(
      `INSERT INTO login_codes (email, code_hash, created_at, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [email, hashCode(email, code), now, minutesFrom(now, CODE_TTL_MINUTES)],
    );
    return false;
  });
  if (limited) return { ok: false, reason: "rate_limited" };

  try {
    await sendLoginCodeEmail(email, code, CODE_TTL_MINUTES);
  } catch (err) {
    console.error("[login] Could not send sign-in code:", err);
    return { ok: false, reason: "send_failed" };
  }
  return { ok: true };
}

export async function verifyLoginCode(
  rawEmail: string,
  rawCode: string,
  ip: string | null,
): Promise<VerifyResult> {
  const email = normalizeEmail(rawEmail);
  const code = rawCode.replace(/\s+/g, "");
  const now = new Date();

  return withTransaction(async (client) => {
    if (ip !== null && (await hitRateLimit(client, "verify:ip", ip, now))) {
      return { ok: false, reason: "rate_limited" };
    }
    if (!email || !new RegExp(`^\\d{${CODE_LENGTH}}$`).test(code)) {
      return { ok: false, reason: "invalid_code" };
    }

    const result = await client.query<{ id: number; code_hash: string; attempts: number }>(
      `SELECT id, code_hash, attempts FROM login_codes
        WHERE email = $1 AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > $2
        ORDER BY created_at DESC, id DESC
        LIMIT 1
        FOR UPDATE`,
      [email, now],
    );
    const row = result.rows[0];
    if (!row) return { ok: false, reason: "invalid_code" };

    const expected = Buffer.from(row.code_hash, "hex");
    const actual = Buffer.from(hashCode(email, code), "hex");
    if (!timingSafeEqual(expected, actual)) {
      const attempts = row.attempts + 1;
      await client.query(
        `UPDATE login_codes
            SET attempts = $1,
                invalidated_at = CASE WHEN $1 >= $2 THEN $3 ELSE invalidated_at END
          WHERE id = $4`,
        [attempts, MAX_ATTEMPTS_PER_CODE, now, row.id],
      );
      return { ok: false, reason: "invalid_code" };
    }

    const consumed = await client.query(
      `UPDATE login_codes
          SET consumed_at = $1
        WHERE id = $2 AND consumed_at IS NULL AND invalidated_at IS NULL`,
      [now, row.id],
    );
    if (consumed.rowCount !== 1) return { ok: false, reason: "invalid_code" };

    const account = await client.query<{ id: number }>(
      `INSERT INTO accounts (email, last_sign_in_at) VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET last_sign_in_at = EXCLUDED.last_sign_in_at
       RETURNING id`,
      [email, now],
    );
    return { ok: true, accountId: account.rows[0].id };
  });
}
