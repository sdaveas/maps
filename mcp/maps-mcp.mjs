#!/usr/bin/env node
// maps-mcp -- MCP server exposing the maps stack to Ash (OpenClaw / OpenCode).
// No npm deps. Default transport: stdio, line-delimited JSON-RPC 2.0.
// With --http: streamable-HTTP MCP at POST /mcp (stateless JSON responses).
//
// Tools return compact JSON in one text content block. Mutating/UI tools add
// `ash_action` which Ash forwards to the calling app (maps PWA).
//
// Env: MAPS_NOMINATIM_URL, MAPS_VALHALLA_URL, MAPS_LOOKUP_URL (loopback
// defaults; override in tests).
import readline from "node:readline";
import http from "node:http";
import fs from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";

export const APP_ID = "maps.br3.space";
export const BBOX = { minLat: 34.5, maxLat: 42.0, minLon: 19.0, maxLon: 30.0 };
export const MODES = ["auto", "bicycle", "pedestrian"];

export function configFromEnv(env = process.env) {
  return {
    nominatim: (env.MAPS_NOMINATIM_URL || "http://127.0.0.1:8081").replace(/\/+$/, ""),
    valhalla: (env.MAPS_VALHALLA_URL || "http://127.0.0.1:8002").replace(/\/+$/, ""),
    lookup: (env.MAPS_LOOKUP_URL || "http://127.0.0.1:8083").replace(/\/+$/, ""),
    overpass: env.MAPS_OVERPASS_URL || "https://overpass-api.de/api/interpreter",
    httpHost: env.MAPS_MCP_HTTP_HOST || "127.0.0.1",
    httpPort: Number(env.MAPS_MCP_HTTP_PORT || 8098),
    token: env.MAPS_MCP_TOKEN || "",
  };
}

export function inCoverage(lat, lon) {
  return lat >= BBOX.minLat && lat <= BBOX.maxLat && lon >= BBOX.minLon && lon <= BBOX.maxLon;
}

export function haversineMeters(a, b) {
  const R = 6371000, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(s)));
}

async function fetchJson(url, { method = "GET", body, timeoutMs = 8000, signal } = {}) {
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  const res = await fetch(url, {
    method,
    signal: AbortSignal.any(signals),
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
      "Accept-Language": "en",
      "User-Agent": "maps-mcp/0.1 (maps.br3.space)",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) {
    const msg = data?.error || data?.message || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

export function normalizeReverse(item) {
  if (!item || typeof item !== "object") return null;
  const a = item.address && typeof item.address === "object" ? item.address : {};
  const lat = Number(item.lat), lon = Number(item.lon);
  const road = a.road || a.pedestrian || a.footway || a.path || a.cycleway || null;
  const display = String(item.display_name || "").trim();
  if (!display && !road) return null;
  return {
    display_name: display || null,
    street: road || null,
    house_number: a.house_number || null,
    area: a.neighbourhood || a.suburb || a.quarter || a.hamlet || null,
    city: a.city || a.town || a.village || a.municipality || null,
    postcode: a.postcode || null,
    country: a.country || null,
    ...(isFiniteNum(lat) && isFiniteNum(lon) ? { lat, lon } : {}),
  };
}

export function normalizeNominatim(item) {
  const lat = Number(item?.lat), lon = Number(item?.lon);
  if (!isFinite(lat) || !isFinite(lon)) return null;
  const display = String(item.display_name || item.name || "").trim();
  const firstName = String(item.name || "").trim() || display.split(",")[0].trim();
  if (!firstName || !display) return null;
  return {
    name: firstName,
    label: display,
    address: display.startsWith(firstName) ? display.slice(firstName.length).replace(/^,\s*/, "") : display,
    lat, lon,
    ...(item.category ? { category: String(item.category) } : {}),
  };
}

function toolError(message) {
  return { error: String(message) };
}

// Valhalla costing_options for route preferences. Auto only; narrow-street
// avoidance is a soft preference (alley_factor), not a guarantee.
function costingOptionsFor(mode, opts = {}) {
  if (mode !== "auto") return undefined;
  const auto = {};
  if (opts.avoidHighways) auto.use_highways = 0;
  if (opts.avoidNarrowStreets) { auto.use_living_streets = 0; auto.alley_factor = 5; }
  return Object.keys(auto).length ? { auto } : undefined;
}

function routeOptionFlags(args) {
  const out = {};
  if (args.avoid_highways !== undefined) {
    if (typeof args.avoid_highways !== "boolean") throw new Error("avoid_highways must be a boolean");
    out.avoidHighways = args.avoid_highways;
  }
  if (args.avoid_narrow_streets !== undefined) {
    if (typeof args.avoid_narrow_streets !== "boolean") throw new Error("avoid_narrow_streets must be a boolean");
    out.avoidNarrowStreets = args.avoid_narrow_streets;
  }
  return out;
}

function routeOptionActionFlags(flags) {
  const out = {};
  if (flags.avoidHighways !== undefined) out.avoid_highways = flags.avoidHighways;
  if (flags.avoidNarrowStreets !== undefined) out.avoid_narrow_streets = flags.avoidNarrowStreets;
  return out;
}

function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

// Generic category words map to OSM tags. Overpass finds places by tag
// around the user, so "cafeteria" means cafes/canteens, not a venue literally
// named "Cafeteria".
const CATEGORY_TAGS = {
  cafeteria: { amenity: "cafe" }, cafeterias: { amenity: "cafe" }, cafe: { amenity: "cafe" },
  cafes: { amenity: "cafe" }, coffee: { amenity: "cafe" }, "coffee shop": { amenity: "cafe" },
  coffeehouse: { amenity: "cafe" }, "καφετερια": { amenity: "cafe" }, "καφενειο": { amenity: "cafe" },
  "καφε": { amenity: "cafe" }, "κυλικειο": { amenity: "cafe" },
  pharmacy: { amenity: "pharmacy" }, pharmacies: { amenity: "pharmacy" }, "φαρμακειο": { amenity: "pharmacy" },
  restaurant: { amenity: "restaurant" }, restaurants: { amenity: "restaurant" },
  "εστιατοριο": { amenity: "restaurant" }, tavern: { amenity: "restaurant" },
  taverna: { amenity: "restaurant" }, "ταβερνα": { amenity: "restaurant" },
  "fast food": { amenity: "fast_food" }, "φαστ φουντ": { amenity: "fast_food" },
  bar: { amenity: "bar" }, bars: { amenity: "bar" }, "μπαρ": { amenity: "bar" },
  bank: { amenity: "bank" }, banks: { amenity: "bank" }, "τραπεζα": { amenity: "bank" },
  atm: { amenity: "atm" }, atms: { amenity: "atm" },
  cinema: { amenity: "cinema" }, cinemas: { amenity: "cinema" }, "σινεμα": { amenity: "cinema" },
  hospital: { amenity: "hospital" }, hospitals: { amenity: "hospital" }, "νοσοκομειο": { amenity: "hospital" },
  clinic: { amenity: "clinic" }, clinics: { amenity: "clinic" }, "ιατρειο": { amenity: "clinic" },
  police: { amenity: "police" }, "αστυνομια": { amenity: "police" },
  fuel: { amenity: "fuel" }, "gas station": { amenity: "fuel" }, "βενζιναδικο": { amenity: "fuel" },
  "post office": { amenity: "post_office" }, "ταχυδρομειο": { amenity: "post_office" },
  marketplace: { amenity: "marketplace" }, "λαικη": { amenity: "marketplace" },
  bakery: { shop: "bakery" }, bakeries: { shop: "bakery" }, "φουρνος": { shop: "bakery" },
  "αρτοποιειο": { shop: "bakery" },
  supermarket: { shop: "supermarket" }, supermarkets: { shop: "supermarket" },
  "σουπερ μαρκετ": { shop: "supermarket" },
  kiosk: { shop: "kiosk" }, "περιπτερο": { shop: "kiosk" },
  gym: { leisure: "fitness_centre" }, gyms: { leisure: "fitness_centre" },
  "fitness centre": { leisure: "fitness_centre" }, "fitness center": { leisure: "fitness_centre" },
  "γυμναστηριο": { leisure: "fitness_centre" },
  hotel: { tourism: "hotel" }, hotels: { tourism: "hotel" }, "ξενοδοχειο": { tourism: "hotel" },
};
const CATEGORY_MODIFIERS = new Set([
  "a", "an", "the", "some", "any", "near", "nearest", "closest", "close", "best", "good", "nice",
  "top", "cheap", "local", "open", "now", "me", "my", "to", "for", "around", "here", "academic",
  "university", "student", "students", "campus", "φοιτητικο", "φοιτητικη", "πανεπιστημιακο",
  "πανεπιστημιακη", "ακαδημαικο", "ακαδημαικη", "κοντα", "κοντινο", "κοντινη", "μου",
  "καλυτερο", "καλυτερη", "φτηνο", "φθηνη", "φθηνο", "πιο",
]);
function queryKey(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/ς/g, "σ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
export function categoryForQuery(query) {
  const key = queryKey(query);
  if (!key) return null;
  if (CATEGORY_TAGS[key]) return CATEGORY_TAGS[key];
  const words = key.split(" ");
  if (words.length < 2) return null;
  const hits = [...new Set(words.filter((w) => CATEGORY_TAGS[w]))];
  if (hits.length !== 1) return null;
  if (!words.filter((w) => w !== hits[0]).every((w) => CATEGORY_MODIFIERS.has(w))) return null;
  return CATEGORY_TAGS[hits[0]];
}

function overpassPlace(el, tagKey) {
  const t = el?.tags || {};
  const name = String(t.name || "").trim();
  const lat = Number(el?.lat ?? el?.center?.lat), lon = Number(el?.lon ?? el?.center?.lon);
  if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const street = [t["addr:street"], t["addr:housenumber"]].filter(Boolean).join(" ");
  const area = [
    t["addr:suburb"] || t["addr:neighbourhood"] || t["addr:quarter"],
    t["addr:city"] || t["addr:town"] || t["addr:village"],
  ].filter(Boolean).join(", ");
  const label = [name, street, area].filter(Boolean).join(", ");
  const address = [street, area].filter(Boolean).join(", ");
  return { name, label, address, lat, lon, category: tagKey };
}

async function overpassPlaces(tag, limit, cfg, near) {
  const [key, value] = Object.entries(tag)[0];
  const count = Math.min(50, Math.max(20, limit * 4));
  for (const radius of [2000, 8000]) {
    const q = `[out:json][timeout:8];(nwr(around:${radius},${near.lat},${near.lon})["${key}"="${value}"];);out center tags ${count};`;
    const u = new URL(cfg.overpass);
    u.searchParams.set("data", q);
    const data = await fetchJson(u, { timeoutMs: 10000 });
    const places = (Array.isArray(data?.elements) ? data.elements : [])
      .map((el) => overpassPlace(el, key)).filter(Boolean);
    if (places.length) return places;
  }
  return [];
}

async function nominatimSearch(query, limit, cfg, near = null) {
  const run = async ({ box = false } = {}) => {
    const u = new URL(cfg.nominatim + "/search");
    u.searchParams.set("format", "jsonv2");
    u.searchParams.set("limit", String(limit));
    u.searchParams.set("addressdetails", "1");
    u.searchParams.set("extratags", "1");
    u.searchParams.set("q", query);
    if (near) {
      // Bias to roughly 11 km around the user so "coffee" means nearby, not
      // whichever Greek town Nominatim ranks first globally.
      const d = 0.1;
      u.searchParams.set("viewbox", [near.lon - d, near.lat + d, near.lon + d, near.lat - d].join(","));
      if (box) u.searchParams.set("bounded", "1");
    }
    const data = await fetchJson(u, { timeoutMs: 8000 });
    return (Array.isArray(data) ? data : []).map(normalizeNominatim).filter(Boolean);
  };
  if (!near) return run();
  const local = await run({ box: true });
  return local.length ? local : run();
}

function parseRating(reviews) {
  if (!reviews || typeof reviews !== "object") return null;
  const rating = Number(reviews.rating);
  if (!isFinite(rating) || rating < 0 || rating > 5) return null;
  return rating;
}

async function callTool(name, args, cfg) {
  switch (name) {
    case "reverse_geocode": {
      if (!isFiniteNum(args.lat) || !isFiniteNum(args.lon)) throw new Error("lat and lon are required numbers");
      const u = new URL(cfg.nominatim + "/reverse");
      u.searchParams.set("format", "jsonv2");
      u.searchParams.set("lat", String(args.lat));
      u.searchParams.set("lon", String(args.lon));
      u.searchParams.set("zoom", "18");
      u.searchParams.set("addressdetails", "1");
      u.searchParams.set("extratags", "1");
      const data = await fetchJson(u, { timeoutMs: 8000 });
      const out = normalizeReverse(data);
      if (!out) throw new Error("no address found for those coordinates");
      if (args.lat !== undefined) out.lat = Number(args.lat);
      if (args.lon !== undefined) out.lon = Number(args.lon);
      return out;
    }
    case "search_places": {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) throw new Error("query is required");
      const limit = Math.max(1, Math.min(10, Math.trunc(Number(args.limit ?? 5)) || 5));
      const hasNear = args.near_lat !== undefined || args.near_lon !== undefined;
      if (hasNear && !(isFiniteNum(args.near_lat) && isFiniteNum(args.near_lon))) {
        throw new Error("near_lat and near_lon must both be numbers");
      }
      const near = hasNear ? { lat: args.near_lat, lon: args.near_lon } : null;
      const sortBy = args.sort_by ?? (near ? "distance" : "relevance");
      if (!["distance", "rating", "relevance"].includes(sortBy)) throw new Error("sort_by must be distance, rating or relevance");
      if (sortBy === "distance" && !near) throw new Error("distance sort needs near_lat and near_lon");
      let minRating = null;
      if (args.min_rating !== undefined) {
        minRating = Number(args.min_rating);
        if (!isFinite(minRating) || minRating < 0 || minRating > 5) throw new Error("min_rating must be a number 0..5");
      }

      // Generic category words ("cafeteria", "pharmacy", "bakery") search OSM
      // tags around the user. Literal name search is only the fallback.
      const category = near ? categoryForQuery(query) : null;
      let places = null;
      if (category) {
        try { places = await overpassPlaces(category, limit, cfg, near); }
        catch { places = null; }
      }
      if (!places || !places.length) places = await nominatimSearch(query, 10, cfg, near);
      if (near) places = places.map((p) => ({ ...p, distance: haversineMeters(near, p) }));

      let unratedCount = 0;
      let note = null;
      const wantRatings = minRating !== null || sortBy === "rating";
      if (wantRatings) {
        // maps-lookup serialises external calls behind one lock, so enrich
        // closest-first *sequentially* with a total deadline, not fan-out.
        // ponytail: 6 candidates hard cap; raise once lookup exposes a
        // reviews-only endpoint without contact/wiki waits.
        let candidates = [...places];
        if (near) candidates.sort((a, b) => a.distance - b.distance);
        candidates = candidates.slice(0, 6);
        const threshold = minRating ?? 0;
        const deadline = Date.now() + 12000;
        const kept = [];
        for (const p of candidates) {
          if (minRating !== null && sortBy !== "rating" && kept.length >= limit) break;
          const remaining = deadline - Date.now();
          if (remaining <= 250) { unratedCount++; continue; }
          try {
            const u = new URL(cfg.lookup + "/lookup");
            u.searchParams.set("name", p.name);
            u.searchParams.set("address", p.address);
            const data = await fetchJson(u, { timeoutMs: remaining });
            const rating = parseRating(data?.reviews);
            if (rating === null) { unratedCount++; continue; }
            if (rating >= threshold) {
              const out = { ...p, rating };
              const count = Number(data.reviews.count);
              if (isFinite(count)) out.ratingCount = count;
              if (data.reviews.source) out.ratingSource = String(data.reviews.source);
              kept.push(out);
            }
          } catch {
            unratedCount++;
          }
        }
        places = kept;
        if (!places.length && unratedCount > 0) {
          note = `No ratings were available for the closest ${unratedCount} places; cannot confirm a match.`;
        }
      }

      const withIdx = places.map((p, i) => ({ p, i }));
      if (sortBy === "distance") withIdx.sort((a, b) => a.p.distance - b.p.distance || a.i - b.i);
      else if (sortBy === "rating") withIdx.sort((a, b) => (b.p.rating ?? -1) - (a.p.rating ?? -1) || a.i - b.i);
      places = withIdx.slice(0, limit).map((x) => x.p);

      return {
        ...(wantRatings ? { unrated_count: unratedCount, ...(note ? { note } : {}) } : {}),
        places,
        ash_action: { app: APP_ID, type: "show_places", places },
      };
    }

    case "set_mode": {
      const mode = args.mode;
      if (!MODES.includes(mode)) throw new Error("mode must be auto, bicycle or pedestrian");
      return { mode, ash_action: { app: APP_ID, type: "set_mode", mode } };
    }

    case "set_route_options": {
      const flags = routeOptionFlags(args);
      const provided = routeOptionActionFlags(flags);
      if (!Object.keys(provided).length) throw new Error("provide avoid_highways and/or avoid_narrow_streets");
      return {
        route_options: provided,
        ash_action: { app: APP_ID, type: "set_route_options", ...provided },
      };
    }

    case "navigate":
    case "route_summary": {
      const flags = routeOptionFlags(args);
      const dest = await resolveDestination(args, cfg);
      const mode = args.mode ?? (name === "route_summary" ? "auto" : undefined);
      if (mode !== undefined && !MODES.includes(mode)) throw new Error("mode must be auto, bicycle or pedestrian");
      const from = isFiniteNum(args.from_lat) && isFiniteNum(args.from_lon)
        ? { lat: args.from_lat, lon: args.from_lon } : null;
      if (name === "route_summary") {
        if (!from || !inCoverage(from.lat, from.lon)) throw new Error("from_lat and from_lon inside Greece coverage are required");
        const route = await valhallaSummary(from, dest, mode, cfg, flags);
        return { destination: dest, route };
      }
      let route = null, routeError = null;
      if (from && inCoverage(from.lat, from.lon)) {
        try { route = await valhallaSummary(from, dest, mode || "auto", cfg, flags); }
        catch (e) { routeError = `routing unavailable: ${e.message}`; }
      }
      const action = {
        app: APP_ID, type: "navigate",
        destination: dest,
        ...(from && inCoverage(from.lat, from.lon) ? { start: { lat: from.lat, lon: from.lon, label: "My location" } } : {}),
        ...(args.mode !== undefined ? { mode: args.mode } : {}),
        ...routeOptionActionFlags(flags),
        ...(route ? { route } : {}),
      };
      return {
        destination: dest,
        ...(route ? { route } : {}),
        ...(routeError ? { route_error: routeError } : {}),
        ash_action: action,
      };
    }

    default:
      throw new Error("unknown tool");
  }
}

async function resolveDestination(args, cfg) {
  let dest;
  if (isFiniteNum(args.lat) && isFiniteNum(args.lon)) {
    const label = String(args.label || "").trim() || "Destination";
    dest = { name: label, label, lat: args.lat, lon: args.lon };
  } else {
    const place = typeof args.place === "string" ? args.place.trim() : "";
    if (!place) throw new Error("place or lat/lon required");
    // Greece-only bias: zip code / street noise is less likely to win abroad.
    const results = await nominatimSearch(place, 1, cfg);
    if (!results.length) throw new Error(`place not found: ${place}`);
    dest = results[0];
  }
  if (!inCoverage(dest.lat, dest.lon)) throw new Error("outside Greece coverage");
  return { name: dest.name, label: dest.label, lat: dest.lat, lon: dest.lon };
}

async function valhallaSummary(from, to, mode, cfg, opts = {}) {
  const costingOptions = costingOptionsFor(mode, opts);
  const data = await fetchJson(cfg.valhalla + "/route", {
    method: "POST", timeoutMs: 10000,
    body: {
      locations: [{ lat: from.lat, lon: from.lon }, { lat: to.lat, lon: to.lon }],
      costing: mode,
      directions_options: { units: "kilometers", language: "en-US" },
      ...(costingOptions ? { costing_options: costingOptions } : {}),
    },
  });
  const s = data?.trip?.summary;
  if (!s || !isFinite(s.length) || !isFinite(s.time)) throw new Error(data?.error || "no route found");
  return {
    distance_km: Math.round(s.length * 10) / 10,
    duration_min: Math.round(s.time / 60),
    mode,
  };
}

export const TOOLS = [
  {
    name: "reverse_geocode",
    description: "Reverse geocode coordinates to a postal address: street name, house number, area/neighbourhood, city, postcode, country. Use with the user's known lat/lon when asked where they are, what street/address they are on, or which area they are in.",
    inputSchema: {
      type: "object",
      properties: {
        lat: { type: "number", description: "Latitude" },
        lon: { type: "number", description: "Longitude" },
      },
      required: ["lat", "lon"],
    },
  },
  {
    name: "search_places",
    description: "Search places by name or generic category (e.g. 'cafeteria', 'cafe', 'pharmacy', 'restaurant'). With near_lat/near_lon, generic category terms search OSM tags around that point (not venues literally named like the category) and enable distance sort; min_rating filters to places whose rating is at least that value (places without a known rating are dropped and counted in unrated_count).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for" },
        near_lat: { type: "number" },
        near_lon: { type: "number" },
        min_rating: { type: "number", description: "0..5; only places rated at least this" },
        sort_by: { type: "string", enum: ["distance", "rating", "relevance"] },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "Default 5" },
      },
      required: ["query"],
    },
  },
  {
    name: "navigate",
    description: "Set the maps destination (and optional start/mode/route options) and start navigation in the maps app. Provide place to geocode or lat/lon. If from_lat/from_lon are known, the tool also returns driving/cycling/walking distance and duration. Route options apply to car/auto only: avoid_highways ('avoid highways', Greek 'χωρίς εθνική οδό') and avoid_narrow_streets ('avoid narrow streets', Greek 'μη με πας από τα στενά'; soft preference, not a guarantee). Pass false to turn an option off.",
    inputSchema: {
      type: "object",
      properties: {
        place: { type: "string", description: "Destination name or address to geocode" },
        lat: { type: "number" }, lon: { type: "number" }, label: { type: "string" },
        from_lat: { type: "number", description: "Current position latitude, if known" },
        from_lon: { type: "number", description: "Current position longitude, if known" },
        mode: { type: "string", enum: MODES },
        avoid_highways: { type: "boolean", description: "Avoid highways (auto only); 'χωρίς εθνική οδό'" },
        avoid_narrow_streets: { type: "boolean", description: "Avoid narrow streets (auto only, soft preference); 'μη με πας από τα στενά'" },
      },
    },
  },
  {
    name: "set_mode",
    description: "Switch travel mode in the maps app: auto, bicycle or pedestrian.",
    inputSchema: {
      type: "object",
      properties: { mode: { type: "string", enum: MODES } },
      required: ["mode"],
    },
  },
  {
    name: "route_summary",
    description: "Compute distance and duration to a destination without starting navigation. Needs the current position (from_lat, from_lon). Optional car-only route options: avoid_highways ('avoid highways', 'χωρίς εθνική οδό') and avoid_narrow_streets ('avoid narrow streets', 'μη με πας από τα στενά'; soft preference).",
    inputSchema: {
      type: "object",
      properties: {
        place: { type: "string" }, lat: { type: "number" }, lon: { type: "number" }, label: { type: "string" },
        from_lat: { type: "number" }, from_lon: { type: "number" },
        mode: { type: "string", enum: MODES, description: "Default auto" },
        avoid_highways: { type: "boolean", description: "Avoid highways (auto only)" },
        avoid_narrow_streets: { type: "boolean", description: "Avoid narrow streets (auto only, soft preference)" },
      },
      required: ["from_lat", "from_lon"],
    },
  },
  {
    name: "set_route_options",
    description: "Set driving route preferences in the maps app without navigating: avoid_highways for 'avoid highways' / 'χωρίς εθνική οδό', avoid_narrow_streets for 'avoid narrow streets' / 'μη με πας από τα στενά'. Pass false to turn an option off. Auto/car mode only; narrow-street avoidance is a soft preference (strongly prefers non-alley streets), not a guarantee.",
    inputSchema: {
      type: "object",
      properties: {
        avoid_highways: { type: "boolean", description: "Avoid highways (auto only)" },
        avoid_narrow_streets: { type: "boolean", description: "Avoid narrow streets (auto only, soft preference)" },
      },
      additionalProperties: false,
    },
  },
];

export async function handleRpc(msg, cfg) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  const ok = (result) => (isNotification ? null : { jsonrpc: "2.0", id, result });
  const fail = (code, message) => (isNotification ? null : { jsonrpc: "2.0", id, error: { code, message } });

  if (method === "initialize") {
    return ok({
      protocolVersion: params?.protocolVersion ?? "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "maps", version: "0.1.0" },
    });
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") return null;
  if (method === "ping") return ok({});
  if (method === "tools/list") return ok({ tools: TOOLS });
  if (method === "tools/call") {
    const tool = params?.name;
    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      if (!TOOLS.some((t) => t.name === tool)) throw new Error("unknown tool");
      const out = await callTool(tool, args, cfg);
      return ok({ content: [{ type: "text", text: JSON.stringify(out) }] });
    } catch (e) {
      return ok({ isError: true, content: [{ type: "text", text: JSON.stringify(toolError(e?.message || e)) }] });
    }
  }
  return fail(-32601, `method not found: ${method}`);
}

export function startStdio(cfg = configFromEnv()) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const res = await handleRpc(msg, cfg);
    if (res) process.stdout.write(JSON.stringify(res) + "\n");
  });
}

export function createHttpServer(cfg = configFromEnv()) {
  const expected = cfg.token ? Buffer.from("Bearer " + cfg.token) : null;
  const authorized = (req) => {
    if (!expected) return true;
    const got = Buffer.from(String(req.headers.authorization || ""));
    return got.length === expected.length && timingSafeEqual(got, expected);
  };
  const sendJson = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  };
  return http.createServer((req, res) => {
    const u = new URL(req.url, "http://mcp.local");
    if (u.pathname === "/health" && req.method === "GET") return sendJson(res, 200, { ok: true });
    if (u.pathname !== "/mcp") return sendJson(res, 404, { error: "not found" });
    if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); return sendJson(res, 405, { error: "method not allowed" }); }
    let size = 0, done = false;
    const chunks = [];
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > 256 * 1024) { done = true; sendJson(res, 413, { error: "body too large" }); req.resume(); return; }
      chunks.push(c);
    });
    req.on("end", async () => {
      if (done) return;
      let msg;
      try { msg = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return sendJson(res, 400, { error: "invalid JSON" }); }
      const batch = Array.isArray(msg) ? msg : [msg];
      const out = [];
      for (const m of batch) {
        const r = await handleRpc(m, cfg);
        if (r) out.push(r);
      }
      if (!out.length) { res.writeHead(202); return res.end(); }
      return sendJson(res, 200, Array.isArray(msg) ? out : out[0]);
    });
    req.on("error", () => { if (!done) { done = true; res.destroy(); } });
  });
}

export function startHttp(cfg = configFromEnv()) {
  const server = createHttpServer(cfg);
  return new Promise((resolve) => server.listen(cfg.httpPort, cfg.httpHost, () => resolve({ server, port: server.address().port })));
}

// Symlinked entrypoints (/etc/ash/maps-mcp.mjs -> /nix/store/...) resolve via realpath.
const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; } catch { return false; }
})();
if (isMain) {
  if (process.argv.includes("--http")) {
    const cfg = configFromEnv();
    startHttp(cfg).then(({ port }) => console.log(`maps-mcp http listening on ${cfg.httpHost}:${port}`)).catch((e) => {
      console.error(`maps-mcp http failed: ${e.message}`);
      process.exit(1);
    });
  } else {
    startStdio();
  }
}
