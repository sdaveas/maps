import assert from "node:assert";
import http from "node:http";
import { handleRpc, configFromEnv, normalizeNominatim, normalizeReverse, haversineMeters, inCoverage, createHttpServer, categoryForQuery } from "./maps-mcp.mjs";

// Stub Nominatim/Valhalla/lookup on ephemeral ports.
const state = {
  search: [], lookup: {}, route: null, routeStatus: 200, reverse: null, reverseStatus: 200,
  calls: { search: 0, lookup: 0, route: 0, reverse: 0 },
  lastRouteBody: null, lastSearchUrl: null, lastReverseUrl: null, overpass: [], lastOverpassQuery: null,
};
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (u.pathname === "/search") {
    state.calls.search++; state.lastSearchUrl = req.url;
    return send(200, state.search);
  }
  if (u.pathname === "/reverse") {
    state.calls.reverse++; state.lastReverseUrl = req.url;
    if (state.reverseStatus !== 200) return send(state.reverseStatus, { error: "reverse failed" });
    return send(200, state.reverse || {});
  }
  if (u.pathname === "/overpass") {
    state.lastOverpassQuery = u.searchParams.get("data");
    return send(200, { elements: state.overpass || [] });
  }
  if (u.pathname === "/lookup") {
    state.calls.lookup++;
    const name = u.searchParams.get("name");
    const v = state.lookup[name];
    if (v === "slow") return; // never answers; tests the 4s cap? too slow, use 500 below
    if (v === "err") return send(500, { error: "boom" });
    return send(200, v || { reviews: null });
  }
  if (u.pathname === "/route") {
    state.calls.route++;
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try { state.lastRouteBody = JSON.parse(body); } catch { state.lastRouteBody = body; }
      if (state.routeStatus !== 200) return send(state.routeStatus, { error: "no route" });
      return send(200, state.route);
    });
    return;
  }
  send(404, { error: "not found" });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const cfg = configFromEnv({ MAPS_NOMINATIM_URL: base, MAPS_VALHALLA_URL: base, MAPS_LOOKUP_URL: base, MAPS_OVERPASS_URL: base + "/overpass" });

const item = (name, lat, lon, extra = {}) => ({
  name, display_name: `${name}, ${extra.street || "Odos 1"}, Athens`, lat: String(lat), lon: String(lon),
  category: extra.category || "amenity", ...extra,
});
const call = async (name, args) => {
  const res = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, cfg);
  const payload = JSON.parse(res.result.content[0].text);
  return { isError: !!res.result.isError, payload };
};

// --- protocol basics ---
{
  const init = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, cfg);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, cfg), null);
  const list = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, cfg);
  assert.deepEqual(list.result.tools.map((t) => t.name), ["reverse_geocode", "search_places", "navigate", "set_mode", "route_summary", "set_route_options"]);
  const bad = await handleRpc({ jsonrpc: "2.0", id: 3, method: "nope" }, cfg);
  assert.equal(bad.error.code, -32601);
  const unk = await call("nope", {});
  assert.equal(unk.isError, true);
  assert.match(unk.payload.error, /unknown tool/);
}

// --- normalize + distance ---
{
  assert.equal(normalizeNominatim(item("Kafe Neon", 37.98, 23.72)).address, "Odos 1, Athens");
  assert.equal(normalizeNominatim({ display_name: "A, B", lat: "1", lon: "2" }).name, "A");
  assert.equal(normalizeNominatim({ name: "X", lat: "nan", lon: "2" }), null);
  assert.deepEqual(categoryForQuery("academic cafeteria"), { amenity: "cafe" });
  assert.deepEqual(categoryForQuery("Coffee Shop"), { amenity: "cafe" });
  assert.deepEqual(categoryForQuery("φαρμακείο"), { amenity: "pharmacy" });
  assert.deepEqual(categoryForQuery("bakery"), { shop: "bakery" });
  assert.equal(categoryForQuery("Cafe Uno 2007"), null);
  const rev = normalizeReverse({ display_name: "9 Odos 1, Athens, Greece", lat: "37.98", lon: "23.72", address: { house_number: "9", road: "Odos 1", suburb: "Zografou", municipality: "Athens", postcode: "157 73", country: "Greece" } });
  assert.deepEqual(rev, { display_name: "9 Odos 1, Athens, Greece", street: "Odos 1", house_number: "9", area: "Zografou", city: "Athens", postcode: "157 73", country: "Greece", lat: 37.98, lon: 23.72 });
  assert.equal(normalizeReverse({ address: { pedestrian: "Dionysiou Areopagitou" } }).street, "Dionysiou Areopagitou");
  assert.equal(normalizeReverse({}), null);
  const d = haversineMeters({ lat: 37.98, lon: 23.72 }, { lat: 37.99, lon: 23.72 });
  assert.ok(d > 1100 && d < 1120, `haversine ${d}`);
  assert.ok(inCoverage(37.98, 23.72) && !inCoverage(48.85, 2.35));
}

// --- reverse_geocode ---
{
  state.reverse = { display_name: "9 Odos 1, Zografou, Athens, Greece", lat: "37.98", lon: "23.72", address: { house_number: "9", road: "Odos 1", suburb: "Zografou", municipality: "Athens", postcode: "157 73", country: "Greece" } };
  const { isError, payload } = await call("reverse_geocode", { lat: 37.98, lon: 23.72 });
  assert.equal(isError, false);
  assert.equal(payload.street, "Odos 1");
  assert.equal(payload.house_number, "9");
  assert.equal(payload.area, "Zografou");
  assert.equal(payload.city, "Athens");
  assert.equal(payload.postcode, "157 73");
  assert.equal(payload.country, "Greece");
  assert.equal(payload.lat, 37.98);
  assert.equal(payload.lon, 23.72);
  const q = new URLSearchParams(state.lastReverseUrl.split("?")[1]);
  assert.equal(q.get("format"), "jsonv2");
  assert.equal(q.get("lat"), "37.98");
  assert.equal(q.get("lon"), "23.72");
  assert.equal(q.get("zoom"), "18");
  assert.equal(q.get("addressdetails"), "1");

  assert.equal((await call("reverse_geocode", { lat: 37.98 })).isError, true);
  assert.equal((await call("reverse_geocode", { lat: "x", lon: 1 })).isError, true);
  state.reverseStatus = 500;
  const fail = await call("reverse_geocode", { lat: 37.98, lon: 23.72 });
  assert.equal(fail.isError, true);
  state.reverseStatus = 200;
  state.reverse = {};
  const empty = await call("reverse_geocode", { lat: 37.98, lon: 23.72 });
  assert.equal(empty.isError, true);
  assert.match(empty.payload.error, /no address found/);
  state.reverse = null;
}

// --- search: near + distance sort, no min_rating means no lookup ---
{
  state.search = [item("Far Cafe", 37.99, 23.72), item("Near Cafe", 37.981, 23.72), item("Mid Cafe", 37.986, 23.72)];
  state.lookup = {}; state.calls = { search: 0, lookup: 0, route: 0 };
  state.lastSearchUrl = null;
  const { isError, payload } = await call("search_places", { query: "coffee", near_lat: 37.98, near_lon: 23.72, limit: 2 });
  assert.equal(isError, false);
  assert.deepEqual(payload.places.map((p) => p.name), ["Near Cafe", "Mid Cafe"]);
  assert.ok(payload.places[0].distance < payload.places[1].distance);
  assert.equal(state.calls.lookup, 0);
  assert.equal(payload.ash_action.type, "show_places");
  assert.equal(payload.ash_action.app, "maps.br3.space");
  assert.deepEqual(payload.ash_action.places, payload.places);
  assert.match(state.lastSearchUrl, /format=jsonv2/);
  assert.match(state.lastSearchUrl, /q=coffee/);
  // relevance keeps Nominatim order
  const rel = await call("search_places", { query: "coffee" });
  assert.deepEqual(rel.payload.places.map((p) => p.name), ["Far Cafe", "Near Cafe", "Mid Cafe"]);
  // near only one coordinate -> error
  const half = await call("search_places", { query: "coffee", near_lat: 37.98 });
  assert.equal(half.isError, true);
  // distance sort without near -> error
  const noNear = await call("search_places", { query: "coffee", sort_by: "distance" });
  assert.equal(noNear.isError, true);
}

// --- search: generic category uses Overpass tags around the user ---
{
  state.overpass = [
    { type: "node", id: 1, lat: 37.99, lon: 23.72, tags: { name: "Far Canteen", amenity: "cafe" } },
    { type: "way", id: 2, center: { lat: 37.981, lon: 23.72 }, tags: {
      name: "Near Canteen", amenity: "cafe", "addr:street": "Ηρώων Πολυτεχνείου", "addr:housenumber": "9", "addr:suburb": "Ζωγράφου",
    } },
  ];
  state.search = [];
  const { isError, payload } = await call("search_places", { query: "academic cafeteria", near_lat: 37.98, near_lon: 23.72, limit: 2 });
  assert.equal(isError, false);
  assert.deepEqual(payload.places.map((p) => p.name), ["Near Canteen", "Far Canteen"]);
  assert.equal(payload.places[0].label, "Near Canteen, Ηρώων Πολυτεχνείου 9, Ζωγράφου");
  assert.match(state.lastOverpassQuery, /around:2000,37\.98,23\.72/);
  assert.match(state.lastOverpassQuery, /\["amenity"="cafe"\]/);
  assert.equal(payload.ash_action.type, "show_places");
  state.overpass = [];
}

// --- search: min_rating strict, unrated dropped + counted, note when empty ---
{
  state.search = [
    item("A", 37.9801, 23.72), item("B", 37.9802, 23.72), item("C", 37.9803, 23.72), item("D", 37.9804, 23.72),
  ];
  state.lookup = {
    A: { reviews: { rating: "4.6", count: 320, source: "Tripadvisor" } },
    B: { reviews: { rating: "4.2", count: 80, source: "Tripadvisor" } },
    C: { reviews: null },
    D: "err",
  };
  state.calls.lookup = 0;
  const { payload } = await call("search_places", { query: "coffee", near_lat: 37.98, near_lon: 23.72, min_rating: 4.5 });
  assert.deepEqual(payload.places.map((p) => p.name), ["A"]);
  assert.equal(payload.places[0].rating, 4.6);
  assert.equal(payload.places[0].ratingCount, 320);
  assert.equal(payload.places[0].ratingSource, "Tripadvisor");
  assert.equal(payload.unrated_count, 2);
  assert.equal(payload.ash_action.places[0].name, "A");
  assert.ok(!("_rating" in payload.places[0]));
  // nobody qualifies and some lack ratings -> note, empty places
  state.lookup = { A: { reviews: null }, B: { reviews: null }, C: { reviews: null }, D: { reviews: null } };
  const empty = await call("search_places", { query: "coffee", near_lat: 37.98, near_lon: 23.72, min_rating: 4.5 });
  assert.deepEqual(empty.payload.places, []);
  assert.equal(empty.payload.unrated_count, 4);
  assert.match(empty.payload.note, /No ratings were available/);
  // rating sort picks best among enriched
  state.lookup = {
    A: { reviews: { rating: "4.1" } }, B: { reviews: { rating: "4.8" } },
    C: { reviews: { rating: "4.6" } }, D: { reviews: { rating: "4.7" } },
  };
  const rated = await call("search_places", { query: "coffee", near_lat: 37.98, near_lon: 23.72, min_rating: 4.0, sort_by: "rating", limit: 3 });
  assert.deepEqual(rated.payload.places.map((p) => p.name), ["B", "D", "C"]);
  // sort_by rating without min_rating still enriches and reports unrated
  state.lookup = { A: { reviews: null }, B: { reviews: { rating: "4.8" } } };
  const pure = await call("search_places", { query: "coffee", near_lat: 37.98, near_lon: 23.72, sort_by: "rating" });
  assert.equal(pure.payload.places[0].name, "B");
  assert.equal(pure.payload.unrated_count, 3);
  // invalid min_rating
  assert.equal((await call("search_places", { query: "x", min_rating: 9 })).isError, true);
}

// --- navigate: geocode + valhalla summary + action ---
{
  state.search = [item("Kafe Neon", 37.98, 23.72)];
  state.route = { trip: { summary: { length: 5.24, time: 780 } } };
  state.routeStatus = 200;
  const { isError, payload } = await call("navigate", {
    place: "Kafe Neon", from_lat: 37.97, from_lon: 23.71, mode: "auto",
  });
  assert.equal(isError, false);
  assert.equal(payload.destination.name, "Kafe Neon");
  assert.deepEqual(payload.route, { distance_km: 5.2, duration_min: 13, mode: "auto" });
  assert.equal(payload.ash_action.type, "navigate");
  assert.equal(payload.ash_action.app, "maps.br3.space");
  assert.equal(payload.ash_action.mode, "auto");
  assert.deepEqual(payload.ash_action.start, { lat: 37.97, lon: 23.71, label: "My location" });
  assert.deepEqual(payload.ash_action.destination, { name: "Kafe Neon", label: payload.destination.label, lat: 37.98, lon: 23.72 });
  assert.equal(state.lastRouteBody.costing, "auto");
  assert.equal(state.lastRouteBody.locations.length, 2);
  // coords, no from -> no start, no route, no mode key
  const coords = await call("navigate", { lat: 37.98, lon: 23.72, label: "Home" });
  assert.deepEqual(coords.payload.ash_action, {
    app: "maps.br3.space", type: "navigate", destination: { name: "Home", label: "Home", lat: 37.98, lon: 23.72 },
  });
  // routing failure does not fail navigate
  state.routeStatus = 500;
  const rfail = await call("navigate", { place: "Kafe Neon", from_lat: 37.97, from_lon: 23.71 });
  assert.equal(rfail.isError, false);
  assert.match(rfail.payload.route_error, /routing unavailable/);
  assert.equal(rfail.payload.ash_action.route, undefined);
  state.routeStatus = 200;
  // outside bbox rejected
  const outside = await call("navigate", { lat: 48.85, lon: 2.35, label: "Paris", from_lat: 48.85, from_lon: 2.35 });
  assert.equal(outside.isError, true);
  assert.match(outside.payload.error, /outside Greece/);
  // bad mode
  assert.equal((await call("navigate", { lat: 37.98, lon: 23.72, mode: "plane" })).isError, true);
  // not found
  state.search = [];
  const nf = await call("navigate", { place: "Nowhere" });
  assert.match(nf.payload.error, /place not found/);
  assert.equal(nf.isError, true);
  // out-of-coverage from is ignored, not an error
  const farFrom = await call("navigate", { lat: 37.98, lon: 23.72, from_lat: 0, from_lon: 0 });
  assert.equal(farFrom.isError, false);
  assert.equal(farFrom.payload.ash_action.start, undefined);
}

// --- set_mode ---
{
  const ok = await call("set_mode", { mode: "pedestrian" });
  assert.deepEqual(ok.payload, { mode: "pedestrian", ash_action: { app: "maps.br3.space", type: "set_mode", mode: "pedestrian" } });
  assert.equal((await call("set_mode", { mode: "boat" })).isError, true);
}

// --- route_summary: no action, requires from, valhalla error surfaces ---
{
  state.search = [item("Kafe Neon", 37.98, 23.72)];
  state.route = { trip: { summary: { length: 2.0, time: 240 } } };
  state.routeStatus = 200;
  const ok = await call("route_summary", { place: "Kafe Neon", from_lat: 37.97, from_lon: 23.71, mode: "pedestrian" });
  assert.deepEqual(ok.payload.route, { distance_km: 2, duration_min: 4, mode: "pedestrian" });
  assert.equal(ok.payload.ash_action, undefined);
  assert.equal((await call("route_summary", { place: "Kafe Neon" })).isError, true);
  state.routeStatus = 500;
  const err = await call("route_summary", { lat: 37.98, lon: 23.72, from_lat: 37.97, from_lon: 23.71 });
  assert.equal(err.isError, true);
  assert.match(err.payload.error, /no route/);
}

// --- route options: set_route_options + navigate/route_summary flags ---
{
  state.search = [item("Kafe Neon", 37.98, 23.72)];
  state.route = { trip: { summary: { length: 6.0, time: 900 } } };
  state.routeStatus = 200;
  // partial update sends only provided key
  const one = await call("set_route_options", { avoid_highways: true });
  assert.equal(one.isError, false);
  assert.deepEqual(one.payload, {
    route_options: { avoid_highways: true },
    ash_action: { app: "maps.br3.space", type: "set_route_options", avoid_highways: true },
  });
  // explicit false preserved
  const off = await call("set_route_options", { avoid_highways: false, avoid_narrow_streets: false });
  assert.deepEqual(off.payload.route_options, { avoid_highways: false, avoid_narrow_streets: false });
  assert.deepEqual(off.payload.ash_action, {
    app: "maps.br3.space", type: "set_route_options", avoid_highways: false, avoid_narrow_streets: false,
  });
  // no args and bad type
  const none = await call("set_route_options", {});
  assert.equal(none.isError, true);
  assert.match(none.payload.error, /provide avoid_highways/);
  const badType = await call("set_route_options", { avoid_narrow_streets: "yes" });
  assert.equal(badType.isError, true);
  assert.match(badType.payload.error, /boolean/);

  // navigate sends auto costing_options and carries flags in ash_action
  const nav = await call("navigate", {
    place: "Kafe Neon", from_lat: 37.97, from_lon: 23.71, avoid_highways: true, avoid_narrow_streets: true,
  });
  assert.equal(nav.isError, false);
  assert.deepEqual(state.lastRouteBody.costing_options, {
    auto: { use_highways: 0, use_living_streets: 0, alley_factor: 5 },
  });
  assert.equal(nav.payload.ash_action.avoid_highways, true);
  assert.equal(nav.payload.ash_action.avoid_narrow_streets, true);

  // explicit false carried, only active flags emitted to Valhalla
  const navFalse = await call("navigate", {
    place: "Kafe Neon", from_lat: 37.97, from_lon: 23.71, avoid_highways: false, avoid_narrow_streets: true,
  });
  assert.equal(navFalse.payload.ash_action.avoid_highways, false);
  assert.equal(navFalse.payload.ash_action.avoid_narrow_streets, true);
  assert.deepEqual(state.lastRouteBody.costing_options, {
    auto: { use_living_streets: 0, alley_factor: 5 },
  });

  // no flags -> no costing_options key
  const navPlain = await call("navigate", { place: "Kafe Neon", from_lat: 37.97, from_lon: 23.71 });
  assert.equal(navPlain.isError, false);
  assert.equal("costing_options" in state.lastRouteBody, false);

  // bicycle/pedestrian ignore flags
  const bike = await call("navigate", {
    place: "Kafe Neon", from_lat: 37.97, from_lon: 23.71, mode: "bicycle",
    avoid_highways: true, avoid_narrow_streets: true,
  });
  assert.equal(bike.isError, false);
  assert.equal("costing_options" in state.lastRouteBody, false);
  assert.equal(bike.payload.ash_action.mode, "bicycle");

  // bad flag type rejected
  const badNav = await call("navigate", { lat: 37.98, lon: 23.72, avoid_highways: "yes" });
  assert.equal(badNav.isError, true);
  assert.match(badNav.payload.error, /boolean/);

  // route_summary sends flags, no ash_action
  const sum = await call("route_summary", {
    place: "Kafe Neon", from_lat: 37.97, from_lon: 23.71, avoid_highways: true,
  });
  assert.equal(sum.isError, false);
  assert.equal(sum.payload.ash_action, undefined);
  assert.deepEqual(state.lastRouteBody.costing_options, { auto: { use_highways: 0 } });
  const sumWalk = await call("route_summary", {
    place: "Kafe Neon", from_lat: 37.97, from_lon: 23.71, mode: "pedestrian", avoid_highways: true,
  });
  assert.equal(sumWalk.isError, false);
  assert.equal("costing_options" in state.lastRouteBody, false);
}

// --- streamable-HTTP transport ---
{
  const httpCfg = { ...cfg, token: "secret-token" };
  const srv = createHttpServer(httpCfg);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const hbase = `http://127.0.0.1:${srv.address().port}`;
  const rpc = (body, headers = {}) => fetch(hbase + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer secret-token", ...headers },
    body: JSON.stringify(body),
  });
  const health = await fetch(hbase + "/health");
  assert.equal(health.status, 200);

  const noAuth = await fetch(hbase + "/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(noAuth.status, 401);
  const wrongAuth = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: "Bearer nope" });
  assert.equal(wrongAuth.status, 401);

  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.status, 200);
  assert.match(init.headers.get("content-type"), /application\/json/);
  const initBody = await init.json();
  assert.equal(initBody.result.protocolVersion, "2025-03-26");
  assert.equal(initBody.result.serverInfo.name, "maps");

  const note = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(note.status, 202);

  const list = await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
  assert.ok(list.result.tools.some((t) => t.name === "reverse_geocode"));

  state.reverse = { display_name: "9 Odos 1, Athens", address: { road: "Odos 1", house_number: "9" } };
  const callRes = await (await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "reverse_geocode", arguments: { lat: 37.98, lon: 23.72 } } })).json();
  assert.equal(callRes.result.isError, undefined);
  assert.equal(JSON.parse(callRes.result.content[0].text).street, "Odos 1");

  const missing = await (await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope", arguments: {} } })).json();
  assert.equal(missing.result.isError, true);

  const badJson = await fetch(hbase + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer secret-token" }, body: "{" });
  assert.equal(badJson.status, 400);
  const notFound = await fetch(hbase + "/other");
  assert.equal(notFound.status, 404);

  // default config has empty token => no auth required
  const openSrv = createHttpServer({ ...cfg, token: "" });
  await new Promise((r) => openSrv.listen(0, "127.0.0.1", r));
  const openRes = await fetch(`http://127.0.0.1:${openSrv.address().port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
  assert.equal(openRes.status, 200);
  assert.deepEqual((await openRes.json()).result, {});
  srv.close(); openSrv.close();
}

server.close();
console.log("maps-mcp.test.mjs OK");
