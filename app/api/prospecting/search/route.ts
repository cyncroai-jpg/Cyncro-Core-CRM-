import { enforceRateLimit, RateLimitError } from "@/lib/prospecting/rate-limit";
import { env } from "cloudflare:workers";
import { requireTenant } from "@/lib/core/tenantAuth";
import { classifyWebsite, isKnownChain } from "@/lib/prospecting/intel";
type CfEnv = Record<string, string | undefined>;

type ProspectResult = { googlePlaceId: string | null; businessName: string; category: string; address: string; phone: string | null; website: string | null; rating: number | null; reviewCount: number; source: string; lat: number | null; lng: number | null };
type PlacesResult = { id?: string; displayName?: { text?: string }; primaryTypeDisplayName?: { text?: string }; formattedAddress?: string; nationalPhoneNumber?: string; websiteUri?: string; rating?: number; userRatingCount?: number; businessStatus?: string; location?: { latitude?: number; longitude?: number } };
type SerperPlace = { placeId?: string; cid?: string; title?: string; category?: string; address?: string; phoneNumber?: string; website?: string; rating?: number; ratingCount?: number; latitude?: number; longitude?: number };
type NominatimResult = { boundingbox?: string[] };
type OverpassElement = { id: number; type: string; lat?: number; lon?: number; center?: { lat?: number; lon?: number }; tags?: Record<string, string> };

function text(value: unknown, max = 120) { return typeof value === "string" ? value.trim().slice(0, max) : ""; }
function cleanUrl(value?: string) {
  if (!value) return null;
  const candidate = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try { const url = new URL(candidate); return ["http:", "https:"].includes(url.protocol) ? url.toString() : null; } catch { return null; }
}
function titleCase(value: string) {
  return value.replace(/_/g, " ").replace(/\b\w/g, (character) => character.toUpperCase());
}
function resultKey(result: ProspectResult) {
  return [result.website || "", result.phone || "", result.businessName, result.address].join("|").toLowerCase().replace(/\s+/g, " ");
}

async function searchGoogle(apiKey: string, query: string, maximum: number): Promise<ProspectResult[]> {
  const places: PlacesResult[] = [];
  let pageToken: string | undefined;
  while (places.length < maximum) {
    const response = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": apiKey, "X-Goog-FieldMask": "places.id,places.displayName,places.primaryTypeDisplayName,places.formattedAddress,places.nationalPhoneNumber,places.websiteUri,places.rating,places.userRatingCount,places.businessStatus,places.location,nextPageToken" },
      body: JSON.stringify({ textQuery: query, pageSize: Math.min(20, maximum - places.length), pageToken, languageCode: "en", regionCode: "US", includePureServiceAreaBusinesses: true }),
    });
    const data = (await response.json()) as { places?: PlacesResult[]; nextPageToken?: string; error?: { message?: string } };
    if (!response.ok) throw new Error(data.error?.message || "Google Places search failed.");
    places.push(...(data.places || []));
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return places.filter((place) => place.businessStatus !== "CLOSED_PERMANENTLY").slice(0, maximum).map((place) => ({
    googlePlaceId: place.id || null,
    businessName: place.displayName?.text || "Unnamed business",
    category: place.primaryTypeDisplayName?.text || "Business",
    address: place.formattedAddress || "Address unavailable",
    phone: place.nationalPhoneNumber || null,
    website: place.websiteUri || null,
    rating: typeof place.rating === "number" ? place.rating : null,
    reviewCount: place.userRatingCount || 0,
    source: "Google Places",
    lat: typeof place.location?.latitude === "number" ? place.location.latitude : null,
    lng: typeof place.location?.longitude === "number" ? place.location.longitude : null,
  }));
}

async function searchSerper(apiKey: string, query: string, maximum: number): Promise<ProspectResult[]> {
  const places: SerperPlace[] = [];
  for (let page = 1; places.length < maximum && page <= 10; page += 1) {
    const response = await fetch("https://google.serper.dev/places", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-KEY": apiKey },
      body: JSON.stringify({ q: query, page }),
    });
    const data = (await response.json()) as { places?: SerperPlace[]; message?: string };
    if (!response.ok) throw new Error(data.message || "Live business search failed.");
    const pageResults = data.places || [];
    if (!pageResults.length) break;
    places.push(...pageResults);
  }
  return places.slice(0, maximum).map((place) => ({
    googlePlaceId: place.placeId || (place.cid ? `serper:${place.cid}` : null),
    businessName: place.title || "Unnamed business",
    category: place.category || "Business",
    address: place.address || "Address unavailable",
    phone: place.phoneNumber || null,
    website: cleanUrl(place.website),
    rating: typeof place.rating === "number" ? place.rating : null,
    reviewCount: Math.max(0, Number(place.ratingCount || 0)),
    source: "Live business index",
    lat: typeof place.latitude === "number" ? place.latitude : null,
    lng: typeof place.longitude === "number" ? place.longitude : null,
  }));
}

function overpassSelectors(keyword: string) {
  const normalized = keyword.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  const groups: Array<[RegExp, string[]]> = [
    [/restaurants?|dining|food/, ['["amenity"="restaurant"]', '["amenity"="fast_food"]']],
    [/cafes?|coffee/, ['["amenity"="cafe"]']],
    [/bars?|pubs?|nightclubs?/, ['["amenity"~"bar|pub|nightclub"]']],
    [/baker(y|ies)/, ['["shop"="bakery"]']],
    [/med spas?|medical spas?|spas?/, ['["shop"="beauty"]', '["leisure"="spa"]', '["healthcare"="clinic"]']],
    [/salons?|hair|barbers?/, ['["shop"~"hairdresser|beauty"]']],
    [/dentists?|dental/, ['["amenity"="dentist"]']],
    [/law firms?|lawyers?|attorneys?/, ['["office"="lawyer"]']],
    [/hotels?|lodging|motels?/, ['["tourism"~"hotel|motel|guest_house"]']],
    [/gyms?|fitness/, ['["leisure"="fitness_centre"]']],
    [/car dealerships?|dealerships?|auto dealers?/, ['["shop"="car"]']],
    [/real estate|realtors?/, ['["office"="estate_agent"]']],
    [/hvac|heating|air conditioning/, ['["craft"~"hvac|heating_engineer"]']],
    [/contractors?|construction/, ['["office"="construction_company"]', '["craft"]']],
    [/manufactur(ers?|ing)/, ['["industrial"="factory"]', '["man_made"="works"]']],
  ];
  const mapped = groups.find(([pattern]) => pattern.test(normalized))?.[1];
  if (mapped) return mapped;
  const escaped = normalized.replace(/["\\]/g, "\\$&");
  return [
    `["name"~"${escaped}",i]["amenity"]`,
    `["name"~"${escaped}",i]["shop"]`,
    `["name"~"${escaped}",i]["office"]`,
    `["name"~"${escaped}",i]["craft"]`,
    `["name"~"${escaped}",i]["tourism"]`,
  ];
}

function formattedAddress(tags: Record<string, string>, fallback: string) {
  const street = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ");
  return [street, tags["addr:city"], tags["addr:state"], tags["addr:postcode"]].filter(Boolean).join(", ") || fallback;
}

async function searchOpenData(keyword: string, area: string, maximum: number): Promise<ProspectResult[]> {
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", area);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("countrycodes", "us");
  url.searchParams.set("limit", "1");
  const response = await fetch(url, { signal: AbortSignal.timeout(8_000), headers: { "Accept-Language": "en-US,en;q=0.8", "User-Agent": "CyncroProspecting/1.0 (business discovery; cyncromedia.ai)" } });
  if (!response.ok) throw new Error("Open business search is temporarily unavailable.");
  const locations = (await response.json()) as NominatimResult[];
  const bounds = locations[0]?.boundingbox;
  if (!bounds || bounds.length !== 4) throw new Error("That city or ZIP could not be located.");
  const [south, north, west, east] = bounds;
  const bbox = `${south},${west},${north},${east}`;
  const selectors = overpassSelectors(keyword);
  const statements = selectors.flatMap((selector) => [
    `node${selector}(${bbox});`,
    `way${selector}(${bbox});`,
    `relation${selector}(${bbox});`,
  ]).join("\n");
  const overpassQuery = `[out:json][timeout:25];(${statements});out tags center ${Math.max(maximum * 3, 100)};`;
  let overpassData: { elements?: OverpassElement[] } | null = null;
  for (const endpoint of ["https://overpass.kumi.systems/api/interpreter","https://overpass-api.de/api/interpreter","https://overpass.nchc.org.tw/api/interpreter"]) {
    try {
      const overpassResponse = await fetch(endpoint, { method: "POST", signal: AbortSignal.timeout(12_000), headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "CyncroProspecting/1.0 (business discovery; cyncromedia.ai)" }, body: new URLSearchParams({ data: overpassQuery }) });
      if (!overpassResponse.ok) continue;
      const candidate = (await overpassResponse.json()) as { elements?: OverpassElement[] };
      if (candidate.elements?.length) { overpassData = candidate; break; }
    } catch (error) { console.warn("prospecting.open_index_retry", endpoint, error); }
  }
  if (!overpassData) throw new Error("The live business indexes are busy. Add a premium business-data key for dependable searches, or try again shortly.");
  return (overpassData.elements || []).filter((item) => item.tags?.name).map((item) => {
    const tags = item.tags || {};
    const category = tags.amenity || tags.shop || tags.office || tags.craft || tags.tourism || tags.industrial || "Business";
    return {
      googlePlaceId: `osm:${item.type}:${item.id}`,
      businessName: tags.name,
      category: titleCase(category),
      address: formattedAddress(tags, area),
      phone: tags.phone || tags["contact:phone"] || null,
      website: cleanUrl(tags.website || tags["contact:website"]),
      rating: null,
      reviewCount: 0,
      source: "OpenStreetMap",
      lat: typeof item.lat === "number" ? item.lat : typeof item.center?.lat === "number" ? item.center.lat : null,
      lng: typeof item.lon === "number" ? item.lon : typeof item.center?.lon === "number" ? item.center.lon : null,
    };
  }).slice(0, maximum);
}

function splitList(value: unknown, max: number) {
  const raw = Array.isArray(value) ? value.join(",") : typeof value === "string" ? value : "";
  return [...new Set(raw.split(/[,;\n|]/).map((item) => item.trim().slice(0, 80)).filter(Boolean))].slice(0, max);
}

async function searchOne(keyword: string, area: string, radius: number, maximum: number) {
  const query = `${keyword} in ${area}${radius ? ` within ${radius} miles` : ""}`;
  const cfEnv = env as CfEnv;
  const serperKey = cfEnv.SERPER_API_KEY || process.env.SERPER_API_KEY;
  const apiKey = cfEnv.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_MAPS_API_KEY;
  let results: ProspectResult[] = [], source = "OpenStreetMap", providerNotice: string | null = null;
  if (serperKey) {
    try { results = await searchSerper(serperKey, query, maximum); source = "Live business index"; }
    catch (error) { console.error("prospecting.serper.failed", error); providerNotice = "Primary search was unavailable, so Cyncro continued with its backup index."; }
  }
  if (!results.length && apiKey) {
    try { results = await searchGoogle(apiKey, query, maximum); source = "Google Places"; }
    catch (error) { console.error("prospecting.google.failed", error); providerNotice = "Google was unavailable, so Cyncro used its free open-data provider."; }
  }
  if (!results.length) {
    try { results = await searchOpenData(keyword, area, maximum); source = "OpenStreetMap"; }
    catch (error) { providerNotice = error instanceof Error ? error.message : "Open data search failed."; }
  }
  return { query, results, source, providerNotice, freeMode: !serperKey && (!apiKey || source === "OpenStreetMap") };
}

export async function POST(request: Request) {
  try {
    enforceRateLimit(request, "business-search", 20, 60_000);
    const tenant = await requireTenant(request);
    if (tenant instanceof Response) return tenant;
    const body = (await request.json()) as Record<string, unknown>;
    // Bulk mode: comma-separated business types and cities, e.g. "med spas, salons" x "Miami, Doral".
    const keywords = splitList(body.keywords ?? body.keyword, 5);
    const cities = splitList(body.cities ?? body.city, 6);
    const state = text(body.state, 40), zip = text(body.zip, 12);
    const radius = Math.min(Math.max(Number(body.radius) || 0, 0), 100);
    const maximum = Math.min(Math.max(Number(body.maximum) || 20, 1), 200);
    if (!keywords.length || !cities.length || !state) return Response.json({ error: "Business type, city, and state are required." }, { status: 400 });
    const combos = keywords.flatMap((keyword) => cities.map((city) => ({ keyword, area: [city, state, zip].filter(Boolean).join(", ") }))).slice(0, 12);
    const perQuery = Math.min(100, Math.max(10, Math.ceil((maximum * 1.3) / combos.length)));
    const runs: Awaited<ReturnType<typeof searchOne>>[] = [];
    for (let index = 0; index < combos.length; index += 3) {
      runs.push(...(await Promise.all(combos.slice(index, index + 3).map((combo) => searchOne(combo.keyword, combo.area, radius, perQuery)))));
    }
    const all = runs.flatMap((run) => run.results);
    const unique = [...new Map(all.map((result) => [resultKey(result), result])).values()];
    if (!unique.length && runs.every((run) => run.providerNotice)) throw new Error(runs[0].providerNotice || "Search failed.");
    const nameKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\b(llc|inc|co|the)\b/g, "").trim();
    const nameCounts = new Map<string, number>();
    unique.forEach((result) => nameCounts.set(nameKey(result.businessName), (nameCounts.get(nameKey(result.businessName)) || 0) + 1));
    const enriched = unique.slice(0, maximum).map((result) => ({
      ...result,
      websiteKind: classifyWebsite(result.website),
      sameNameCount: nameCounts.get(nameKey(result.businessName)) || 1,
      knownChain: isKnownChain(result.businessName),
    }));
    const sources = [...new Set(runs.map((run) => run.source))];
    return Response.json({
      results: enriched,
      query: runs.map((run) => run.query).join(" · "),
      queries: runs.length,
      noWebsite: enriched.filter((item) => item.websiteKind !== "site").length,
      source: sources.join(" + "),
      providerNotice: runs.find((run) => run.providerNotice)?.providerNotice || null,
      freeMode: runs.every((run) => run.freeMode),
    });
  } catch (error) {
    console.error("prospecting.search.failed", error);
    if (error instanceof RateLimitError) return Response.json({ error: error.message }, { status: error.status });
    return Response.json({ error: error instanceof Error ? error.message : "Unable to search businesses right now." }, { status: 500 });
  }
}
