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
    sold_count: number | null;
    stock_left: number | null;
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
        soldCount: row.sold_count,
        stockLeft: row.stock_left,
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
export function saveItems(db: DB, sourceId: number, items: ScrapedItem[]) {
  const upsertVenue = db.prepare(
    `INSERT INTO venues (name, address, lat, lng, url)
     VALUES (@name, @address, @lat, @lng, @url)
     ON CONFLICT (name) DO UPDATE SET
        address = COALESCE(excluded.address, venues.address),
        lat     = COALESCE(excluded.lat, venues.lat),
        lng     = COALESCE(excluded.lng, venues.lng),
        url     = COALESCE(excluded.url, venues.url)
     RETURNING id`,
  );

  const upsertItem = db.prepare(
    `INSERT INTO items (
        source_id, external_id, category, title, match_key, subtitle, description, url,
        image_url, provider, venue_id, price_isk, original_price_isk,
        discount_percent, tags, min_age, audience, valid_from, valid_until, sold_count, stock_left,
        version, schedule_text
     ) VALUES (
        @sourceId, @externalId, @category, @title, @matchKey, @subtitle, @description, @url,
        @imageUrl, @provider, @venueId, @priceIsk, @originalPriceIsk,
        @discountPercent, @tags, @minAge, @audience, @validFrom, @validUntil, @soldCount, @stockLeft,
        @version, @scheduleText
     )
     ON CONFLICT (source_id, external_id) DO UPDATE SET
        category           = excluded.category,
        title              = excluded.title,
        match_key          = excluded.match_key,
        subtitle           = excluded.subtitle,
        description        = excluded.description,
        url                = excluded.url,
        image_url          = excluded.image_url,
        provider           = excluded.provider,
        venue_id           = excluded.venue_id,
        price_isk          = excluded.price_isk,
        original_price_isk = excluded.original_price_isk,
        discount_percent   = excluded.discount_percent,
        tags               = excluded.tags,
        min_age            = excluded.min_age,
        audience           = excluded.audience,
        version            = excluded.version,
        schedule_text      = excluded.schedule_text,
        valid_from        = excluded.valid_from,
        valid_until        = excluded.valid_until,
        sold_count         = excluded.sold_count,
        stock_left         = excluded.stock_left,
        last_seen_at       = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     RETURNING id`,
  );

  const deleteOccurrences = db.prepare(`DELETE FROM occurrences WHERE item_id = ?`);
  const insertOccurrence = db.prepare(
    `INSERT OR IGNORE INTO occurrences (item_id, starts_at, ends_at, venue_id, url, note)
     VALUES (@itemId, @startsAt, @endsAt, @venueId, @url, @note)`,
  );

  const venueId = (name: string | null | undefined, details: VenueDetails = {}): number | null => {
    const trimmed = name?.trim();
    if (!trimmed) return null;
    const row = upsertVenue.get({
      name: trimmed,
      address: details.address ?? null,
      lat: details.lat ?? null,
      lng: details.lng ?? null,
      url: details.url ?? null,
    }) as { id: number };
    return row.id;
  };

  const saveAll = db.transaction((rows: ScrapedItem[]) => {
    for (const item of rows) {
      const ages = resolveAges(item);
      const { id: itemId } = upsertItem.get({
        sourceId,
        externalId: item.externalId,
        category: item.category,
        title: item.title,
        matchKey: matchKey(item.title),
        subtitle: item.subtitle ?? null,
        description: item.description ?? null,
        url: item.url,
        imageUrl: item.imageUrl ?? null,
        provider: item.provider ?? null,
        venueId: venueId(item.venue, item.venueDetails),
        priceIsk: item.priceIsk ?? null,
        originalPriceIsk: item.originalPriceIsk ?? null,
        discountPercent: item.discountPercent ?? null,
        tags: item.tags?.length ? item.tags.join(",") : null,
        minAge: ages.minAge,
        audience: ages.audience,
        validFrom: item.validFrom ?? null,
        validUntil: item.validUntil ?? null,
        soldCount: item.soldCount ?? null,
        stockLeft: item.stockLeft ?? null,
        version: item.version ?? null,
        scheduleText: item.scheduleText === undefined ? null : JSON.stringify(item.scheduleText),
      }) as { id: number };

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
