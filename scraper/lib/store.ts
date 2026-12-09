import type { PoolClient } from "pg";
import type { Audience, Category, PreviousItems, ScrapedItem, Source, VenueDetails } from "../types";
import { query, withTransaction } from "../../src/lib/db";
import { resolveAges } from "./ages";
import { matchKey } from "./text";

/** Inserts the source if it is new and returns its id. */
export async function ensureSource(source: Source): Promise<number> {
  const result = await query<{ id: number }>(
    `INSERT INTO sources (slug, name, base_url)
     VALUES ($1, $2, $3)
     ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, base_url = EXCLUDED.base_url
     RETURNING id`,
    [source.slug, source.name, source.baseUrl],
  );
  return result.rows[0].id;
}

export async function startRun(sourceId: number): Promise<number> {
  const result = await query<{ id: number }>(
    `INSERT INTO scrape_runs (source_id) VALUES ($1) RETURNING id`,
    [sourceId],
  );
  return result.rows[0].id;
}

export async function finishRun(
  runId: number,
  outcome: { status: "ok" | "failed"; itemsFound: number; error?: string },
): Promise<void> {
  await query(
    `UPDATE scrape_runs
        SET finished_at = now(),
            status = $1,
            items_found = $2,
            error = $3
      WHERE id = $4`,
    [outcome.status, outcome.itemsFound, outcome.error ?? null, runId],
  );
}

/**
 * The items a source saved in earlier runs, by externalId (see
 * PreviousItems). Occurrences aren't included; recurring sources may
 * retain the source text needed to regenerate upcoming dates.
 */
export async function loadPrevious(sourceId: number): Promise<PreviousItems> {
  const result = await query<{
    external_id: string;
    category: Category;
    title: string;
    url: string;
    subtitle: string | null;
    description: string | null;
    image_url: string | null;
    provider: string | null;
    price_isk: number | null;
    original_price_isk: number | null;
    discount_percent: number | null;
    tags: string | null;
    min_age: number | null;
    audience: Audience | null;
    valid_from: string | null;
    valid_until: string | null;
    version: string | null;
    schedule_text: string | null;
    venue_name: string | null;
    address: string | null;
    lat: number | null;
    lng: number | null;
    venue_url: string | null;
  }>(
    `SELECT i.*, v.name AS venue_name, v.address, v.lat, v.lng, v.url AS venue_url
       FROM items i
       LEFT JOIN venues v ON v.id = i.venue_id
      WHERE i.source_id = $1`,
    [sourceId],
  );

  return new Map(
    result.rows.map((row) => [
      row.external_id,
      {
        externalId: row.external_id,
        category: row.category,
        title: row.title,
        url: row.url,
        subtitle: row.subtitle,
        description: row.description,
        imageUrl: row.image_url,
        provider: row.provider,
        venue: row.venue_name,
        venueDetails: { address: row.address, lat: row.lat, lng: row.lng, url: row.venue_url },
        priceIsk: row.price_isk,
        originalPriceIsk: row.original_price_isk,
        discountPercent: row.discount_percent,
        tags: row.tags ? row.tags.split(",") : [],
        minAge: row.min_age,
        audience: row.audience,
        validFrom: row.valid_from,
        validUntil: row.valid_until,
        version: row.version,
        scheduleText: parseScheduleText(row.schedule_text),
      },
    ]),
  );
}

function parseScheduleText(value: string | null): string[] | undefined {
  if (!value || value === "undefined") return undefined;

  try {
    const parsed: unknown = JSON.parse(value);

    if (!Array.isArray(parsed) || !parsed.every((line) => typeof line === "string")) {
      return undefined;
    }

    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Saves scraped items in a single transaction:
 *  - items are upserted on (source_id, external_id), so re-running the
 *    scraper updates existing rows and bumps last_seen_at
 *  - provided occurrences replace the saved ones; omitted occurrences are preserved
 *  - venues are created on first sight; known details (address,
 *    coordinates) are filled in but never overwritten with NULL
 */
export async function saveItems(sourceId: number, items: ScrapedItem[]): Promise<void> {
  await withTransaction(async (client) => {
    for (const item of items) {
      const ages = resolveAges(item);
      const venueId = await upsertVenue(client, item.venue, item.venueDetails);
      const upsertedItem = await client.query<{ id: number }>(
        `INSERT INTO items (
            source_id, external_id, category, title, match_key, subtitle, description, url,
            image_url, provider, venue_id, price_isk, original_price_isk,
            discount_percent, tags, min_age, audience, valid_from, valid_until, version, schedule_text
         ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
            $16, $17, $18, $19, $20, $21
         )
         ON CONFLICT (source_id, external_id) DO UPDATE SET
            category = EXCLUDED.category,
            title = EXCLUDED.title,
            match_key = EXCLUDED.match_key,
            subtitle = EXCLUDED.subtitle,
            description = EXCLUDED.description,
            url = EXCLUDED.url,
            image_url = EXCLUDED.image_url,
            provider = EXCLUDED.provider,
            venue_id = EXCLUDED.venue_id,
            price_isk = EXCLUDED.price_isk,
            original_price_isk = EXCLUDED.original_price_isk,
            discount_percent = EXCLUDED.discount_percent,
            tags = EXCLUDED.tags,
            min_age = EXCLUDED.min_age,
            audience = EXCLUDED.audience,
            version = EXCLUDED.version,
            schedule_text = EXCLUDED.schedule_text,
            valid_from = EXCLUDED.valid_from,
            valid_until = EXCLUDED.valid_until,
            last_seen_at = now()
         RETURNING id`,
        [
          sourceId,
          item.externalId,
          item.category,
          item.title,
          matchKey(item.title),
          item.subtitle ?? null,
          item.description ?? null,
          item.url,
          item.imageUrl ?? null,
          item.provider ?? null,
          venueId,
          item.priceIsk ?? null,
          item.originalPriceIsk ?? null,
          item.discountPercent ?? null,
          item.tags?.length ? item.tags.join(",") : null,
          ages.minAge,
          ages.audience,
          item.validFrom ?? null,
          item.validUntil ?? null,
          item.version ?? null,
          item.scheduleText === undefined ? null : JSON.stringify(item.scheduleText),
        ],
      );
      const itemId = upsertedItem.rows[0].id;

      if (item.occurrences !== undefined) {
        await client.query(`DELETE FROM occurrences WHERE item_id = $1`, [itemId]);
        for (const occurrence of item.occurrences) {
          const occurrenceVenueId = await upsertVenue(client, occurrence.venue, occurrence.venueDetails);
          await client.query(
            `INSERT INTO occurrences (item_id, starts_at, ends_at, venue_id, url, note)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (item_id, starts_at, venue_id) DO NOTHING`,
            [
              itemId,
              occurrence.startsAt,
              occurrence.endsAt ?? null,
              occurrenceVenueId,
              occurrence.url ?? null,
              occurrence.note ?? null,
            ],
          );
        }
      }
    }
  });
}

async function upsertVenue(
  client: PoolClient,
  name: string | null | undefined,
  details: VenueDetails = {},
): Promise<number | null> {
  const trimmed = name?.trim();
  if (!trimmed) return null;
  const result = await client.query<{ id: number }>(
    `INSERT INTO venues (name, address, lat, lng, url)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (name) DO UPDATE SET
       address = COALESCE(EXCLUDED.address, venues.address),
       lat = COALESCE(EXCLUDED.lat, venues.lat),
       lng = COALESCE(EXCLUDED.lng, venues.lng),
       url = COALESCE(EXCLUDED.url, venues.url)
     RETURNING id`,
    [trimmed, details.address ?? null, details.lat ?? null, details.lng ?? null, details.url ?? null],
  );
  return result.rows[0].id;
}
