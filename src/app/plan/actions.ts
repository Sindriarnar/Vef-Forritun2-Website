"use server";

import { getAccount } from "@/lib/auth/session";
import { query, toIso } from "@/lib/db";
import type { FeedItem } from "@/lib/feed-types";

type Plan = Record<string, FeedItem>;

// Plenty for hundreds of items; stops someone filling the database.
const MAX_PLAN_CHARS = 500_000;

/** The signed-in account and its saved plan (null if none saved yet), or null when signed out. */
export async function loadPlanAction(): Promise<{ accountId: number; plan: Plan | null } | null> {
  const account = await getAccount();
  if (!account) return null;
  const result = await query<{ plan_json: string }>(
    "SELECT plan_json FROM account_plans WHERE account_id = $1",
    [account.id],
  );
  const row = result.rows[0];
  return { accountId: account.id, plan: row ? (JSON.parse(row.plan_json) as Plan) : null };
}

/** Saves the plan to the signed-in account. Does nothing when signed out. */
export async function savePlanAction(plan: Plan): Promise<void> {
  const account = await getAccount();
  if (!account) return;
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return;
  const json = JSON.stringify(plan);
  if (json.length > MAX_PLAN_CHARS) return;
  await query(
    `INSERT INTO account_plans (account_id, plan_json, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (account_id) DO UPDATE
       SET plan_json = EXCLUDED.plan_json, updated_at = EXCLUDED.updated_at`,
    [account.id, json, toIso(new Date())],
  );
}
