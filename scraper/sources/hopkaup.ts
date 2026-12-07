import type { Category, ScrapedItem, Source } from "../types";
import { ageInfo, mentionsAlcohol } from "../lib/ages";
import { clean, icelandTimeToIso } from "../lib/text";
import { OTHER_DEAL_TAG } from "../../src/lib/feed-types";

/**
 * Hópkaup.is — Icelandic group-buying site with restaurant and
 * activity deals (price, original price and discount %).
 *
 * Hópkaup is a Next.js (pages router) site, so every category page ships
 * its data as JSON in <script id="__NEXT_DATA__">. No HTML parsing needed.
 */
const BASE = "https://hopkaup.is";

/**
 * Pages we read, in order; a deal keeps the category of the first page it is on.
 * "oll-tilbod" lists every live deal on one page (no paging), so nothing is
 * missed. Deals only found there (gifts, health products, gift cards...)
 * aren't things to go and do, so they are tagged "Önnur tilboð".
 */
const CATEGORIES: { path: string; category: Category; tags?: string[] }[] = [
  { path: "veitingar", category: "food_deal" }, // Veitingatilboð
  { path: "upplifun", category: "activity_deal" }, // Upplifunartilboð
  { path: "dekur", category: "activity_deal" }, // Dekur
  { path: "hotel", category: "activity_deal" }, // Hótel
  { path: "oll-tilbod", category: "activity_deal", tags: [OTHER_DEAL_TAG] }, // Öll tilboð
];

interface HopkaupDeal {
  id: number;
  title: string;
  dealProvider?: string;
  url: string;
  imageUrl?: string;
  originalPrice?: number;
  price?: number;
  discountPercentage?: number;
  validFrom?: { date?: string };
}

interface HopkaupCategoryContent {
  popularDeals?: HopkaupDeal[];
  newestDeals?: HopkaupDeal[];
  restOfDeals?: HopkaupDeal[];
}

export const hopkaup: Source = {
  slug: "hopkaup",
  name: "Hópkaup",
  baseUrl: BASE,
  // No robots.txt (it 404s) and the pages are static Next.js exports; 1 s keeps the
  // once-a-day read of ~100 deal pages to under two minutes.
  requestDelayMs: 1000,

  async scrape(http, previous) {
    const items = new Map<string, ScrapedItem>();
    for (const { path, category, tags } of CATEGORIES) {
      const html = await http.getText(`${BASE}/${path}`);
      for (const item of parseCategoryPage(html, category)) {
        // A deal listed in two categories keeps the first one.
        if (!items.has(item.externalId)) items.set(item.externalId, { ...item, tags });
      }
    }
    if (items.size === 0) throw new Error("Hópkaup: no deals found — page layout changed?");

    // Sold / left / end date are only on each deal's page: read it once a day,
    // or sooner if the price changes.
    const today = new Date().toISOString().slice(0, 10);
    for (const deal of items.values()) {
      deal.version = `${deal.priceIsk ?? ""}/${deal.originalPriceIsk ?? ""}/${today}`;
      const before = previous.get(deal.externalId);
      if (before && before.version === deal.version) {
        Object.assign(deal, { soldCount: before.soldCount, stockLeft: before.stockLeft, validUntil: before.validUntil });
        continue;
      }
      try {
        Object.assign(deal, parseDealPage(await http.getText(deal.url)));
      } catch {
        // The listing alone is enough; try the page again next run.
        deal.version = null;
      }
    }
    return [...items.values()];
  },
};

interface HopkaupProduct {
  totalSold?: number;
  validUntil?: { date?: string };
  outOfStock?: boolean;
  variants?: { availableQuantity?: number }[];
}

/** A stock this big means "no limit" in Hópkaup's data, so it isn't shown. */
const UNLIMITED_STOCK = 1000;

/** How many are sold and left, and when the offer ends, from a deal's own page. */
export function parseDealPage(html: string): Pick<ScrapedItem, "soldCount" | "stockLeft" | "validUntil"> {
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  const product: HopkaupProduct | undefined = match ? JSON.parse(match[1])?.props?.pageProps?.productContent : undefined;
  if (!product) throw new Error("Hópkaup: productContent missing on a deal page");
  const quantities = (product.variants ?? []).map((v) => v.availableQuantity).filter((q): q is number => typeof q === "number");
  const left = product.outOfStock ? 0 : quantities.length ? quantities.reduce((a, b) => a + b, 0) : null;
  return {
    soldCount: typeof product.totalSold === "number" ? product.totalSold : null,
    stockLeft: left !== null && left < UNLIMITED_STOCK ? left : null,
    validUntil: icelandTimeToIso(product.validUntil?.date),
  };
}

export function parseCategoryPage(html: string, category: Category): ScrapedItem[] {
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!match) throw new Error("Hópkaup: __NEXT_DATA__ not found — page layout changed?");

  const content: HopkaupCategoryContent | undefined =
    JSON.parse(match[1])?.props?.pageProps?.categoryContent;
  if (!content) throw new Error("Hópkaup: categoryContent missing — page layout changed?");

  const deals = [
    ...(content.popularDeals ?? []),
    ...(content.newestDeals ?? []),
    ...(content.restOfDeals ?? []),
  ];

  return deals
    .filter((deal) => deal?.id && deal.title && deal.url)
    .map((deal) => {
      const title = clean(deal.title);
      return {
        externalId: String(deal.id),
        category,
        title,
        provider: clean(deal.dealProvider) || null,
        url: `${BASE}/${deal.url}`,
        imageUrl: deal.imageUrl ?? null,
        priceIsk: deal.price ?? null,
        originalPriceIsk: deal.originalPrice ?? null,
        discountPercent: deal.discountPercentage ?? null,
        validFrom: icelandTimeToIso(deal.validFrom?.date),
        // "Brunch með mimosu" -> 20+; "Fjölskyldutilboð" -> family
        ...ageInfo({ alcohol: mentionsAlcohol(title), family: /fjölskyld|krakk|börn/iu.test(title) }),
      };
    });
}
