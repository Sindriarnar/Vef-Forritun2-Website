import "./env";
import { closeDb, ensureSchema, query as dbQuery } from "../src/lib/db";
import { PoliteHttp } from "./lib/http";
import { inIceland } from "./lib/geo";

const BASE = "https://api.geoapify.com";
const MIN_CONFIDENCE = 0.65;

interface VenueRow {
  id: number;
  name: string;
  address: string | null;
  category: "event" | "pool";
}

interface Found {
  lat: number;
  lng: number;
  displayName: string | null;
}

/** A Geoapify Places result (GeoJSON feature properties). */
interface PlaceResult {
  lat: number;
  lon: number;
  name?: string;
  formatted?: string;
  distance?: number; // metres from the town, thanks to bias=proximity
}

/** Place types a pool can be filed under in OpenStreetMap (which Geoapify uses). */
const POOL_CATEGORIES = "sport.swimming_pool,leisure.spa,building.spa,natural.water.hot_spring";
/** A pool whose name matches may be this far from the town centre... */
const NAMED_POOL_RADIUS_M = 25_000;
/** ...an unnamed one only this far, so a pool in the next town over isn't taken. */
const UNNAMED_POOL_RADIUS_M = 2_000;
/** Words in pool names that say nothing about which pool it is. */
const GENERIC_POOL_WORDS = new Set([
  "sundlaug", "sundlaugin", "sundholl", "laug", "laugin", "ithrottamidstod", "ithrottamidstodin",
  "swimming", "pool", "baths", "lagoon", "spa",
]);

interface GeoapifyResult {
  lat: number;
  lon: number;
  name?: string;
  address_line1?: string;
  formatted?: string;
  result_type?: string;
  country_code?: string;
  street?: string;
  housenumber?: string;
  postcode?: string;
  rank?: { confidence?: number };
}

async function main() {
  const apiKey = readApiKey();

  await ensureSchema();
  const http = new PoliteHttp();
  http.setHostDelay(BASE, 1000);

  const venues = db
    .prepare(
      `SELECT DISTINCT v.id, v.name, v.address, i.category
         FROM v_current_items i
         -- Pools have no dates when the page lists no opening hours, so occurrences are optional.
         LEFT JOIN occurrences o ON o.item_id = i.id
         JOIN venues v ON v.id = COALESCE(o.venue_id, i.venue_id)
        WHERE i.category IN ('event', 'pool')
          AND (v.lat IS NULL OR v.lng IS NULL)
        ORDER BY v.name`,
    )
    .all() as VenueRow[];

  const getCached = db.prepare(`SELECT lat, lng FROM venue_geocode_cache WHERE query = ?`);
  const cacheResult = db.prepare(
    `INSERT INTO venue_geocode_cache (query, lat, lng, display_name)
     VALUES (@query, @lat, @lng, @displayName)
     ON CONFLICT (query) DO NOTHING`,
  );
  const saveCoords = db.prepare(
    `UPDATE venues SET lat = @lat, lng = @lng
      WHERE id = @id AND (lat IS NULL OR lng IS NULL)`,
  );
  const venues = venueResult.rows;

  let geocoded = 0;
  let cached = 0;
  const unmatched: string[] = [];

  /** Geoapify JSON, with the key kept out of error messages. */
  const geoapify = async (path: string, params: Record<string, string>): Promise<unknown> => {
    try {
      return JSON.parse(await http.getText(`${BASE}${path}?${new URLSearchParams({ ...params, apiKey })}`));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Geoapify request failed: ${detail.replaceAll(apiKey, "[redacted]")}`);
    }
  };

  /** Each query is asked once: the answer, or that there was none, is cached. */
  const lookup = async (query: string, find: () => Promise<Found | null>): Promise<Found | null> => {
    const previous = getCached.get(query) as { lat: number | null; lng: number | null } | undefined;
    if (previous) {
      cached++;
      return previous.lat !== null && previous.lng !== null ? { lat: previous.lat, lng: previous.lng, displayName: null } : null;
    }
    const found = await find();
    cacheResult.run({ query, lat: found?.lat ?? null, lng: found?.lng ?? null, displayName: found?.displayName ?? null });
    return found;
  };

  /** The venue's own name and address: kept only for a confident match. */
  const searchAddress = async (query: string, venue: VenueRow): Promise<Found | null> => {
    const response = await geoapify("/v1/geocode/search", {
      text: query,
      format: "json",
      filter: "countrycode:is",
      limit: "5",
    });
    if (!response || typeof response !== "object" || !("results" in response) || !Array.isArray(response.results)) {
      throw new Error("Geoapify returned an invalid response");
    }
    const result = response.results.filter(isGeoapifyResult).find((candidate) => validMatch(candidate, venue));
    return result ? { lat: result.lat, lng: result.lon, displayName: result.formatted ?? null } : null;
  };

  /**
   * Most pool pages only give a farm or street name and the town, which the
   * address search can't place. Instead: find the town, then the swimming
   * pools mapped near it (see pickPool).
   */
  const searchPoolNearTown = async (venue: VenueRow): Promise<Found | null> => {
    const town = (venue.address ?? "").split(",").pop()?.trim();
    if (!town) return null;
    const towns = await geoapify("/v1/geocode/search", {
      text: `${town}, Iceland`,
      format: "json",
      filter: "countrycode:is",
      limit: "1",
    });
    const centre = (towns as { results?: unknown[] })?.results?.filter(isGeoapifyResult)[0];
    if (!centre || !inIceland({ lat: centre.lat, lng: centre.lon })) return null;

    const places = await geoapify("/v2/places", {
      categories: POOL_CATEGORIES,
      filter: `circle:${centre.lon},${centre.lat},${NAMED_POOL_RADIUS_M}`,
      bias: `proximity:${centre.lon},${centre.lat}`,
      limit: "20",
    });
    const features = (places as { features?: { properties?: PlaceResult }[] })?.features ?? [];
    const pool = pickPool(features.map((f) => f.properties).filter(isPlaceResult), venue.name);
    return pool ? { lat: pool.lat, lng: pool.lon, displayName: pool.formatted ?? pool.name ?? null } : null;
  };

  /**
   * Last try for a pool: the middle of its street in its own town
   * ("Höfðastígur, 415 Bolungarvík"), a few hundred metres at most from the
   * pool. Kept only if both the street name and the postcode match.
   */
  const searchPoolStreet = async (venue: VenueRow): Promise<Found | null> => {
    const parts = (venue.address ?? "").split(",").map((part) => part.trim());
    if (parts.length < 2) return null;
    const street = parts[0].replace(/\s+\d+[a-z]?$/i, "");
    const postcode = parts.at(-1)!.match(/\b\d{3}\b/)?.[0];
    if (!street || !postcode) return null;
    const response = await geoapify("/v1/geocode/search", {
      street,
      postcode,
      city: parts.at(-1)!.replace(postcode, "").trim(),
      country: "Iceland",
      type: "street",
      format: "json",
      filter: "countrycode:is",
      limit: "5",
    });
    const result = (response as { results?: unknown[] })?.results
      ?.filter(isGeoapifyResult)
      .find(
        (r) =>
          inIceland({ lat: r.lat, lng: r.lon }) &&
          r.postcode === postcode &&
          normalise(r.street ?? r.name ?? "") === normalise(street),
      );
    return result ? { lat: result.lat, lng: result.lon, displayName: result.formatted ?? null } : null;
  };

  try {
    for (const [index, venue] of venues.entries()) {
      const query = [venue.name, venue.address, "Iceland"].filter(Boolean).join(", ");
      let found = await lookup(query, () => searchAddress(query, venue));
      if (!found && venue.category === "pool") found = await lookup(`pool near town: ${query}`, () => searchPoolNearTown(venue));
      if (!found && venue.category === "pool") found = await lookup(`pool street: ${query}`, () => searchPoolStreet(venue));

      if (found) {
        saveCoords.run({ id: venue.id, lat: found.lat, lng: found.lng });
        geocoded++;
      } else {
        unmatched.push(venue.name);
      }

      if ((index + 1) % 10 === 0 || index + 1 === venues.length) {
        console.log(`  Geocoded ${index + 1}/${venues.length} venues`);
      }
    }

    console.log(`Added coordinates to ${geocoded} venues (${cached} reused from cache).`);
    if (unmatched.length) {
      console.warn(`No confident Iceland match for ${unmatched.length} venue(s): ${unmatched.join(", ")}`);
    }
  } finally {
    await closeDb();
  }
}


function readApiKey(): string {
  const args = process.argv.slice(2);
  let commandLineKey: string | undefined;

  for (let index = 0; index < args.length; index++) {
    if (args[index] !== "--api-key") {
      throw new Error("Unknown argument. Use --api-key <key>.");
    }

    const value = args[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error("Usage: npm run geocode:events -- --api-key <key>");
    }
    if (commandLineKey) throw new Error("Pass --api-key only once.");
    commandLineKey = value;
    index++;
  }

  const apiKey = commandLineKey ?? process.env.GEOAPIFY_API_KEY;
  if (!apiKey) {
    throw new Error("Set GEOAPIFY_API_KEY in .env.local or pass --api-key <key>.");
  }
  return apiKey;
}

function isGeoapifyResult(value: unknown): value is GeoapifyResult {
  if (!value || typeof value !== "object") return false;
  const result = value as Partial<GeoapifyResult>;
  return (
    typeof result.lat === "number" &&
    typeof result.lon === "number" &&
    typeof result.country_code === "string" &&
    typeof result.result_type === "string"
  );
}

function validMatch(result: GeoapifyResult, venue: VenueRow): boolean {
  const coords = { lat: result.lat, lng: result.lon };
  if (
    result.country_code !== "is" ||
    !inIceland(coords) ||
    (result.rank?.confidence ?? 0) < MIN_CONFIDENCE ||
    !["amenity", "building"].includes(result.result_type ?? "")
  ) {
    return false;
  }

  const venueKey = normalise(venue.name);
  if (
    venueKey &&
    [result.name, result.address_line1].some((value) => value && normalise(value) === venueKey)
  ) {
    return true;
  }

  const address = streetAddress(venue.address ?? venue.name);
  return Boolean(
    address &&
      normalise(result.street ?? "") === normalise(address.street) &&
      normalise(result.housenumber ?? "") === normalise(address.number),
  );
}

function isPlaceResult(value: unknown): value is PlaceResult {
  if (!value || typeof value !== "object") return false;
  const place = value as Partial<PlaceResult>;
  return typeof place.lat === "number" && typeof place.lon === "number" && inIceland({ lat: place.lat, lng: place.lon });
}

/**
 * The pool among those mapped near the town (nearest first):
 *   - one whose name shares a real word with ours ("Heiðarbær" = "Heiðarbær"), up to 25 km out
 *   - otherwise a lone, unnamed (or same-stem) pool within 2 km of the town centre
 * Anything else is left without coordinates rather than guessed.
 */
export function pickPool(places: PlaceResult[], venueName: string): PlaceResult | null {
  const words = (text: string) => normalise(text).split(" ").filter((w) => w.length >= 4 && !GENERIC_POOL_WORDS.has(w));
  const ours = new Set(words(venueName));
  const byDistance = [...places].sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
  const named = byDistance.find(
    (p) => p.name && (p.distance ?? Infinity) <= NAMED_POOL_RADIUS_M && words(p.name).some((w) => ours.has(w)),
  );
  if (named) return named;

  // No name match: only a lone pool right by the town centre, so a town with two
  // pools (or a spa next to the pool) never gets the other one's pin.
  const close = byDistance.filter((p) => (p.distance ?? Infinity) <= UNNAMED_POOL_RADIUS_M);
  const nearest = close[0];
  if (!nearest) return null;
  // One pool is often mapped several times (building, pool, bath): copies within 150 m don't count.
  const alone = close.every((p) => metresBetween(p, nearest) <= 150);
  // "Laugar swimming pool" is "Sundlaugin Laugum" (another case of the same word); "Glerárlaug" is another pool.
  const sameStem = (w: string) => [...ours].some((o) => o.slice(0, 4) === w.slice(0, 4));
  const fits = !nearest.name || words(nearest.name).some(sameStem);
  return alone && fits ? nearest : null;
}

/** Straight-line distance, plenty accurate over a few km. */
function metresBetween(a: PlaceResult, b: PlaceResult): number {
  const dLat = (a.lat - b.lat) * 111_320;
  const dLng = (a.lon - b.lon) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dLat, dLng);
}

function streetAddress(value: string): { street: string; number: string } | null {
  const match = value.match(/^\s*(.+?)\s+(\d+[a-z]?)\s*(?:,|$)/i);
  return match ? { street: match[1], number: match[2] } : null;
}

function normalise(value: string): string {
  return value
    .toLowerCase()
    .replace(/ð/g, "d")
    .replace(/þ/g, "th")
    .replace(/æ/g, "ae")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

main().catch(async (error: unknown) => {
  try {
    await closeDb();
  } catch (closeError) {
    console.error("Could not close the PostgreSQL connection:", closeError);
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
