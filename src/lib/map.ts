import { dateParts, formatDay, formatDayHeading, formatPrice, formatTime } from "./format";
import { MAP_GROUPS, type MapGroup, type MapItem, type MapPlace } from "./map-types";
import { getMapRows, type MapRow } from "./queries";

/**
 * Everything for the map page: one entry per place (venue), with the
 * things that are there. Runs on the server.
 *
 * A place gets a pin when we know its coordinates. They come from source
 * data or the cached Geoapify lookup (`npm run geocode:events`). Places
 * without coordinates are still listed, just without a pin.
 */
export async function getMapPlaces(): Promise<MapPlace[]> {
  const places = new Map<number, MapPlace>();

  for (const row of await getMapRows()) {
    let place = places.get(row.venue_id);
    if (!place) {
      place = { id: row.venue_id, name: row.venue_name, address: row.address, lat: row.lat, lng: row.lng, items: [] };
      places.set(row.venue_id, place);
    }
    // The same pool can come from two sources (reykjavik.is and sundlaugar.is): keep one.
    if (place.items.some((item) => item.title.toLowerCase() === row.title.toLowerCase())) continue;
    place.items.push(toItem(row));
  }

  return [...places.values()].sort((a, b) => a.name.localeCompare(b.name, "is"));
}

function toItem(row: MapRow): MapItem {
  const group = groupOf(row);
  const feedItem = toFeedItem(row, group);
  return {
    id: row.item_id,
    group,
    title: row.title,
    detail: row.next_start ? `${formatDay(row.next_start)} kl. ${formatTime(row.next_start)}` : row.subtitle,
    url: row.url,
    imageUrl: row.image_url,
    minAge: row.min_age,
    audience: row.audience,
    ...(row.category === "movie" ? { kind: "movie" as const } : {}),
    feedItem,
  };
}

function toFeedItem(row: MapRow, group: MapGroup): MapItem["feedItem"] {
  const tags = row.tags?.split(",").filter(Boolean) ?? [];
  const restaurant = row.category === "activity" && tags.includes("Veitingastaður");
  const kind: MapItem["feedItem"]["kind"] =
    row.category === "food_deal" || row.category === "activity_deal"
      ? "deal"
      : restaurant
        ? "restaurant"
        : row.category === "event"
          ? "event"
          : row.category === "movie"
            ? "movie"
            : row.category === "pool"
              ? "pool"
              : row.category === "happy_hour"
                ? "happy_hour"
                : "activity";
  const time = row.next_start ? formatTime(row.next_start) : null;
  const priceLabel = formatPrice(row.price_isk);
  const groupLabel = MAP_GROUPS.find((candidate) => candidate.id === group)?.label ?? "";
  const isVenueBased = row.category === "event" || row.category === "movie";

  return {
    id:
      row.category === "event"
        ? `event-${row.item_id}`
        : row.category === "movie"
          ? `movie-${row.match_key ?? `item-${row.item_id}`}`
          : row.category === "food_deal" || row.category === "activity_deal"
            ? `deal-${row.item_id}`
            : `${row.category}-${row.item_id}`,
    kind,
    category: group,
    categoryLabel:
      row.category === "event"
        ? tags[0] ?? "Viðburður"
        : row.category === "movie"
          ? "Bíó"
          : restaurant
            ? "Veitingastaður"
            : row.category === "happy_hour"
              ? "Happy hour"
              : row.category === "pool"
                ? "Sund"
                : tags.includes("Sýning")
                  ? "Sýning"
                  : tags.includes("Verslun")
                    ? "Verslun"
                    : groupLabel,
    place: isVenueBased ? row.venue_name : kind === "happy_hour" ? row.title : (row.provider ?? row.venue_name),
    placeDetail: row.category === "event" ? null : (row.address ?? row.subtitle),
    title: row.title,
    subtitle: row.subtitle,
    description: row.description,
    imageUrl: row.image_url,
    url: row.url,
    sourceName: row.source_name,
    priceLabel,
    originalPriceLabel:
      row.original_price_isk !== row.price_isk ? formatPrice(row.original_price_isk) : null,
    priceNote: kind !== "deal" && priceLabel ? "frá" : null,
    discountPercent: row.discount_percent || null,
    tag: null,
    whenLabel: row.next_start ? `${formatDay(row.next_start)} kl. ${formatTime(row.next_start)}` : null,
    isLive: false,
    startsAt: row.next_start,
    ...(row.next_start
      ? {
          timeLabel: time,
          dayKey: row.next_start.slice(0, 10),
          dayLabel: formatDay(row.next_start),
          dayHeading: formatDayHeading(row.next_start),
          dateParts: dateParts(row.next_start),
        }
      : {}),
    tags,
    free: row.price_isk === 0,
    minAge: row.min_age,
    audience: row.audience,
    lat: row.lat,
    lng: row.lng,
  };
}

function groupOf(row: MapRow): MapGroup {
  switch (row.category) {
    case "event":
      return "vidburdir";
    case "movie":
      return "bio";
    case "pool":
      return "sund";
    case "happy_hour":
    case "food_deal":
      return "matur";
    default:
      // activities and activity deals; restaurants are activities tagged "Veitingastaður"
      return row.tags?.split(",").includes("Veitingastaður") ? "matur" : "afthreying";
  }
}
