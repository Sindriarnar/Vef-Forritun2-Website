import { connection } from "next/server";
import { query } from "./db";
import type { Audience } from "./feed-types";
import { altTitleKeys } from "./match";

/**
 * Read-only queries the website uses. They go through the SQL views in
 * db/schema.postgres.sql (v_upcoming, v_open_soon, v_active_deals,
 * v_current_items).
 *
 * `connection()` makes these queries run on every request instead of
 * baking the result into a build, so the site shows the latest scrape.
 */

/** Who an item suits (items.min_age / items.audience, used by the age filter). */
interface AgeColumns {
  min_age: number | null;
  audience: Audience | null;
}

export interface DealRow extends AgeColumns {
  item_id: number;
  category: "food_deal" | "activity_deal";
  title: string;
  provider: string | null;
  url: string;
  image_url: string | null;
  price_isk: number | null;
  original_price_isk: number | null;
  discount_percent: number | null;
  tags: string | null; // comma separated; OTHER_DEAL_TAG marks product deals
  valid_until: string | null;
  sold_count: number | null;
  stock_left: number | null;
  source_name: string;
}

export interface ShowtimeRow {
  startsAt: string;
  venue: string | null;
  url: string;
  note: string | null;
}

export interface Movie extends AgeColumns {
  key: string; // match_key, or the item id if missing
  title: string;
  subtitle: string | null;
  image_url: string | null;
  item_url: string;
  source_name: string;
  showtimes: ShowtimeRow[];
}

/** The movies showing on one day ("2026-11-12"). */
export interface MovieDay {
  day: string;
  movies: Movie[];
}

export interface EventRow extends AgeColumns {
  item_id: number;
  title: string;
  image_url: string | null;
  item_url: string;
  occurrence_url: string | null;
  venue_name: string | null;
  next_start: string; // the current start if ongoing, otherwise the next start
  date_count: number; // how many days the event is on
  price_isk: number | null;
  tags: string | null;
  subtitle: string | null;
  description: string | null;
  source_name: string;
  lat: number | null; // the venue of this row's date, when we know where it is
  lng: number | null;
  is_live: 0 | 1;
  // Only from getEventDays (one row per event per day):
  times_that_day?: number;
  day_number?: number; // 1 = the event's first day in the list
  performance_times: string | null; // comma-separated distinct times for next_start's day
}

export interface OpenPlace extends AgeColumns {
  item_id: number;
  category: "pool" | "happy_hour" | "activity";
  title: string;
  subtitle: string | null;
  description: string | null;
  provider: string | null;
  url: string;
  image_url: string | null;
  price_isk: number | null;
  tags: string | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  source_name: string;
  starts_at: string; // the current time slot, or the next one (today or tomorrow)
  ends_at: string;
  is_open_now: 0 | 1;
  is_tomorrow: 0 | 1;
}

export interface IdeaRow extends AgeColumns {
  item_id: number;
  external_id: string;
  title: string;
  description: string | null;
  url: string;
  tags: string | null;
}

/** One thing at one place, for the map (src/lib/map.ts groups them by place). */
export interface MapRow extends AgeColumns {
  venue_id: number;
  venue_name: string;
  address: string | null;
  lat: number | null; // null: we don't know where the place is (only pools are listed then)
  lng: number | null;
  item_id: number;
  category: string;
  match_key: string | null;
  title: string;
  subtitle: string | null;
  description: string | null;
  url: string;
  image_url: string | null;
  tags: string | null;
  provider: string | null;
  price_isk: number | null;
  original_price_isk: number | null;
  discount_percent: number | null;
  source_name: string;
  next_start: string | null; // events and movies: the next date at this place
}

/** Every active deal: no LIMIT, so the feed shows each one the scrapers found. */
export async function getActiveDeals(): Promise<DealRow[]> {
  await connection();
  return getDb()
    .prepare(
      `SELECT item_id, category, title, provider, url, image_url,
              price_isk, original_price_isk, discount_percent, tags, valid_until, sold_count, stock_left, source_name, min_age, audience
         FROM v_active_deals`,
    )
    .all() as DealRow[];
}

interface ShowtimeQueryRow extends AgeColumns {
  item_id: number;
  match_key: string | null;
  title: string;
  subtitle: string | null;
  image_url: string | null;
  item_url: string;
  source_name: string;
  starts_at: string;
  venue_name: string | null;
  url: string;
  note: string | null;
}

/**
 * Movies with showtimes left today and on the next `daysAhead` days (by
 * default just tomorrow, so there is something to show late in the
 * evening). Days without showtimes are left out.
 *
 * Movies are merged across sources: the same film from kvikmyndir.is,
 * Bíó Paradís and Smárabíó (same `match_key`) becomes one entry, and a
 * showtime listed by two sources (same time + cinema) is kept once,
 * preferring the cinema's own site (better ticket link/notes).
 */
export async function getMovieDays(daysAhead = 1): Promise<MovieDay[]> {
  await connection();
  const result = await query<ShowtimeQueryRow>(
    `SELECT item_id, match_key, title, subtitle, image_url, item_url, source_name,
            starts_at, venue_name, url, note, min_age, audience
       FROM v_upcoming
      WHERE category = 'movie'
        AND starts_at::date <= CURRENT_DATE + $1::integer`,
    [daysAhead],
  );
  const rows = result.rows;

  // Every current movie's key with its age rating (the strictest one, if
  // sources disagree). Bíó Paradís has no ratings, so its films get the
  // rating kvikmyndir.is gives the same film, even on a day when only
  // Bíó Paradís has showtimes for it.
  const ratingRows = await query<AgeColumns & { match_key: string }>(
    `SELECT match_key, MAX(min_age) AS min_age, MAX(audience) AS audience
       FROM v_current_items
      WHERE category = 'movie' AND match_key IS NOT NULL
      GROUP BY match_key`,
  );
  const ratings = new Map(ratingRows.rows.map((r) => [r.match_key, r]));

  const byDay = new Map<string, ShowtimeQueryRow[]>();
  for (const row of rows) {
    const day = row.starts_at.slice(0, 10);
    byDay.set(day, [...(byDay.get(day) ?? []), row]);
  }
  return [...byDay.keys()].sort().map((day) => ({ day, movies: mergeMovies(byDay.get(day)!, ratings) }));
}

function mergeMovies(rows: ShowtimeQueryRow[], ratings: Map<string, AgeColumns>): Movie[] {
  // Lower number = preferred: kvikmyndir.is wins duplicate showtimes.
  const showtimeRank = (source: string) => (source === "Kvikmyndir.is" ? 0 : 1);
  const infoRank = (source: string) => (source === "Kvikmyndir.is" ? 0 : 1);
  rows.sort((a, b) => showtimeRank(a.source_name) - showtimeRank(b.source_name));

  const movies = new Map<string, Movie>();
  const infoSource = new Map<string, number>();
  const seenShowtimes = new Set<string>();

  for (const row of rows) {
    const key = movieKey(row, ratings);
    const info = {
      key,
      title: row.title,
      subtitle: row.subtitle,
      image_url: row.image_url,
      item_url: row.item_url,
      source_name: row.source_name,
    };
    let movie = movies.get(key);
    if (!movie) {
      const rating = ratings.get(key) ?? row;
      const own = (row.match_key ? ratings.get(row.match_key) : null) ?? row;
      const minAge = Math.max(rating.min_age ?? 0, own.min_age ?? 0) || null;
      // "Bönnuð innan 12 ára" or stricter is never a family film.
      const audience = minAge !== null && minAge >= 12 ? null : (rating.audience ?? own.audience);
      movie = { ...info, min_age: minAge, audience, showtimes: [] };
      movies.set(key, movie);
      infoSource.set(key, infoRank(row.source_name));
    } else if (infoRank(row.source_name) < infoSource.get(key)!) {
      Object.assign(movie, info);
      infoSource.set(key, infoRank(row.source_name));
    }
    movie.image_url ??= row.image_url;
    movie.subtitle ??= row.subtitle;

    const showtimeKey = `${key}|${row.starts_at}|${venueKey(row.venue_name)}`;
    if (seenShowtimes.has(showtimeKey)) continue;
    seenShowtimes.add(showtimeKey);
    movie.showtimes.push({ startsAt: row.starts_at, venue: row.venue_name, url: row.url, note: row.note });
  }

  for (const movie of movies.values()) {
    movie.showtimes.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  }
  return [...movies.values()].sort(
    (a, b) => b.showtimes.length - a.showtimes.length || a.title.localeCompare(b.title, "is"),
  );
}

/**
 * The key movies are merged on: the row's match_key, except that a title
 * with a second title in brackets joins the movie another source lists
 * under one of the two: "Fjörður (Fjord)" (Bíó Paradís) is "Fjord"
 * (kvikmyndir.is).
 */
function movieKey(row: ShowtimeQueryRow, known: Map<string, unknown>): string {
  if (!row.match_key) return `item-${row.item_id}`;
  return altTitleKeys(row.title).find((key) => key !== row.match_key && known.has(key)) ?? row.match_key;
}

/** Normalize cinema names so source-specific variants collide correctly. */
function venueKey(name: string | null): string {
  if (!name) return "";
  const normalised = name
    .toLowerCase()
    .replace(/ð/g, "d")
    .replace(/þ/g, "th")
    .replace(/æ/g, "ae")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

  if (/^(smarabio|sambioin smarabio)$/.test(normalised)) return "smarabio";
  return normalised;
}

/** Upcoming events and currently ongoing events, one row per event (for the front page). */
export async function getUpcomingEvents({ limit = 60, withinDays = 60 } = {}): Promise<EventRow[]> {
  await connection();
  const result = await query<EventRow>(
    `WITH in_range AS (
       SELECT *
         FROM v_upcoming
        WHERE category = 'event'
          AND starts_at < now() + ($1::double precision * interval '1 day')
     ),
     counts AS (
       SELECT item_id, COUNT(DISTINCT starts_at::date)::integer AS date_count,
              MAX(is_live)::integer AS is_live
         FROM in_range
        GROUP BY item_id
     ),
     first_rows AS (
       SELECT DISTINCT ON (item_id)
              item_id, title, image_url, item_url, venue_name, price_isk, tags, subtitle,
              description, source_name, min_age, audience, lat, lng, starts_at AS next_start
         FROM in_range
        ORDER BY item_id, starts_at, occurrence_id
     )
     SELECT first_rows.*, counts.date_count, counts.is_live,
            (SELECT u.url
               FROM v_upcoming u
              WHERE u.item_id = first_rows.item_id
                AND u.starts_at = first_rows.next_start
              ORDER BY u.occurrence_id
              LIMIT 1) AS occurrence_url
       FROM first_rows
       JOIN counts USING (item_id)
      ORDER BY next_start
      LIMIT $2`,
    [withinDays, limit],
  );
  return result.rows;
}

/**
 * Events for the events page, one row per event per day it appears on.
 * Includes ongoing events; a show that runs for weeks stays listed on
 * every day (and "what's on the 21st?" finds it). No LIMIT: every day in
 * the period is complete.
 */
export async function getEventDays({ withinDays = 60 } = {}): Promise<EventRow[]> {
  await connection();
  const result = await query<EventRow>(
    `WITH in_range AS (
       SELECT *
         FROM v_upcoming
        WHERE category = 'event'
          AND starts_at < now() + ($1::double precision * interval '1 day')
     ),
     day_counts AS (
       SELECT item_id, starts_at::date AS event_day, COUNT(*)::integer AS times_that_day
         FROM in_range
        GROUP BY item_id, starts_at::date
     ),
     daily AS (
       SELECT DISTINCT ON (item_id, starts_at::date)
              item_id, title, image_url, item_url, venue_name, price_isk, tags, subtitle,
              description, source_name, min_age, audience, lat, lng,
              starts_at AS next_start, starts_at::date AS event_day, is_live
         FROM in_range
        ORDER BY item_id, starts_at::date, starts_at, occurrence_id
     ),
     daily_with_counts AS (
       SELECT daily.*, day_counts.times_that_day
         FROM daily
         JOIN day_counts USING (item_id, event_day)
     )
     SELECT daily_with_counts.*,
            (SELECT u.url
               FROM v_upcoming u
              WHERE u.item_id = daily_with_counts.item_id
                AND u.starts_at::date = daily_with_counts.event_day
              ORDER BY u.starts_at, u.occurrence_id
              LIMIT 1) AS occurrence_url,
            COUNT(*) OVER (PARTITION BY item_id)::integer AS date_count,
            ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY next_start)::integer AS day_number
       FROM daily_with_counts
      ORDER BY next_start, title`,
    [withinDays],
  );
  return result.rows;
}

/**
 * Pools / happy hours / activities with their current or next time slot:
 * open now first, then opening later today, then opening tomorrow.
 */
export async function getOpenSoon(categories: OpenPlace["category"][]): Promise<OpenPlace[]> {
  await connection();
  const result = await query<OpenPlace>(
    `WITH first_slots AS (
       SELECT DISTINCT ON (o.item_id)
              o.item_id, o.category, o.title, o.subtitle, o.description, o.provider, o.url,
              o.image_url, i.price_isk, i.tags, i.min_age, i.audience, o.address, o.lat, o.lng,
              s.name AS source_name, o.starts_at, o.ends_at, o.is_open_now, o.is_tomorrow
         FROM v_open_soon o
         JOIN items i ON i.id = o.item_id
         JOIN sources s ON s.id = i.source_id
        WHERE o.category = ANY($1::text[])
        ORDER BY o.item_id, o.starts_at, o.ends_at
     )
     SELECT *
       FROM first_slots
      ORDER BY is_open_now DESC, starts_at, title`,
    [categories],
  );
  return result.rows;
}

/**
 * Pools / happy hours / activities on the coming days (tomorrow up to
 * `daysAhead` days from now): one row per place per day it is open, with
 * that day's first time slot. For the front page's day picker.
 */
export async function getPlaceDays(categories: OpenPlace["category"][], daysAhead: number): Promise<OpenPlace[]> {
  await connection();
  const result = await query<OpenPlace>(
    `SELECT *
       FROM (
         SELECT DISTINCT ON (i.id, o.starts_at::date)
                o.item_id, i.category, i.title, i.subtitle, i.description, i.provider, i.url,
                i.image_url, i.price_isk, i.tags, i.min_age, i.audience, v.address, v.lat, v.lng,
                s.name AS source_name, o.starts_at, o.ends_at, 0 AS is_open_now, 0 AS is_tomorrow
           FROM occurrences o
           JOIN v_current_items i ON i.id = o.item_id
           JOIN sources s ON s.id = i.source_id
           LEFT JOIN venues v ON v.id = COALESCE(o.venue_id, i.venue_id)
          WHERE i.category = ANY($1::text[])
            AND o.starts_at::date > CURRENT_DATE
            AND o.starts_at::date <= CURRENT_DATE + $2::integer
          ORDER BY i.id, o.starts_at::date, o.starts_at
       ) place_days
      ORDER BY starts_at, title`,
    [categories, daysAhead],
  );
  return result.rows;
}

/** Our own ideas (scraper/content/ideas.ts) that are in season. */
export async function getIdeas(): Promise<IdeaRow[]> {
  await connection();
  const result = await query<IdeaRow>(
    `SELECT id AS item_id, external_id, title, description, url, tags, min_age, audience
       FROM v_current_items
      WHERE category = 'idea'`,
  );
  return result.rows;
}

/**
 * Everything current that can be shown on the map, one row per thing
 * per place:
 *  - events and movies: at each venue where they have an upcoming date
 *    (an event on tour is at several places)
 *  - pools, happy hours, activities, deals: at their own venue
 * Only places with coordinates, except pools, which are listed even
 * when we don't know where they are.
 */
export async function getMapRows(): Promise<MapRow[]> {
  await connection();
  const result = await query<MapRow>(
    `SELECT v.id AS venue_id, v.name AS venue_name, v.address, v.lat, v.lng,
            i.id AS item_id, i.category, i.title, i.subtitle, i.url, i.image_url, i.tags,
            i.min_age, i.audience, MIN(o.starts_at) AS next_start
       FROM occurrences o
       JOIN v_current_items i ON i.id = o.item_id
       JOIN venues v ON v.id = COALESCE(o.venue_id, i.venue_id)
      WHERE i.category IN ('event', 'movie')
        AND o.starts_at >= now()
        AND v.lat IS NOT NULL AND v.lng IS NOT NULL
      GROUP BY v.id, v.name, v.address, v.lat, v.lng,
               i.id, i.category, i.title, i.subtitle, i.url, i.image_url, i.tags,
               i.min_age, i.audience

     UNION ALL

     SELECT v.id, v.name, v.address, v.lat, v.lng,
            i.id, i.category, i.title, i.subtitle, i.url, i.image_url, i.tags,
            i.min_age, i.audience, NULL::timestamptz
       FROM v_current_items i
       JOIN venues v ON v.id = i.venue_id
      WHERE i.category NOT IN ('event', 'movie', 'idea')
        AND ((v.lat IS NOT NULL AND v.lng IS NOT NULL) OR i.category = 'pool')

      ORDER BY next_start, title`,
  );
  return result.rows;
}

/** When the scraper last finished successfully (ISO string), or null. */
export async function getLastUpdated(): Promise<string | null> {
  await connection();
  const result = await query<{ last: string | null }>(
    `SELECT MAX(finished_at) AS last FROM scrape_runs WHERE status = 'ok'`,
  );
  return result.rows[0]?.last ?? null;
}

/** Names of every source that has scraped successfully, for the footer. */
export async function getSourceNames(): Promise<string[]> {
  await connection();
  const result = await query<{ name: string }>(
    `SELECT DISTINCT s.name FROM sources s
       JOIN scrape_runs r ON r.source_id = s.id AND r.status = 'ok'
      WHERE s.base_url <> ''
      ORDER BY s.name`,
  );
  return result.rows.map((row) => row.name);
}
