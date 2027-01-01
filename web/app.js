import * as maplibregl from './vendor/maplibre-gl.mjs';
import { decodePolyline6, haversineMeters } from './polyline6.js';
export { decodePolyline6 };

const BBOX = { minLon: 19.0, minLat: 34.5, maxLon: 30.0, maxLat: 42.0 };
const MODE_LABEL = { auto: 'Car', bicycle: 'Bike', pedestrian: 'Walk' };
const $ = (id) => document.getElementById(id);
const els = {};
let map = null, tileFile = null;
let start = null, dest = null, mode = 'auto';
let route = null; // {coords,cum,total,maneuvers:[{instruction,along,lengthKm,time}],summaryKm,summaryTime}
let startMarker = null, destMarker = null, gpsMarker = null;
let searchSeq = 0, reverseSeq = 0, routeSeq = 0, rerouteSeq = 0;
let searchCtrl = null, reverseCtrl = null, routeCtrl = null, rerouteCtrl = null;
let routePending = false;
let searchTimer = null, searchHadResults = false;
let placeCardPlace = null;
let placeLookup = null;
let lookupSeq = 0, lookupCtrl = null;
const SESSION_KEY = 'maps-session';
const RECENT_KEY = 'maps-recent-searches';
const FAVOURITES_KEY = 'maps-favourites';
const RECENT_LIMIT = 5;
let searchTarget = 'dest'; // 'dest' | 'start'
let listMode = 'search'; // 'search' | 'suggest' | 'favorites'
let recentPlaces = [], favouritePlaces = [];
const AUDIO_PREFS_KEY = 'maps-nav-audio';
const ROUTE_OPTS_KEY = 'maps-route-opts';
let routeOpts = { avoidHighways: false, avoidNarrowStreets: false };
const nav = {
  active: false, watchId: null, wakeLock: null, currentDist: 0, maneuverIdx: 0,
  spoken: new Set(), prefetched: new Set(), offRouteCount: 0, lastRerouteAt: 0, rerouting: false, lastFix: null,
  detached: false, gpsError: false, audio: { ping: false, talk: true }, audioCtx: null,
};
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

// ---------- theme ----------
// Explicit choice in localStorage['maps-theme'] ('light'|'dark'); absent = follow system.
const THEME_KEY = 'maps-theme';
const THEME_COLORS = { light: '#f7f5f1', dark: '#12161d' };
const ROUTE_COLORS = {
  light: { casing: '#ffffff', line: '#0b57d0' },
  dark: { casing: '#0b1220', line: '#7ab3ff' },
};
// Dash patterns are scaled by line width in MapLibre, so each layer's pattern
// is normalized to the route line width to keep casing/traffic aligned.
const ROUTE_LINE_WIDTH = 8;
const ROUTE_DASH = {
  auto: null, // solid
  bicycle: [2, 2], // dashed
  pedestrian: [0, 2], // dotted (round caps)
};
let currentTheme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
let themeStyleSeq = 0;
function storedTheme() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : null;
  } catch { return null; }
}
function systemTheme() {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function resolvedTheme() { return storedTheme() || systemTheme(); }
function applyTheme(theme, { persist = false } = {}) {
  currentTheme = theme === 'dark' ? 'dark' : 'light';
  if (persist) { try { localStorage.setItem(THEME_KEY, currentTheme); } catch { /* storage blocked: session-only */ } }
  const root = document.documentElement;
  root.dataset.theme = currentTheme;
  root.style.colorScheme = currentTheme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[currentTheme]);
  document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
    ?.setAttribute('content', currentTheme === 'dark' ? 'black-translucent' : 'default');
  if (els.themeToggle) {
    const dark = currentTheme === 'dark';
    const label = dark ? 'Switch to light mode' : 'Switch to dark mode';
    els.themeToggle.setAttribute('aria-label', label);
    els.themeToggle.setAttribute('title', label);
    els.themeToggle.setAttribute('aria-pressed', String(dark));
  }
}
async function switchMapStyle(theme) {
  if (!map || !tileFile) return;
  const mySeq = ++themeStyleSeq;
  let style;
  try { style = await loadStyle(tileFile, theme); } catch { return; } // keep current style on failure
  if (mySeq !== themeStyleSeq || !map) return; // stale: user toggled again meanwhile
  map.setStyle(style);
  const tryInstall = () => {
    if (mySeq !== themeStyleSeq) { map.off('styledata', tryInstall); return; }
    // Both must succeed before detaching: routes under traffic, traffic under labels.
    const timelineOk = installTimelineLayers();
    const routesOk = installRouteLayers();
    const trafficOk = installTrafficLayer();
    if (trafficOk && routesOk && timelineOk) map.off('styledata', tryInstall);
  };
  map.on('styledata', tryInstall);
  tryInstall();
}
function setTheme(theme, { persist = false } = {}) {
  applyTheme(theme, { persist });
  if (map) switchMapStyle(currentTheme);
}

// ---------- traffic overlay (opt-in; tiles proxied same-origin) ----------
// Explicit preference in localStorage['maps-traffic']; only 'on' enables.
const TRAFFIC_KEY = 'maps-traffic';
let trafficOn = false;
function loadTrafficPref() {
  try { trafficOn = localStorage.getItem(TRAFFIC_KEY) === 'on'; } catch { trafficOn = false; }
}
function applyTrafficButton() {
  if (!els.trafficToggle) return;
  const label = trafficOn ? 'Hide traffic' : 'Show traffic';
  els.trafficToggle.setAttribute('aria-pressed', String(trafficOn));
  els.trafficToggle.setAttribute('aria-label', label);
  els.trafficToggle.setAttribute('title', label);
}
function applyTrafficAttribution() {
  if (els.tomtomYear) els.tomtomYear.textContent = String(new Date().getFullYear());
}
function openAttribDialog() {
  if (els.attribDialog && !els.attribDialog.open) els.attribDialog.showModal?.();
}
// The always-visible MapLibre attribution bar is also the copyright dialog trigger.
function wireAttributionDialog() {
  const attrib = map?.getContainer().querySelector('.maplibregl-ctrl-attrib');
  if (!attrib || attrib.dataset.attribWired) return;
  attrib.dataset.attribWired = '1';
  attrib.tabIndex = 0;
  attrib.title = 'Map data attribution and copyright notices';
  attrib.setAttribute('aria-label', 'Map data attribution and copyright notices');
  attrib.setAttribute('aria-haspopup', 'dialog');
  attrib.setAttribute('aria-controls', 'attrib-dialog');
  attrib.addEventListener('click', (e) => {
    if (!e.target.closest?.('a')) openAttribDialog();
  });
  attrib.addEventListener('keydown', (e) => {
    if (e.target === attrib && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      openAttribDialog();
    }
  });
}
// Keep the traffic toggle reachable during navigation/arrival by moving it into the HUD stack.
function placeTrafficToggle() {
  const btn = els.trafficToggle, inNav = document.body.classList.contains('navigating') || document.body.classList.contains('arrived');
  if (!btn) return;
  if (inNav && els.navActionRow) {
    if (btn.parentElement !== els.navActionRow) els.navActionRow.insertBefore(btn, els.navAshVoiceBtn || els.navAudioBtn || null);
  } else if (!inNav && els.topbar && btn.parentElement !== els.topbar) {
    els.topbar.insertBefore(btn, els.themeToggle || null);
  }
}
function firstSymbolId() {
  const layers = map?.getStyle()?.layers || [];
  return layers.find((l) => l.type === 'symbol')?.id;
}
function trafficBeforeId() {
  // Traffic flow sits under the route layers so the blue route line stays clean
  // and the colored route traffic stripe overlays its center.
  if (map?.getLayer('route-casing')) return 'route-casing';
  return firstSymbolId();
}
function trafficTileUrl() {
  return `${location.origin}/traffic/flow/${currentTheme}/{z}/{x}/{y}.png`;
}
function installTrafficLayer() {
  if (!trafficOn) return true; // off: intentional no-op
  if (!map || !map.getStyle()) return false;
  try {
    const url = trafficTileUrl();
    if (!map.getSource('tomtom-traffic')) {
      map.addSource('tomtom-traffic', {
        type: 'raster', tileSize: 256, maxzoom: 22, tiles: [url],
        attribution: 'Traffic © TomTom',
      });
    } else {
      map.getSource('tomtom-traffic').setTiles?.([url]);
    }
    if (!map.getLayer('traffic-flow')) {
      const layer = { id: 'traffic-flow', type: 'raster', source: 'tomtom-traffic' };
      const beforeId = trafficBeforeId();
      if (beforeId) map.addLayer(layer, beforeId); else map.addLayer(layer);
    } else {
      // Above route lines, under labels.
      const beforeId = trafficBeforeId();
      if (beforeId) map.moveLayer('traffic-flow', beforeId);
      else map.moveLayer('traffic-flow');
    }
    applyTrafficAttribution();
    return true;
  } catch { applyTrafficAttribution(); return false; }
}
function removeTrafficLayer() {
  if (map && map.getStyle()) {
    try { if (map.getLayer('traffic-flow')) map.removeLayer('traffic-flow'); } catch { /* style busy */ }
    try { if (map.getSource('tomtom-traffic')) map.removeSource('tomtom-traffic'); } catch { /* style busy */ }
  }
  applyTrafficAttribution();
}
function syncTrafficLayer() {
  if (trafficOn) {
    installTrafficLayer();
    scheduleRouteTraffic();
  } else {
    removeTrafficLayer();
    clearRouteTraffic();
  }
  applyTrafficAttribution();
}
function setTraffic(on, { persist = false } = {}) {
  trafficOn = Boolean(on);
  if (persist) {
    try { localStorage.setItem(TRAFFIC_KEY, trafficOn ? 'on' : 'off'); } catch { /* storage blocked */ }
  }
  applyTrafficButton();
  syncTrafficLayer();
}

// Waze-style route traffic coloring: sample the same-origin TomTom flow raster
// near the route geometry and overlay colored line segments. Visualization
// only; Valhalla routing/ETA/rerouting remain static-speed based.
const TRAFFIC_ROUTE_COLORS = {
  green: '#22c55e', orange: '#f59e0b', red: '#ef4444', darkred: '#b91c1c',
};
const TRAFFIC_SAMPLE_ZOOM = 15;
const TRAFFIC_SAMPLE_TILE = 256;
const TRAFFIC_SAMPLE_RADIUS = 8;
let routeTrafficSeq = 0;
let routeTrafficAbort = null;
let routeTrafficClasses = [];

function clearRouteTraffic() {
  routeTrafficSeq++;
  routeTrafficAbort?.abort();
  routeTrafficAbort = null;
  routeTrafficClasses = [];
  if (!map || !map.getStyle()) return;
  try { map.getSource('route-traffic')?.setData(emptyRouteGeoJSON()); } catch { /* style busy */ }
}
function flowTileClass(r, g, b, a) {
  if (a < 80) return null;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max < 70) return null;
  const d = max - min;
  if (!d || d / max < 0.3) return null;
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h >= 70 && h <= 180) return 'green';
  if (h > 20 && h < 70) return 'orange';
  if (h <= 20 || h >= 330) return max < 165 ? 'darkred' : 'red';
  return null;
}
function sampleFlowClass(tiles, key, px, py, radius) {
  const data = tiles.get(key);
  if (!data) return null;
  let best = null, bestD = Infinity;
  const r2 = radius * radius;
  const x0 = Math.max(0, px - radius), x1 = Math.min(TRAFFIC_SAMPLE_TILE - 1, px + radius);
  const y0 = Math.max(0, py - radius), y1 = Math.min(TRAFFIC_SAMPLE_TILE - 1, py + radius);
  for (let y = y0; y <= y1; y++) {
    const dy = y - py;
    for (let x = x0; x <= x1; x++) {
      const dx = x - px, dist = dx * dx + dy * dy;
      if (dist > r2 || dist >= bestD) continue;
      const i = (y * TRAFFIC_SAMPLE_TILE + x) * 4;
      const cls = flowTileClass(data[i], data[i + 1], data[i + 2], data[i + 3]);
      if (cls) { best = cls; bestD = dist; }
    }
  }
  return best;
}
async function loadTrafficTile(theme, z, tx, ty, signal) {
  const url = `${location.origin}/traffic/flow/${theme}/${z}/${tx}/${ty}.png`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  let image = null;
  if (typeof createImageBitmap === 'function') {
    try { image = await createImageBitmap(blob); } catch { image = null; }
  }
  if (!image) {
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = objUrl;
      await img.decode();
      image = img;
    } finally { URL.revokeObjectURL(objUrl); }
  }
  const canvas = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(TRAFFIC_SAMPLE_TILE, TRAFFIC_SAMPLE_TILE)
    : Object.assign(document.createElement('canvas'), { width: TRAFFIC_SAMPLE_TILE, height: TRAFFIC_SAMPLE_TILE });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image, 0, 0);
  if (typeof image.close === 'function') image.close();
  return ctx.getImageData(0, 0, TRAFFIC_SAMPLE_TILE, TRAFFIC_SAMPLE_TILE).data;
}
function routeTrafficRuns(coords, classes) {
  const features = [];
  const pushRun = (start, end, t) => {
    if (end <= start) return;
    features.push({
      type: 'Feature', properties: { t },
      geometry: { type: 'LineString', coordinates: coords.slice(start, end + 1).map((c) => [c.lon, c.lat]) },
    });
  };
  let runStart = -1, runClass = null;
  for (let i = 0; i < coords.length - 1; i++) {
    const cls = classes[i] || classes[i + 1] || null;
    if (cls !== runClass) {
      if (runClass) pushRun(runStart, i, runClass);
      runStart = cls ? i : -1;
      runClass = cls;
    }
  }
  if (runClass) pushRun(runStart, coords.length - 1, runClass);
  return features;
}
function scheduleRouteTraffic() {
  clearRouteTraffic();
  if (!trafficOn || !route?.coords?.length || route.coords.length < 2) return;
  if (!map || !map.getStyle() || !map.getSource('route-traffic')) return;
  const coords = route.coords;
  const theme = currentTheme;
  const seq = routeTrafficSeq;
  const ctrl = new AbortController();
  routeTrafficAbort = ctrl;
  const z = TRAFFIC_SAMPLE_ZOOM, n = 2 ** z;
  const points = coords.map((c) => {
    const lat = Math.max(-85.05112878, Math.min(85.05112878, c.lat));
    const rad = lat * Math.PI / 180;
    const wx = (c.lon + 180) / 360 * n;
    const wy = (1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2 * n;
    const tx = Math.floor(wx), ty = Math.floor(wy);
    return {
      key: `${tx},${ty}`, tx, ty,
      px: Math.floor((wx - tx) * TRAFFIC_SAMPLE_TILE),
      py: Math.floor((wy - ty) * TRAFFIC_SAMPLE_TILE),
    };
  });
  const keys = [...new Set(points.map((p) => p.key))];
  (async () => {
    const tiles = new Map();
    let next = 0;
    const worker = async () => {
      while (next < keys.length && !ctrl.signal.aborted) {
        const key = keys[next++];
        if (ctrl.signal.aborted) return;
        const [tx, ty] = key.split(',').map(Number);
        try {
          const data = await loadTrafficTile(theme, z, tx, ty, ctrl.signal);
          if (!ctrl.signal.aborted) tiles.set(key, data);
        } catch (e) {
          if (e?.name === 'AbortError') return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, keys.length) }, worker));
    if (ctrl.signal.aborted || seq !== routeTrafficSeq || !trafficOn) return;
    const classes = points.map((p) => sampleFlowClass(tiles, p.key, p.px, p.py, TRAFFIC_SAMPLE_RADIUS));
    for (let i = 1; i < classes.length - 1; i++) {
      if (classes[i] && classes[i - 1] === classes[i + 1] && classes[i] !== classes[i - 1]) classes[i] = classes[i - 1];
    }
    const features = routeTrafficRuns(coords, classes);
    const src = map?.getSource('route-traffic');
    if (!src) return;
    src.setData({ type: 'FeatureCollection', features });
    routeTrafficClasses = features.map((f) => f.properties.t);
  })().catch(() => { /* sampling failure: keep the base route line */ });
}

function inCoverage(lat, lon) {
  return lat >= BBOX.minLat && lat <= BBOX.maxLat && lon >= BBOX.minLon && lon <= BBOX.maxLon;
}
function fmtDistKm(km) {
  if (!isFinite(km) || km == null) return '';
  if (km < 1) return `${Math.round(km * 1000)} m`;
  return km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`;
}
function fmtTime(s) {
  if (!isFinite(s) || s == null) return '';
  s = Math.round(s);
  if (s < 60) return `${s} sec`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}
function coordLabel(lat, lon) { return `${lat.toFixed(5)}, ${lon.toFixed(5)}`; }

// ---------- recent + favourite places (localStorage) ----------
function placeKey(p) { return `${Number(p.lat).toFixed(5)},${Number(p.lon).toFixed(5)}`; }
function firstTagValue(v) { return String(v ?? '').split(';')[0].trim(); }
function cleanPhone(v) {
  const s = firstTagValue(v);
  if (!s || !/\d/.test(s)) return '';
  const digits = s.replace(/[^\d+]/g, '');
  return digits.length >= 3 ? s : '';
}
function cleanWebsite(v) {
  let s = firstTagValue(v);
  if (!s) return '';
  if (s.startsWith('//')) s = 'https:' + s;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
  } catch { return ''; }
}
function aliasFold(v) {
  return String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/ς/g, 'σ').trim();
}
function normalizeAliases(raw) {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,;|]/);
  const out = [], seen = new Set();
  for (const item of list) {
    const s = String(item || '').trim().replace(/\s+/g, ' ');
    if (!s) continue;
    const f = aliasFold(s);
    if (seen.has(f)) continue;
    seen.add(f); out.push(s);
    if (out.length >= 12) break;
  }
  return out;
}
function normalizePlace(raw, fallbackLabel = '') {
  const lat = Number(raw?.lat ?? raw?.latitude);
  const lon = Number(raw?.lon ?? raw?.longitude ?? raw?.lng);
  if (!isFinite(lat) || !isFinite(lon)) return null;
  const label = String(raw?.label ?? raw?.display_name ?? raw?.name ?? fallbackLabel ?? '').trim() || coordLabel(lat, lon);
  const rawName = String(raw?.name ?? '').trim();
  let name, address;
  if (typeof raw?.address === 'string') {
    name = rawName || label;
    address = raw.address.trim();
  } else if (rawName && label.startsWith(rawName)) {
    name = rawName;
    address = label.slice(rawName.length).replace(/^,\s*/, '');
  } else {
    const comma = label.indexOf(', ');
    if (comma > 0) { name = label.slice(0, comma); address = label.slice(comma + 2); }
    else { name = label; address = ''; }
  }
  const rawType = String(raw?.type ?? '').trim().replace(/_/g, ' ');
  const rawClass = String(raw?.addresstype ?? raw?.category ?? '').trim().replace(/_/g, ' ');
  const kind = String(raw?.kind ?? '').trim().replace(/_/g, ' ')
    || (rawType && rawType !== 'yes' && rawType !== 'administrative' ? rawType : rawClass || rawType);
  const tags = raw?.extratags && typeof raw.extratags === 'object' ? raw.extratags : {};
  const phone = cleanPhone(raw?.phone || tags.phone || tags['contact:phone'] || tags['contact:mobile'] || '');
  const website = cleanWebsite(raw?.website || tags.website || tags['contact:website'] || tags.url || '');
  const place = { lat, lon, label, name, address, kind };
  if (phone) place.phone = phone;
  if (website) place.website = website;
  const aliases = normalizeAliases(raw?.aliases);
  if (aliases.length) place.aliases = aliases;
  return place;
}
function loadStoredPlaces(key, limit = 0) {
  let raw = [];
  try { raw = JSON.parse(localStorage.getItem(key) || '[]'); } catch { raw = []; }
  if (!Array.isArray(raw)) return [];
  const seen = new Set(), out = [];
  for (const item of raw) {
    const p = normalizePlace(item);
    if (!p || !inCoverage(p.lat, p.lon)) continue;
    const k = placeKey(p);
    if (seen.has(k)) continue;
    seen.add(k); out.push(p);
    if (limit && out.length >= limit) break;
  }
  return out;
}
function saveStoredPlaces(key, places) {
  try { localStorage.setItem(key, JSON.stringify(places)); } catch { /* session-only */ }
}
function loadSearchData() {
  recentPlaces = loadStoredPlaces(RECENT_KEY, RECENT_LIMIT);
  favouritePlaces = loadStoredPlaces(FAVOURITES_KEY);
}
function addRecentPlace(place) {
  const p = normalizePlace(place);
  if (!p || !inCoverage(p.lat, p.lon)) return;
  const k = placeKey(p);
  recentPlaces = [p, ...recentPlaces.filter((x) => placeKey(x) !== k)].slice(0, RECENT_LIMIT);
  saveStoredPlaces(RECENT_KEY, recentPlaces);
}
function isFavourite(place) {
  const k = placeKey(place);
  return favouritePlaces.some((x) => placeKey(x) === k);
}
function toggleFavourite(place) {
  const p = normalizePlace(place);
  if (!p || !inCoverage(p.lat, p.lon)) return false;
  const k = placeKey(p);
  const was = isFavourite(p);
  favouritePlaces = was
    ? favouritePlaces.filter((x) => placeKey(x) !== k)
    : [p, ...favouritePlaces.filter((x) => placeKey(x) !== k)];
  saveStoredPlaces(FAVOURITES_KEY, favouritePlaces);
  void syncAliasesToServer();
  return !was;
}

// Fetch helper: own AbortController + timeout, caller can abort jointly.
function timedFetch(url, opts = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  const onOuterAbort = () => ctrl.abort();
  if (opts.signal) opts.signal.addEventListener('abort', onOuterAbort, { once: true });
  const p = fetch(url, { ...opts, signal: ctrl.signal })
    .finally(() => { clearTimeout(timer); opts.signal?.removeEventListener('abort', onOuterAbort); });
  p.timedOut = () => timedOut;
  return p;
}
function networkErrorText(err, timedOut, what) {
  if (err?.name === 'AbortError') return timedOut ? `${what} timed out. Try again.` : null; // stale/aborted: silent
  if (!navigator.onLine || err instanceof TypeError) return `You appear to be offline — ${what} needs the map server connection.`;
  return `${what} failed. Try again.`;
}
function showError(msg) {
  if (!msg) return;
  els.errorText.textContent = msg;
  els.errorBox.hidden = false;
}
function clearError() { els.errorBox.hidden = true; els.errorText.textContent = ''; }
function setSearchStatus(msg) { els.searchStatus.textContent = msg || ''; }

// ---------- markers / route drawing ----------
function makeMarker(kind, lngLat) {
  const el = document.createElement('div');
  el.className = `mk mk-${kind}`;
  return new maplibregl.Marker({ element: el }).setLngLat([lngLat.lon, lngLat.lat]);
}
function syncPeekHeight() {
  if (!els.panel || els.panel.hidden) return;
  const h = Math.ceil(els.panel.getBoundingClientRect().height);
  if (h > 0) document.documentElement.style.setProperty('--peek-h', `${h}px`);
}
function syncPlaceHeight() {
  if (!els.placeCard || els.placeCard.hidden) return;
  const h = Math.ceil(els.placeCard.getBoundingClientRect().height);
  if (h > 0) document.documentElement.style.setProperty('--place-h', `${h}px`);
}
function renderPlaceContactActions(p) {
  const title = p.name || p.label;
  const tel = p.phone ? p.phone.replace(/[^\d+]/g, '') : '';
  for (const el of [els.placeCall, els.placeResCall].filter(Boolean)) {
    if (tel) {
      el.href = `tel:${tel}`;
      el.hidden = false;
      el.setAttribute('aria-label', `Call ${title}`);
      el.title = `Call ${p.phone}`;
    } else {
      el.hidden = true;
      el.removeAttribute('href');
      el.removeAttribute('title');
    }
  }
  let host = '', website = '';
  if (p.website) {
    website = p.website;
    try { host = new URL(website).hostname.replace(/^www\./, ''); } catch { /* keep fallback */ }
  }
  for (const el of [els.placeWebsite, els.placeResWebsite].filter(Boolean)) {
    if (website) {
      el.href = website;
      el.hidden = false;
      el.setAttribute('aria-label', `Open ${title} website (${host || 'website'})`);
      el.title = `Open ${host || 'website'} (new tab)`;
    } else {
      el.hidden = true;
      el.removeAttribute('href');
      el.removeAttribute('title');
    }
  }
}
function openPlaceDetailsDialog({ title, text, linkLabel = '', linkHref = '' }) {
  if (!els.placeDetailsDialog) return;
  els.placeDetailsTitle.textContent = title || '';
  els.placeDetailsText.textContent = text || '';
  const link = els.placeDetailsLink;
  if (link) {
    if (linkHref && /^https:\/\/[a-z-]+\.wikipedia\.org\//.test(linkHref)) {
      link.href = linkHref;
      link.textContent = linkLabel || 'Open on Wikipedia';
      link.setAttribute('aria-label', `${link.textContent} (opens in new tab)`);
      link.hidden = false;
    } else {
      link.hidden = true;
      link.removeAttribute('href');
      link.removeAttribute('aria-label');
      link.textContent = '';
    }
  }
  if (!els.placeDetailsDialog.open) els.placeDetailsDialog.showModal?.();
}
function formatReviews(reviews) {
  const parts = [`★ ${reviews.rating}`];
  if (reviews.count != null) parts.push(`${reviews.count} ${reviews.count === 1 ? 'review' : 'reviews'}`);
  if (reviews.source) parts.push(String(reviews.source));
  return parts.join(' · ');
}
function openPlaceReviewsDialog() {
  const reviews = placeLookup?.reviews;
  if (!reviews?.rating) return;
  openPlaceDetailsDialog({ title: 'Reviews', text: formatReviews(reviews) });
}
function openPlaceWikiDialog() {
  const info = placeLookup;
  if (!info?.wiki) return;
  const title = info.wiki.title || 'Wikipedia';
  const fallback = `Open the Wikipedia article for ${placeCardPlace?.name || placeCardPlace?.label || 'this place'}.`;
  openPlaceDetailsDialog({
    title,
    text: info.summary || fallback,
    linkLabel: 'Read on Wikipedia',
    linkHref: info.wiki.url,
  });
}
function resetPlaceLookup() {
  lookupCtrl?.abort();
  lookupCtrl = null;
  lookupSeq++;
  placeLookup = null;
  if (els.placeDetailsDialog?.open) els.placeDetailsDialog.close();
  if (els.placeDetailsTitle) els.placeDetailsTitle.textContent = '';
  if (els.placeDetailsText) els.placeDetailsText.textContent = '';
  if (els.placeDetailsLink) {
    els.placeDetailsLink.hidden = true;
    els.placeDetailsLink.removeAttribute('href');
    els.placeDetailsLink.textContent = '';
  }
  if (els.placeResources) els.placeResources.hidden = true;
  if (els.placeResReviews) { els.placeResReviews.hidden = true; els.placeResReviews.removeAttribute('aria-label'); els.placeResReviews.title = ''; }
  if (els.placeResWiki) { els.placeResWiki.hidden = true; els.placeResWiki.removeAttribute('aria-label'); els.placeResWiki.title = ''; }
  if (els.placeLookupStatus) { els.placeLookupStatus.hidden = true; els.placeLookupStatus.textContent = ''; }
  if (els.placeLookupBtn) {
    els.placeLookupBtn.hidden = false;
    els.placeLookupBtn.disabled = false;
    els.placeLookupBtn.removeAttribute('aria-busy');
    const label = els.placeLookupBtn.querySelector('span');
    if (label) label.textContent = 'Look up details';
  }
}
function applyLookupResult(place, data) {
  const title = place.name || place.label;
  const basePhone = place._basePhone || '';
  const baseWebsite = place._baseWebsite || '';
  const lookupPhone = cleanPhone(data?.phone || '');
  const lookupWebsite = cleanWebsite(data?.website || '');
  const phoneFound = !!lookupPhone;
  const siteFound = !!lookupWebsite;
  const nextPhone = lookupPhone || basePhone;
  const nextWebsite = lookupWebsite || baseWebsite;
  if (nextPhone) place.phone = nextPhone; else delete place.phone;
  if (nextWebsite) place.website = nextWebsite; else delete place.website;
  if (dest && dest.lat === place.lat && dest.lon === place.lon) {
    if (nextPhone) dest.phone = nextPhone; else delete dest.phone;
    if (nextWebsite) dest.website = nextWebsite; else delete dest.website;
  }
  const reviews = data?.reviews;
  const validReviews = reviews?.rating
    ? { rating: String(reviews.rating), count: reviews.count ?? null, source: reviews.source ? String(reviews.source) : '' }
    : null;
  const wiki = data?.wiki;
  const validWiki = wiki && /^https:\/\/[a-z-]+\.wikipedia\.org\//.test(String(wiki.url || ''))
    ? { title: String(wiki.title || ''), url: String(wiki.url), lang: String(wiki.lang || '') }
    : null;
  if (!phoneFound && !siteFound && !validReviews && !validWiki && data?.contact_ok === false) {
    if (els.placeLookupBtn) els.placeLookupBtn.hidden = false;
    if (els.placeLookupStatus) {
      els.placeLookupStatus.textContent = 'Lookup service unreachable right now. Try again shortly.';
      els.placeLookupStatus.hidden = false;
    }
    syncPlaceHeight();
    return;
  }
  placeLookup = { reviews: validReviews, wiki: validWiki, summary: String(data?.summary || '').trim() };
  renderPlaceContactActions(place);
  if (els.placeCall) els.placeCall.hidden = true;
  if (els.placeWebsite) els.placeWebsite.hidden = true;
  if (els.placeLookupBtn) els.placeLookupBtn.hidden = true;
  if (els.placeResources) els.placeResources.hidden = false;
  if (els.placeResReviews) {
    if (validReviews) {
      els.placeResReviews.hidden = false;
      els.placeResReviews.setAttribute('aria-label', `Reviews for ${title} (${validReviews.rating})`);
      els.placeResReviews.title = `Reviews: ★ ${validReviews.rating}`;
    } else {
      els.placeResReviews.hidden = true;
    }
  }
  if (els.placeResWiki) {
    if (validWiki) {
      els.placeResWiki.hidden = false;
      els.placeResWiki.setAttribute('aria-label', `Wikipedia summary for ${title}`);
      els.placeResWiki.title = validWiki.title ? `Wikipedia: ${validWiki.title}` : 'Wikipedia summary';
    } else {
      els.placeResWiki.hidden = true;
    }
  }
  const status = !phoneFound && !siteFound && !validReviews && !validWiki
    ? 'No phone, website, reviews or Wikipedia page found.'
    : '';
  if (els.placeLookupStatus) {
    els.placeLookupStatus.textContent = status;
    els.placeLookupStatus.hidden = !status;
  }
  syncPlaceHeight();
}
async function lookupPlaceDetails() {
  const place = placeCardPlace;
  if (!place || !els.placeLookupBtn || els.placeLookupBtn.disabled) return;
  lookupCtrl?.abort();
  const seq = ++lookupSeq;
  const ctrl = new AbortController();
  lookupCtrl = ctrl;
  const label = els.placeLookupBtn.querySelector('span');
  els.placeLookupBtn.disabled = true;
  els.placeLookupBtn.setAttribute('aria-busy', 'true');
  if (label) label.textContent = 'Looking up…';
  if (els.placeLookupStatus) { els.placeLookupStatus.hidden = true; els.placeLookupStatus.textContent = ''; }
  syncPlaceHeight();
  let timedOut = false;
  try {
    const params = new URLSearchParams({ name: place.name || place.label, address: place.address || '' });
    const p = timedFetch(`/lookup/?${params}`, { signal: ctrl.signal, headers: { Accept: 'application/json' } }, 45000);
    let res;
    try { res = await p; } catch (e) { timedOut = p.timedOut(); throw e; }
    if (seq !== lookupSeq || placeCardPlace !== place) return;
    if (!res.ok) throw new Error(`lookup HTTP ${res.status}`);
    const data = await res.json();
    if (seq !== lookupSeq || placeCardPlace !== place) return;
    applyLookupResult(place, data);
  } catch {
    if (seq !== lookupSeq || placeCardPlace !== place) return;
    if (els.placeResources) els.placeResources.hidden = true;
    if (els.placeLookupBtn) els.placeLookupBtn.hidden = false;
    if (els.placeLookupStatus) {
      els.placeLookupStatus.hidden = false;
      els.placeLookupStatus.textContent = timedOut
        ? 'Lookup timed out. Try again.'
        : (navigator.onLine ? 'Lookup failed. Try again.' : 'You appear to be offline — lookup needs the map server connection.');
    }
    syncPlaceHeight();
  } finally {
    if (seq === lookupSeq && placeCardPlace === place) {
      els.placeLookupBtn.disabled = false;
      els.placeLookupBtn.removeAttribute('aria-busy');
      if (label) label.textContent = 'Look up details';
    }
  }
}
function hidePlaceCard() {
  if (!els.placeCard || els.placeCard.hidden) return;
  resetPlaceLookup();
  placeCardPlace = null;
  els.placeCard.hidden = true;
  document.body.classList.remove('place-open');
}
function showPlaceCard(place) {
  if (!els.placeCard) return;
  resetPlaceLookup();
  const p = normalizePlace(place) || place;
  p._basePhone = p.phone || '';
  p._baseWebsite = p.website || '';
  placeCardPlace = p;
  const title = p.name || p.label;
  els.placeName.textContent = title;
  els.placeAddress.textContent = p.address || '';
  els.placeAddress.hidden = !p.address;
  const meta = [];
  if (p.kind) meta.push(p.kind.charAt(0).toUpperCase() + p.kind.slice(1));
  if (start) meta.push(`${fmtDistKm(haversineMeters(start, p) / 1000)} away`);
  if (!meta.length) meta.push(coordLabel(p.lat, p.lon));
  els.placeMeta.textContent = meta.join(' · ');
  renderPlaceContactActions(p);
  const shortAddr = String(p.address || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 3).join(', ');
  const searchQuery = [title, shortAddr].filter(Boolean).join(', ') || coordLabel(p.lat, p.lon);
  if (els.placeGoogle) {
    els.placeGoogle.href = `https://www.google.com/search?q=${encodeURIComponent(searchQuery)}`;
    els.placeGoogle.setAttribute('aria-label', `Search ${title} on Google (opens in new tab)`);
    els.placeGoogle.title = `Search ${title} on Google`;
  }
  els.placeCard.hidden = false;
  document.body.classList.add('place-open');
  syncPlaceHeight();
}
function syncPlannerChrome() {
  const panelOpen = !!els.panel && !els.panel.hidden;
  const trip = nav.active || document.body.classList.contains('navigating') || document.body.classList.contains('arrived');
  document.body.classList.toggle('planner-open', panelOpen && !trip);
  // Navigate icon opens the Start/Destination sheet once a destination is chosen and the sheet is closed.
  if (els.openPlannerBtn) els.openPlannerBtn.hidden = !dest || panelOpen || trip;
  if (panelOpen && !trip) syncPeekHeight();
}
function setPanelOpen(open) {
  if (!els.panel) return;
  if (open) {
    if (els.timelinePanel && !els.timelinePanel.hidden) setTimelineOpen(false);
    hidePlaceCard();
  }
  if (!open) cancelStartSearch();
  els.panel.hidden = !open;
  if (!open) setSheetOpen(false);
  refreshEndpointUI();
  updateStartNavBtn();
}
function refreshEndpointUI() {
  els.startLabel.textContent = start ? start.label : 'Not set';
  els.startLabel.title = start ? start.label : '';
  els.startLabel.classList.toggle('is-placeholder', !start);
  els.destLabel.textContent = dest ? dest.label : 'Not set — tap the map or search';
  els.destLabel.title = dest ? dest.label : '';
  els.destLabel.classList.toggle('is-placeholder', !dest);
  if (els.swapEndpoints) els.swapEndpoints.disabled = !start || !dest;
  if (els.mapHint) {
    const needStart = !start && !!dest;
    els.mapHint.hidden = !(needStart || (start && !dest));
    els.mapHint.textContent = needStart
      ? 'Choose a start — search or pick My location.'
      : 'Tap anywhere on the map to set the destination.';
  }
  syncPlannerChrome();
}
function setStart(p) {
  start = p;
  if (startMarker) startMarker.remove();
  if (start) startMarker = makeMarker('start', start).addTo(map);
  refreshEndpointUI();
}
function setDest(p) {
  dest = p;
  if (destMarker) destMarker.remove();
  if (dest) destMarker = makeMarker('dest', dest).addTo(map);
  refreshEndpointUI();
}
function emptyRouteGeoJSON() { return { type: 'FeatureCollection', features: [] }; }
function routeDashArray(costing, width = ROUTE_LINE_WIDTH) {
  const dash = ROUTE_DASH[costing];
  if (!dash) return null;
  return dash.map((v) => Number((v * ROUTE_LINE_WIDTH / width).toFixed(3)));
}
function applyRouteLineStyle(costing) {
  if (!map || !map.getStyle()) return;
  for (const [id, width] of [['route-casing', 12], ['route-line', ROUTE_LINE_WIDTH], ['route-traffic-line', 3.5]]) {
    if (map.getLayer(id)) map.setPaintProperty(id, 'line-dasharray', routeDashArray(costing, width));
  }
}
function drawRoute() {
  if (!map || !map.getSource('route')) return;
  applyRouteLineStyle(route?.costing || 'auto');
  if (!route) {
    map.getSource('route').setData(emptyRouteGeoJSON());
    clearRouteTraffic();
    return;
  }
  map.getSource('route').setData({
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: route.coords.map((c) => [c.lon, c.lat]) },
  });
  scheduleRouteTraffic();
}
// Install route source/layers exactly once per style; returns false until style is ready.
function installRouteLayers() {
  if (!map || !map.getStyle()) return false;
  if (map.getSource('route')) { drawRoute(); return true; }
  try {
    const c = ROUTE_COLORS[currentTheme] || ROUTE_COLORS.light;
    map.addSource('route', { type: 'geojson', data: emptyRouteGeoJSON() });
    map.addSource('route-traffic', { type: 'geojson', data: emptyRouteGeoJSON() });
    const beforeId = firstSymbolId();
    const addOpts = beforeId ? [beforeId] : [];
    map.addLayer({ id: 'route-casing', type: 'line', source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': c.casing, 'line-width': 12, 'line-opacity': 0.9 } }, ...addOpts);
    map.addLayer({ id: 'route-line', type: 'line', source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': c.line, 'line-width': 8 } }, ...addOpts);
    map.addLayer({ id: 'route-traffic-line', type: 'line', source: 'route-traffic',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        // Inner stripe: route stays blue-edged and recognizable; traffic color fills the middle.
        'line-width': 3.5,
        'line-color': ['match', ['get', 't'],
          'green', TRAFFIC_ROUTE_COLORS.green,
          'orange', TRAFFIC_ROUTE_COLORS.orange,
          'red', TRAFFIC_ROUTE_COLORS.red,
          'darkred', TRAFFIC_ROUTE_COLORS.darkred,
          c.line],
      } }, ...addOpts);
    // Order: traffic flow, route casing, route line, colored route traffic, labels.
    if (map.getLayer('traffic-flow')) map.moveLayer('traffic-flow', 'route-casing');
  } catch { return false; }
  drawRoute();
  return true;
}
function clearRouteDisplay() {
  route = null;
  drawRoute();
  els.routeSummary.textContent = 'Plan a trip to see the route here.';
  els.turns.hidden = true;
  els.turnList.replaceChildren();
  updateStartNavBtn();
}
function updateStartNavBtn() {
  els.startNavBtn.disabled = !route || nav.active;
  els.startNavBtn.hidden = nav.active;
  els.stopNavBtn.hidden = !nav.active;
  syncWalkButton();
}
function syncWalkButton() {
  const btn = els.navWalkBtn;
  if (!btn) return;
  const driving = nav.active && mode === 'auto' && !document.body.classList.contains('arrived');
  btn.hidden = !driving;
  const fix = nav.lastFix;
  btn.disabled = !(driving && fix && inCoverage(fix.lat, fix.lon));
}
function applyModeButtons() {
  document.querySelectorAll('.mode-btn').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.mode === mode));
  });
}
function askStartWalking() {
  if (!nav.active || mode !== 'auto' || document.body.classList.contains('arrived')) return;
  const fix = nav.lastFix;
  if (!fix || !inCoverage(fix.lat, fix.lon)) return;
  if (!els.walkConfirmDialog || typeof els.walkConfirmDialog.showModal !== 'function') { startWalking(); return; }
  if (!els.walkConfirmDialog.open) els.walkConfirmDialog.showModal();
}
async function startWalking() {
  if (!nav.active || mode !== 'auto' || document.body.classList.contains('arrived')) return;
  const fix = nav.lastFix;
  if (!fix || !inCoverage(fix.lat, fix.lon)) return;
  const from = { lat: fix.lat, lon: fix.lon, label: 'My location' };
  stopNavigation();
  mode = 'pedestrian';
  applyModeButtons();
  searchTarget = 'dest';
  updateSearchModeUi();
  setStart(from);
  clearRouteDisplay();
  await requestRoute({ autoStartWalking: true });
}

// ---------- routing ----------
function buildRouteFromTrip(trip, costing, opts = routeOpts) {
  const coords = [], cum = [], maneuvers = [];
  let total = 0, prev = null;
  for (const leg of trip.legs || []) {
    const legCoords = decodePolyline6(leg.shape || '');
    const legStartCumCount = cum.length ? cum.length - 1 : 0; // index of joint point
    const legStartDist = cum.length ? cum[cum.length - 1] : 0;
    legCoords.forEach((c, i) => {
      if (i === 0 && prev && haversineMeters(prev, c) < 0.01) return;
      if (prev) total += haversineMeters(prev, c);
      coords.push(c); cum.push(total); prev = c;
    });
    for (const m of leg.maneuvers || []) {
      if (!m.instruction) continue; // omit null instructions
      const idx = Number.isInteger(m.begin_shape_index) ? m.begin_shape_index : 0;
      const clamped = Math.max(0, Math.min(idx, legCoords.length - 1));
      // distance along this leg up to clamped shape point
      let legDist = 0;
      for (let i = 1; i <= clamped; i++) legDist += haversineMeters(legCoords[i - 1], legCoords[i]);
      const streetNames = Array.isArray(m.street_names) ? m.street_names.filter(Boolean) : [];
      const onto = /onto\s+(.+?)\.?$/.exec(m.instruction || '');
      maneuvers.push({
        instruction: m.instruction,
        type: typeof m.type === 'number' ? m.type : null,
        street: streetNames.join(', ') || (onto ? onto[1].trim() : ''),
        verbal: m.verbal_pre_transition_instruction || m.verbal_succinct_transition_instruction || m.instruction,
        exit: typeof m.roundabout_exit_count === 'number' ? m.roundabout_exit_count : null,
        bearingAfter: typeof m.bearing_after === 'number' ? m.bearing_after : null,
        along: (legStartCumCount ? legStartDist : 0) + legDist,
        lengthKm: typeof m.length === 'number' ? m.length : null,
        time: typeof m.time === 'number' ? m.time : null,
      });
    }
  }
  maneuvers.sort((a, b) => a.along - b.along);
  return {
    coords, cum, total, maneuvers,
    summaryKm: trip.summary?.length ?? null, summaryTime: trip.summary?.time ?? null, costing,
    routeOpts: { avoidHighways: opts.avoidHighways === true, avoidNarrowStreets: opts.avoidNarrowStreets === true },
  };
}
function renderRouteSummary() {
  if (!route) return;
  const d = fmtDistKm(route.summaryKm ?? route.total / 1000);
  const t = fmtTime(route.summaryTime);
  const usedOpts = route.routeOpts || {};
  const optSuffix = route.costing === 'auto'
    ? [usedOpts.avoidHighways && 'avoid highways', usedOpts.avoidNarrowStreets && 'avoid narrow streets'].filter(Boolean).join(', ')
    : '';
  els.routeSummary.textContent = `${MODE_LABEL[route.costing] || route.costing} · ${d}${t ? ' · ' + t : ''}${optSuffix ? ` · ${optSuffix}` : ''}`;
  const list = els.turnList;
  list.replaceChildren();
  for (const m of route.maneuvers) {
    const li = document.createElement('li');
    li.textContent = m.instruction;
    const meta = [fmtDistKm(m.lengthKm), fmtTime(m.time)].filter(Boolean).join(' · ');
    if (meta) { const s = document.createElement('span'); s.className = 'turn-meta'; s.textContent = meta; li.appendChild(s); }
    list.appendChild(li);
  }
  els.turns.hidden = route.maneuvers.length === 0;
  if (!els.turns.hidden) els.turns.open = true; // turns visible immediately when the sheet/panel is open
}
// Bottom-sheet state (mobile); no-op visually on desktop where the body is always shown.
function setSheetOpen(open) {
  if (!els.panel || !els.sheetToggle) return;
  els.panel.classList.toggle('sheet-open', open);
  els.sheetToggle.setAttribute('aria-expanded', String(open));
  els.sheetToggle.setAttribute('aria-label', open ? 'Collapse trip planner' : 'Expand trip planner');
}
function fitRoute() {
  if (!map || !route || !route.coords.length) return;
  const b = new maplibregl.LngLatBounds();
  for (const c of route.coords) b.extend([c.lon, c.lat]);
  map.fitBounds(b, { padding: overlayPadding(), duration: reducedMotion() ? 0 : 600, maxZoom: 16 });
}
// Padding from the actual visible overlays: floating search bar on top, bottom sheet
// (mobile) or side panel (desktop) / nav HUD otherwise.
function overlayPadding() {
  const pad = { top: 76, bottom: 16, left: 16, right: 16 };
  const topRect = els.topbar?.getBoundingClientRect();
  if (topRect && topRect.height) pad.top = Math.ceil(topRect.bottom + 10);
  if (document.body.classList.contains('navigating') || document.body.classList.contains('arrived')) {
    // #nav-hud is a full-viewport overlay: measure the actual cards, never the overlay rect.
    const turnCard = els.navTurnCard?.getBoundingClientRect();
    if (turnCard && turnCard.height) pad.top = Math.ceil(turnCard.bottom + 10);
    const bottomRow = els.navBottomRow?.getBoundingClientRect();
    if (bottomRow && bottomRow.height) pad.bottom = Math.ceil(window.innerHeight - bottomRow.top + 10);
    return pad;
  }
  for (const el of [els.panel, els.timelinePanel]) {
    const rect = el?.getBoundingClientRect();
    if (!rect || !rect.height || !rect.width) continue;
    if (window.innerWidth >= 720) {
      pad.left = Math.max(pad.left, Math.ceil(rect.right + 10));
      pad.top = Math.max(pad.top, Math.ceil(rect.top + 10));
    } else {
      pad.bottom = Math.max(pad.bottom, Math.ceil(window.innerHeight - rect.top + 10));
    }
  }
  return pad;
}
// Route options map to Valhalla costing_options for car only.
// avoidNarrowStreets is a soft preference (alley_factor), not a guarantee.
function costingOptionsFor(costing) {
  if (costing !== 'auto') return undefined;
  const auto = {};
  if (routeOpts.avoidHighways) auto.use_highways = 0;
  if (routeOpts.avoidNarrowStreets) { auto.use_living_streets = 0; auto.alley_factor = 5; }
  return Object.keys(auto).length ? { auto } : undefined;
}
function loadRouteOpts() {
  try {
    const v = JSON.parse(localStorage.getItem(ROUTE_OPTS_KEY) || 'null');
    if (v && typeof v === 'object') {
      routeOpts = { avoidHighways: v.avoidHighways === true, avoidNarrowStreets: v.avoidNarrowStreets === true };
    }
  } catch { /* storage blocked/corrupt: defaults */ }
}
function saveRouteOpts() {
  try { localStorage.setItem(ROUTE_OPTS_KEY, JSON.stringify(routeOpts)); } catch { /* session-only */ }
}
function applyRouteOptButtons() {
  els.optHighways?.setAttribute('aria-pressed', String(routeOpts.avoidHighways));
  els.optNarrow?.setAttribute('aria-pressed', String(routeOpts.avoidNarrowStreets));
}
function setRouteOptsFromFlags(flags) {
  let changed = false;
  if (typeof flags?.avoid_highways === 'boolean' && routeOpts.avoidHighways !== flags.avoid_highways) {
    routeOpts = { ...routeOpts, avoidHighways: flags.avoid_highways }; changed = true;
  }
  if (typeof flags?.avoid_narrow_streets === 'boolean' && routeOpts.avoidNarrowStreets !== flags.avoid_narrow_streets) {
    routeOpts = { ...routeOpts, avoidNarrowStreets: flags.avoid_narrow_streets }; changed = true;
  }
  if (changed) saveRouteOpts();
  applyRouteOptButtons();
  return changed;
}
function recomputeRouteForOpts() {
  if (!start || !dest || mode !== 'auto') return; // flags are auto-only
  rerouteCtrl?.abort(); rerouteSeq++;
  if (nav.active) {
    if (nav.lastFix) { rerouteFrom(nav.lastFix, { force: true, quiet: true }); return; }
    requestRoute();
  } else if (route || routePending) {
    if (route) clearRouteDisplay();
    requestRoute();
  }
}
function toggleRouteOpt(key) {
  routeOpts = { ...routeOpts, [key]: !routeOpts[key] };
  saveRouteOpts();
  applyRouteOptButtons();
  recomputeRouteForOpts();
}
async function fetchRoute(from, to, costing, signal, timeoutMs = 25000) {
  const costingOptions = costingOptionsFor(costing);
  const p = timedFetch('/valhalla/route', {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      locations: [{ lat: from.lat, lon: from.lon }, { lat: to.lat, lon: to.lon }],
      costing, directions_options: { units: 'kilometers', language: 'en-US' },
      ...(costingOptions ? { costing_options: costingOptions } : {}),
    }),
  }, timeoutMs);
  let res;
  try { res = await p; } catch (e) { e.timedOut = p.timedOut(); throw e; }
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) {
    const msg = data?.error || (data?.error_code != null ? `Routing error (${data.error_code})` : null) ||
      (data?.status_code != null ? `Routing error (${data.status_code})` : null) || `Routing failed (HTTP ${res.status}).`;
    throw new Error(msg);
  }
  if (data?.error || data?.error_code != null || data?.status_code != null) {
    throw new Error(data.error || `Routing error (${data.error_code ?? data.status_code}).`);
  }
  return data;
}
function validateTrip(data) {
  const trip = data?.trip;
  if (!trip?.legs?.length || !trip.legs.some((l) => (l.maneuvers || []).length)) {
    throw new Error('No route found between these points. Try different start or destination.');
  }
  if (!trip.legs.some((l) => l.shape)) throw new Error('No route found between these points. Try different start or destination.');
  return trip;
}
async function requestRoute({ autoStartWalking = false } = {}) {
  if (!start || !dest) { clearRouteDisplay(); return; }
  if (!inCoverage(start.lat, start.lon) || !inCoverage(dest.lat, dest.lon)) {
    showError('Start or destination is outside Greece coverage (19.0–30.0°E, 34.5–42.0°N).');
    clearRouteDisplay(); return;
  }
  routeCtrl?.abort();
  const ctrl = new AbortController(); routeCtrl = ctrl;
  const mySeq = ++routeSeq;
  routePending = true;
  clearError();
  els.routeLoading.textContent = 'Finding route…';
  updateStartNavBtn();
  try {
    const opts = { ...routeOpts };
    const data = await fetchRoute(start, dest, mode, ctrl.signal);
    if (mySeq !== routeSeq) return; // stale
    const trip = validateTrip(data);
    route = buildRouteFromTrip(trip, mode, opts);
    if (!route.coords || route.coords.length < 2) throw new Error('No route found between these points. Try different start or destination.');
    if (nav.active) { nav.currentDist = 0; nav.maneuverIdx = 0; nav.spoken.clear(); nav.prefetched.clear(); nav.offRouteCount = 0; }
    drawRoute(); renderRouteSummary();
    els.routeLoading.textContent = '';
    if (!nav.active) { setSheetOpen(false); fitRoute(); } // never expand the sheet over a fresh route
    updateStartNavBtn();
    if (autoStartWalking && !nav.active && mode === 'pedestrian' && dest) startNavigation();
  } catch (e) {
    if (mySeq !== routeSeq || e?.name === 'AbortError' && !e.timedOut) return;
    els.routeLoading.textContent = '';
    showError(e?.name === 'AbortError' || e.timedOut ? 'Route request timed out. Try again.' : (e.message && !e.name?.includes('Type') ? e.message : networkErrorText(e, e.timedOut, 'Routing')));
    clearRouteDisplay();
  } finally {
    if (mySeq === routeSeq) routePending = false;
  }
}
async function rerouteFrom(fix, { force = false, quiet = false } = {}) {
  if (!dest || !nav.active) return;
  const now = Date.now();
  if (!force && (nav.rerouting || now - nav.lastRerouteAt < 15000)) return;
  nav.lastRerouteAt = now;
  nav.rerouting = true;
  if (!quiet) els.navStatus.textContent = 'Off route — rerouting…';
  rerouteCtrl?.abort();
  const ctrl = new AbortController(); rerouteCtrl = ctrl;
  const mySeq = ++rerouteSeq;
  try {
    const opts = { ...routeOpts };
    const data = await fetchRoute({ lat: fix.lat, lon: fix.lon }, dest, mode, ctrl.signal);
    if (mySeq !== rerouteSeq || !nav.active) return;
    const trip = validateTrip(data);
    route = buildRouteFromTrip(trip, mode, opts);
    if (!route.coords || route.coords.length < 2) throw new Error('No route found.');
    nav.currentDist = 0; nav.maneuverIdx = 0; nav.spoken.clear(); nav.prefetched.clear(); nav.offRouteCount = 0;
    drawRoute(); renderRouteSummary();
    if (!quiet) { els.navStatus.textContent = ''; speak('Rerouting.'); }
    if (!nav.active) fitRoute();
    updateStartNavBtn();
  } catch (e) {
    if (mySeq !== rerouteSeq) return;
    if (!quiet) els.navStatus.textContent = '';
    showError(e?.name === 'AbortError' && !e.timedOut ? null : 'Rerouting failed — keeping the current route.');
  } finally {
    if (mySeq === rerouteSeq) nav.rerouting = false;
  }
}

// ---------- search, recents + favourites ----------
function setFavExpanded(open) {
  els.favToggle?.setAttribute('aria-expanded', String(!!open));
}
function closeResults() {
  els.searchResults.hidden = true;
  els.searchResults.replaceChildren();
  searchHadResults = false;
  listMode = 'search';
  setFavExpanded(false);
}
function updateSearchModeUi() {
  if (!els.searchInput) return;
  const startMode = searchTarget === 'start';
  els.searchInput.placeholder = startMode ? 'Search start…' : 'Search…';
  els.searchInput.setAttribute('aria-label', startMode ? 'Search for start' : 'Search a place');
}
function makeFavButton(place) {
  const fav = document.createElement('button');
  fav.type = 'button'; fav.className = 'fav-btn';
  const name = place.label || coordLabel(place.lat, place.lon);
  const setState = (on) => {
    fav.setAttribute('aria-pressed', String(on));
    fav.setAttribute('aria-label', on ? `Remove favourite: ${name}` : `Add favourite: ${name}`);
    fav.title = on ? 'Remove favourite' : 'Add favourite';
  };
  setState(isFavourite(place));
  fav.disabled = !inCoverage(place.lat, place.lon);
  fav.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>';
  fav.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    if (fav.disabled) return;
    const now = toggleFavourite(place);
    setState(now);
    if (listMode === 'favorites' && !now) renderFavoritesOnly();
    else if (listMode === 'suggest') showSuggestions();
  });
  return fav;
}
function makeAliasButton(place) {
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'alias-btn';
  const name = place.label || coordLabel(place.lat, place.lon);
  btn.setAttribute('aria-label', `Edit aliases: ${name}`);
  btn.title = 'Set alias';
  btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.5"/></svg>';
  btn.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    const cur = (place.aliases || []).join(', ');
    const input = window.prompt(`Aliases for ${name} (comma-separated, e.g. home, σπίτι)`, cur);
    if (input === null) return;
    const aliases = normalizeAliases(input);
    const k = placeKey(place);
    favouritePlaces = favouritePlaces.map((p) => {
      if (placeKey(p) !== k) return p;
      const next = { ...p };
      if (aliases.length) next.aliases = aliases; else delete next.aliases;
      return next;
    });
    saveStoredPlaces(FAVOURITES_KEY, favouritePlaces);
    void syncAliasesToServer();
    if (listMode === 'favorites') renderFavoritesOnly();
    else if (listMode === 'suggest') showSuggestions();
    setSearchStatus(aliases.length ? `Aliases saved: ${aliases.join(', ')}` : 'Aliases cleared.');
  });
  return btn;
}
function makeResultRow(place, { outside = false, showAlias = false } = {}) {
  const row = document.createElement('div');
  row.className = 'result-row';
  let dist = null;
  if (place.distance != null && isFinite(place.distance)) {
    dist = document.createElement('span');
    dist.className = 'result-dist';
    dist.textContent = fmtDistKm(place.distance / 1000);
  }
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'result-btn'; btn.setAttribute('role', 'option');
  const main = document.createElement('span');
  main.className = 'result-main';
  const name = document.createElement('span');
  name.className = 'result-name';
  name.textContent = place.name || place.label;
  main.appendChild(name);
  if (place.address) {
    const sep = document.createElement('span');
    sep.className = 'visually-hidden';
    sep.textContent = ', ';
    main.appendChild(sep);
    const addr = document.createElement('span');
    addr.className = 'result-address';
    addr.textContent = place.address;
    main.appendChild(addr);
  }
  if (place.aliases?.length) {
    const al = document.createElement('span');
    al.className = 'result-alias';
    al.textContent = `Alias: ${place.aliases.join(', ')}`;
    main.appendChild(al);
  }
  btn.appendChild(main);
  if (outside) {
    const s = document.createElement('span'); s.className = 'result-out'; s.textContent = 'Outside Greece coverage';
    btn.appendChild(s);
  }
  btn.addEventListener('click', () => pickPlace(place));
  row.append(btn);
  if (dist) row.appendChild(dist);
  if (showAlias) row.appendChild(makeAliasButton(place));
  row.appendChild(makeFavButton(place));
  return row;
}
function addSectionHeading(box, text) {
  const h = document.createElement('div');
  h.className = 'result-section'; h.setAttribute('role', 'presentation'); h.textContent = text;
  box.appendChild(h);
}
function locationRow() {
  const row = document.createElement('div');
  row.className = 'result-row result-row-location';
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'result-btn'; btn.setAttribute('role', 'option');
  const main = document.createElement('span');
  main.className = 'result-main';
  const name = document.createElement('span');
  name.className = 'result-name'; name.textContent = 'My location';
  const sep = document.createElement('span');
  sep.className = 'visually-hidden'; sep.textContent = ', ';
  const addr = document.createElement('span');
  addr.className = 'result-address';
  addr.textContent = searchTarget === 'start' ? 'Use current location as start' : 'Use current location as destination';
  main.append(name, sep, addr);
  btn.appendChild(main);
  btn.addEventListener('click', () => useMyLocation(searchTarget, btn));
  row.appendChild(btn);
  return row;
}
function showSuggestions() {
  clearTimeout(searchTimer); searchCtrl?.abort(); searchSeq++;
  closeResults();
  setSearchStatus('');
  listMode = 'suggest';
  const box = els.searchResults;
  box.appendChild(locationRow());
  if (favouritePlaces.length) {
    addSectionHeading(box, 'Favourites');
    for (const p of favouritePlaces) box.appendChild(makeResultRow(p, { showAlias: true }));
  }
  if (recentPlaces.length) {
    addSectionHeading(box, 'Recent searches');
    for (const p of recentPlaces) box.appendChild(makeResultRow(p));
  }
  box.hidden = false;
}
function renderFavoritesOnly() {
  clearTimeout(searchTimer); searchCtrl?.abort(); searchSeq++;
  const box = els.searchResults;
  box.replaceChildren();
  setSearchStatus('');
  if (!favouritePlaces.length) {
    closeResults();
    setSearchStatus('No favourites yet — tap the star on a search result.');
    return;
  }
  listMode = 'favorites';
  addSectionHeading(box, 'Favourites');
  for (const p of favouritePlaces) box.appendChild(makeResultRow(p, { showAlias: true }));
  box.hidden = false;
  setFavExpanded(true);
}
function onFavToggle() {
  if (els.favToggle?.getAttribute('aria-expanded') === 'true') {
    closeResults(); setSearchStatus('');
    return;
  }
  els.searchInput.value = '';
  renderFavoritesOnly();
}
async function runSearch(q) {
  searchCtrl?.abort();
  const ctrl = new AbortController(); searchCtrl = ctrl;
  const mySeq = ++searchSeq;
  setSearchStatus('Searching…');
  try {
    const params = new URLSearchParams({ format: 'jsonv2', limit: '6', addressdetails: '1', extratags: '1', q });
    const p = timedFetch(`/nominatim/search?${params}`, { signal: ctrl.signal, headers: { Accept: 'application/json' } }, 10000);
    let res;
    try { res = await p; } catch (e) { e.timedOut = p.timedOut(); throw e; }
    if (!res.ok) throw new Error(`Search failed (HTTP ${res.status}). Try again.`);
    const data = await res.json();
    if (mySeq !== searchSeq) return; // stale
    renderResults(Array.isArray(data) ? data : [], q);
  } catch (e) {
    if (mySeq !== searchSeq || (e?.name === 'AbortError' && !e.timedOut)) return;
    closeResults();
    setSearchStatus('');
    showError(e?.name === 'AbortError' || e.timedOut ? 'Search timed out. Try again.' : (e.message?.startsWith('Search failed') ? e.message : networkErrorText(e, e.timedOut, 'Search')));
  }
}
function searchFold(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/ς/g, 'σ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
function searchTokens(s) { const f = searchFold(s); return f ? f.split(' ') : []; }
function nameMatchesQuery(name, qTokens) {
  const nameNorm = searchFold(name);
  if (!nameNorm) return false;
  const nameToks = new Set(nameNorm.split(' '));
  return qTokens.some((t) => t.length >= 3 && !/^\d+$/.test(t) && (nameToks.has(t) || nameNorm.includes(t)));
}
function addressMatchesQuery(addr, qTokens) {
  if (!addr || typeof addr !== 'object' || !addr.road || !addr.house_number) return false;
  const roadToks = searchTokens(addr.road).filter((t) => t.length >= 3);
  const houseToks = searchTokens(addr.house_number);
  if (!roadToks.length || !houseToks.length) return false;
  const qSet = new Set(qTokens);
  if (!houseToks.every((t) => qSet.has(t))) return false;
  return roadToks.some((t) => qSet.has(t));
}
function addressPlaceFromRaw(raw) {
  const addr = raw?.address;
  if (!addr || typeof addr !== 'object' || !addr.road || !addr.house_number) return null;
  const lat = Number(raw.lat), lon = Number(raw.lon);
  if (!isFinite(lat) || !isFinite(lon)) return null;
  const street = `${String(addr.road).trim()} ${String(addr.house_number).trim()}`.trim();
  const seen = new Set([searchFold(street)]);
  const locality = [];
  for (const key of ['neighbourhood', 'quarter', 'suburb', 'village', 'town', 'city', 'municipality', 'county', 'state', 'postcode', 'country']) {
    const v = String(addr[key] ?? '').trim();
    const f = searchFold(v);
    if (!v || !f || seen.has(f)) continue;
    seen.add(f); locality.push(v);
  }
  const address = locality.join(', ');
  const label = address ? `${street}, ${address}` : street;
  return normalizePlace({ lat, lon, label, name: street, address, kind: 'address' });
}
function buildSearchPlaces(items, query) {
  const qTokens = searchTokens(query);
  const raw = (items || []).map((item) => ({ item, place: normalizePlace(item) })).filter((x) => x.place);
  const addresses = [], seenAddr = new Set();
  for (const { item } of raw) {
    if (!addressMatchesQuery(item?.address, qTokens)) continue;
    const addrPlace = addressPlaceFromRaw(item);
    if (!addrPlace) continue;
    const key = searchFold(addrPlace.label);
    if (seenAddr.has(key)) continue;
    seenAddr.add(key); addresses.push(addrPlace);
  }
  if (!addresses.length) return raw.map((x) => x.place);
  const namedMatches = [];
  for (const { item, place } of raw) {
    const rawName = String(item?.name ?? '').trim();
    if (rawName && nameMatchesQuery(rawName, qTokens)) namedMatches.push(place);
  }
  return [...namedMatches, ...addresses];
}
function renderResults(items, query = '') {
  const box = els.searchResults;
  box.replaceChildren();
  listMode = 'search';
  setFavExpanded(false);
  let places = buildSearchPlaces(items, query);
  if (!places.length) {
    closeResults();
    setSearchStatus('No results found.');
    return;
  }
  if (start) {
    places = places
      .map((p, i) => ({ p, i, d: haversineMeters(start, p) }))
      .sort((a, b) => a.d - b.d || a.i - b.i)
      .map((x) => ({ ...x.p, distance: x.d }));
  }
  setSearchStatus(`${places.length} result${places.length === 1 ? '' : 's'} found.`);
  searchHadResults = true;
  for (const p of places) box.appendChild(makeResultRow(p, { outside: !inCoverage(p.lat, p.lon) }));
  box.appendChild(locationRow()); // ponytail: bottom of typed results keeps the first match as the primary pick
  box.hidden = false;
}
function pickPlace(place) {
  const p = normalizePlace(place);
  if (!p) return;
  if (!inCoverage(p.lat, p.lon)) {
    showError('That place is outside Greece coverage (19.0–30.0°E, 34.5–42.0°N).');
    return;
  }
  clearError();
  dismissArrived();
  rerouteCtrl?.abort(); rerouteSeq++;
  addRecentPlace(p);
  const target = searchTarget;
  searchTarget = target === 'start' ? 'dest' : 'start';
  updateSearchModeUi();
  closeResults();
  els.searchInput.value = '';
  setSearchStatus('');
  if (target === 'start') {
    setStart(p);
    if (dest) {
      requestRoute();
      if (els.panel && els.panel.hidden) setPanelOpen(true);
    }
  } else {
    if (els.panel && !els.panel.hidden) setPanelOpen(false);
    setDest(p);
    if (map) map.easeTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), 13), duration: reducedMotion() ? 0 : 500 });
    if (start) requestRoute();
    showPlaceCard(p);
  }
}
function selectDestFromSearch(lat, lon, label) {
  searchTarget = 'dest'; updateSearchModeUi();
  pickPlace({ lat, lon, label });
}
function onSearchInput() {
  const q = els.searchInput.value.trim();
  if (q.length >= 2) {
    hidePlaceCard();
    closeResults(); // never leave stale suggestions/results clickable while the new query runs
    setSearchStatus('Searching…');
  }
  clearTimeout(searchTimer);
  if (q.length < 2) {
    searchCtrl?.abort(); searchSeq++;
    if (!q) showSuggestions();
    else { closeResults(); setSearchStatus(''); }
    return;
  }
  searchTimer = setTimeout(() => runSearch(q), 350);
}
function onSearchFocus() {
  hidePlaceCard();
  if (els.searchInput.value.trim().length < 2) showSuggestions();
}
function cancelStartSearch() {
  if (searchTarget !== 'start') return;
  searchTarget = 'dest';
  updateSearchModeUi();
  els.searchInput.value = '';
  setSearchStatus('');
  closeResults();
}
function focusStartSearch() {
  searchTarget = 'start';
  updateSearchModeUi();
  clearTimeout(searchTimer); searchCtrl?.abort(); searchSeq++;
  els.searchInput.value = '';
  setSearchStatus('');
  hidePlaceCard();
  if (document.activeElement !== els.searchInput) els.searchInput.focus();
  showSuggestions();
}
function focusDestSearch() {
  searchTarget = 'dest';
  updateSearchModeUi();
  clearTimeout(searchTimer); searchCtrl?.abort(); searchSeq++;
  els.searchInput.value = '';
  setSearchStatus('');
  hidePlaceCard();
  if (document.activeElement !== els.searchInput) els.searchInput.focus();
  showSuggestions();
}
function onSearchKeydown(e) {
  const buttons = [...els.searchResults.querySelectorAll('.result-btn')];
  if (e.key === 'Escape') {
    if (!els.searchResults.hidden) { closeResults(); setSearchStatus(''); e.preventDefault(); }
    else if (searchTarget === 'start') { cancelStartSearch(); e.preventDefault(); }
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const active = document.activeElement;
    const idx = buttons.indexOf(active);
    let next;
    if (e.key === 'ArrowDown') next = idx === -1 ? buttons[0] : buttons[Math.min(idx + 1, buttons.length - 1)];
    else next = idx <= 0 ? els.searchInput : buttons[idx - 1];
    next?.focus();
    return;
  }
  if (e.key === 'Enter' && buttons.length && !buttons.includes(document.activeElement)) {
    e.preventDefault(); buttons[0].click();
  }
}

// ---------- geolocation: one-shot start ----------
function geoErrorText(err) {
  const c = err?.code;
  if (c === 1) return 'Location permission denied. Allow location access, or tap the map to set a destination and search for the start.';
  if (c === 2) return 'Location is unavailable right now. Try again outdoors, or search for your start.';
  if (c === 3) return 'Timed out getting your location. Try again.';
  return 'Could not get your location. Try again, or search for your start.';
}
function swapEndpoints() {
  if (!start || !dest) return;
  if (nav.active) stopNavigation();
  const nextStart = dest, nextDest = start;
  rerouteCtrl?.abort(); rerouteSeq++;
  hidePlaceCard();
  setStart(nextStart);
  setDest(nextDest);
  clearRouteDisplay();
  requestRoute();
}
function useMyLocation(target = 'start', btn = null) {
  if (!('geolocation' in navigator)) { showError('Geolocation is not supported on this device.'); return; }
  clearError();
  const setBusy = (on) => {
    if (!btn) return;
    btn.disabled = on;
    if (on) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute('aria-busy');
  };
  setBusy(true);
  navigator.geolocation.getCurrentPosition((pos) => {
    setBusy(false);
    const lat = pos.coords.latitude, lon = pos.coords.longitude;
    if (!inCoverage(lat, lon)) {
      showError('Your location is outside Greece coverage (19.0–30.0°E, 34.5–42.0°N). Routing is only available inside Greece.');
      return;
    }
    rerouteCtrl?.abort(); rerouteSeq++;
    const place = { lat, lon, label: 'My location' };
    closeResults(); els.searchInput.value = ''; setSearchStatus('');
    if (target === 'dest') {
      if (els.panel && !els.panel.hidden) setPanelOpen(false);
      hidePlaceCard(); setDest(place);
    } else {
      setStart(place);
    }
    searchTarget = target === 'start' ? 'dest' : 'start';
    updateSearchModeUi();
    if (map) map.easeTo({ center: [lon, lat], duration: reducedMotion() ? 0 : 600 });
    if (start && dest) {
      requestRoute();
      if (target === 'start' && els.panel && els.panel.hidden) setPanelOpen(true);
    }
  }, (err) => {
    setBusy(false);
    showError(geoErrorText(err));
  }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 1000 });
}

// ---------- map tap reverse ----------
const NON_PLACE_CATEGORIES = new Set(['highway', 'boundary', 'landuse', 'waterway', 'natural', 'place']);
const POI_TAP_PADDING = 20; // screen-space px around a tap so labels/icons are easy to hit at any zoom
function isKnownPlaceResult(data) {
  if (!data || typeof data !== 'object' || data.error) return false;
  if (!String(data.name || '').trim()) return false;
  const cat = String(data.category || data.class || '').toLowerCase();
  return !NON_PLACE_CATEGORIES.has(cat);
}
function poiPlaceFromFeature(feature) {
  const g = feature?.geometry;
  if (!g || g.type !== 'Point' || !Array.isArray(g.coordinates)) return null;
  const lon = Number(g.coordinates[0]), lat = Number(g.coordinates[1]);
  if (!isFinite(lat) || !isFinite(lon) || !inCoverage(lat, lon)) return null;
  const props = feature.properties || {};
  const name = String(props.name || props['name:en'] || props['pgf:name'] || '').trim();
  if (!name) return null;
  const kind = String(props.kind || '').trim().replace(/_/g, ' ');
  return normalizePlace({ lat, lon, name, label: name, kind }, name);
}
function poiFeatureAtPoint(point) {
  if (!map?.getLayer('pois')) return null;
  const query = (r) => map.queryRenderedFeatures(
    [[point.x - r, point.y - r], [point.x + r, point.y + r]],
    { layers: ['pois'] },
  );
  // Prefer a label actually under the finger; otherwise widen the hit area.
  const exact = query(2);
  const hits = exact.some((f) => poiPlaceFromFeature(f)) ? exact : query(POI_TAP_PADDING);
  let best = null;
  for (const feature of hits) {
    const place = poiPlaceFromFeature(feature);
    if (!place) continue;
    const p = map.project([place.lon, place.lat]);
    const d = Math.hypot(p.x - point.x, p.y - point.y);
    if (!best || d < best.d) best = { place, d };
  }
  return best ? best.place : null;
}
function mergeReverseIntoPoi(poi, data) {
  if (!data || typeof data !== 'object' || data.error) return false;
  const rev = normalizePlace(data);
  if (!rev) return false;
  let changed = false;
  if (!poi.address && rev.address) { poi.address = rev.address; changed = true; }
  if (!poi.phone && rev.phone) { poi.phone = rev.phone; changed = true; }
  if (!poi.website && rev.website) { poi.website = rev.website; changed = true; }
  if (!poi.kind && rev.kind) { poi.kind = rev.kind; changed = true; }
  poi.label = poi.address ? `${poi.name}, ${poi.address}` : poi.name;
  return changed;
}
function samePlaceCoords(a, b) {
  return !!a && !!b && a.lat === b.lat && a.lon === b.lon;
}
async function reverseLabel(lat, lon, mySeq, poi = null) {
  reverseCtrl?.abort();
  const ctrl = new AbortController(); reverseCtrl = ctrl;
  try {
    const params = new URLSearchParams({ format: 'jsonv2', lat: String(lat), lon: String(lon), zoom: '18', addressdetails: '1', extratags: '1' });
    const p = timedFetch(`/nominatim/reverse?${params}`, { signal: ctrl.signal, headers: { Accept: 'application/json' } }, 10000);
    let res;
    try { res = await p; } catch (e) { e.timedOut = p.timedOut(); throw e; }
    if (!res.ok) throw new Error('reverse failed');
    const data = await res.json();
    if (mySeq !== reverseSeq || !dest || nav.active) return;
    if (dest.lat !== lat || dest.lon !== lon) return;
    if (poi) {
      // Keep the tapped POI's name/coordinates; reverse only fills address/contact details.
      if (!mergeReverseIntoPoi(poi, data)) return;
      dest.label = poi.label;
      addRecentPlace(poi);
      refreshEndpointUI();
      if (samePlaceCoords(placeCardPlace, poi)) {
        const card = placeCardPlace;
        if (poi.address) card.address = poi.address;
        if (poi.phone) card.phone = poi.phone;
        if (poi.website) card.website = poi.website;
        if (!card.kind && poi.kind) card.kind = poi.kind;
        card.label = poi.label;
        if (!placeLookup && !els.placeLookupBtn?.disabled) {
          showPlaceCard(card);
        } else {
          card._basePhone = card.phone || '';
          card._baseWebsite = card.website || '';
          els.placeAddress.textContent = card.address || '';
          els.placeAddress.hidden = !card.address;
          renderPlaceContactActions(card);
          syncPlaceHeight();
        }
      }
      return;
    }
    if (isKnownPlaceResult(data)) {
      const place = normalizePlace(data);
      if (place && inCoverage(place.lat, place.lon)) {
        addRecentPlace(place);
        if (els.panel && !els.panel.hidden) setPanelOpen(false);
        setDest(place);
        showPlaceCard(place);
        if (start) requestRoute();
        return;
      }
    }
    const label = data?.display_name || data?.name;
    if (label) { dest.label = label; refreshEndpointUI(); }
  } catch { /* fallback to coordinates / tile POI */ }
}
function onMapTap(e) {
  // Destination is locked while navigating or on the arrival screen.
  if (nav.active || document.body.classList.contains('arrived')) return;
  const lon = e.lngLat.lng, lat = e.lngLat.lat;
  if (searchTarget === 'start') {
    searchTarget = 'dest'; updateSearchModeUi();
  }
  closeResults(); setSearchStatus('');
  hidePlaceCard();
  if (!inCoverage(lat, lon)) {
    showError('That point is outside Greece coverage (19.0–30.0°E, 34.5–42.0°N).');
    return;
  }
  clearError();
  dismissArrived();
  rerouteCtrl?.abort(); rerouteSeq++;
  const mySeq = ++reverseSeq;
  const poi = poiFeatureAtPoint(e.point);
  if (poi) {
    if (els.panel && !els.panel.hidden) setPanelOpen(false);
    setDest(poi);
    addRecentPlace(poi);
    showPlaceCard(poi);
    reverseLabel(poi.lat, poi.lon, mySeq, poi);
    if (start) requestRoute();
    return;
  }
  setDest({ lat, lon, label: coordLabel(lat, lon) });
  reverseLabel(lat, lon, mySeq);
  if (start) requestRoute();
}

// ---------- projection / navigation tracking ----------
function metersPerDegLat() { return 111320; }
function projectToRoute(lat, lon, r) {
  // Prefer a forward-progress window when navigating (handles self-intersections).
  const mLat = metersPerDegLat(), mLon = mLat * Math.cos((lat * Math.PI) / 180);
  const px = lon * mLon, py = lat * mLat;
  let best = null;
  const windowed = nav.active && nav.currentDist > 0;
  const consider = (i) => {
    const a = r.coords[i], b = r.coords[i + 1];
    const ax = a.lon * mLon, ay = a.lat * mLat, bx = b.lon * mLon, by = b.lat * mLat;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx, cy = ay + t * dy;
    const dist = Math.hypot(px - cx, py - cy);
    const along = r.cum[i] + t * (r.cum[i + 1] - r.cum[i]);
    if (!best || dist < best.dist) best = { dist, along, seg: i, t };
  };
  if (windowed) {
    const lo = Math.max(0, nav.currentDist - 150), hi = nav.currentDist + 1000;
    for (let i = 0; i < r.coords.length - 1; i++) {
      if (r.cum[i + 1] < lo || r.cum[i] > hi) continue;
      consider(i);
    }
  }
  if (!best) for (let i = 0; i < r.coords.length - 1; i++) consider(i);
  return best || { dist: Infinity, along: 0, seg: 0 };
}
function nextManeuver() {
  if (!route) return null;
  let idx = nav.maneuverIdx;
  while (idx + 1 < route.maneuvers.length && route.maneuvers[idx + 1].along <= nav.currentDist) idx++;
  // advance current if we have passed it
  while (idx < route.maneuvers.length && route.maneuvers[idx].along <= nav.currentDist && idx < route.maneuvers.length - 1) idx++;
  nav.maneuverIdx = idx;
  return route.maneuvers[idx] || route.maneuvers[route.maneuvers.length - 1] || null;
}
function pickVoice() {
  const voices = window.speechSynthesis?.getVoices?.() || [];
  // Prefer higher-quality/natural browser voices when falling back locally.
  const rank = (v) => {
    const n = `${v.name || ''} ${v.voiceURI || ''}`;
    if (/natural|neural|premium|enhanced|siri|google us english/i.test(n)) return 0;
    if (/^en[-_]US/i.test(v.lang)) return 1;
    return /^en/i.test(v.lang) ? 2 : 3;
  };
  return [...voices].sort((a, b) => rank(a) - rank(b))[0] || null;
}
let ttsSeq = 0, ttsAbort = null, ttsSource = null;
function cancelSpeech() {
  ttsSeq++;
  try { ttsAbort?.abort(); } catch { /* already done */ }
  ttsAbort = null;
  try { ttsSource?.stop(); } catch { /* not playing */ }
  ttsSource = null;
  try { window.speechSynthesis?.cancel(); } catch { /* not supported */ }
}
function browserSpeak(text) {
  if (!('speechSynthesis' in window)) return;
  try {
    setAmbientAudio();
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const v = pickVoice(); if (v) u.voice = v;
    u.rate = 1;
    window.speechSynthesis.speak(u);
  } catch { /* degrade gracefully */ }
}
async function serverSpeak(text, seq) {
  const ctrl = new AbortController();
  ttsAbort = ctrl;
  const res = await fetch('/tts/speak', {
    method: 'POST', signal: ctrl.signal,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: text,
  });
  if (!res.ok) throw new Error(`tts HTTP ${res.status}`);
  const data = await res.arrayBuffer();
  if (seq !== ttsSeq) return;
  const ctx = audioCtx();
  if (!ctx) throw new Error('no audio context');
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
  // Outside a user gesture resume() can stay suspended; let caller fall back to browser TTS.
  if (ctx.state !== 'running') throw new Error('audio context locked');
  const audio = await ctx.decodeAudioData(data);
  if (seq !== ttsSeq) return;
  try { ttsSource?.stop(); } catch { /* not playing */ }
  const src = ctx.createBufferSource();
  src.buffer = audio;
  src.connect(ctx.destination);
  ttsSource = src;
  src.onended = () => { if (ttsSource === src) ttsSource = null; };
  src.start();
}
function prefetchSpeech(text) {
  if (!text || !nav.audio.talk) return;
  fetch('/tts/speak?warm=1', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: text,
  }).catch(() => { /* best effort; speak() covers a cold cache */ });
}
function speak(text) {
  if (!text || !nav.audio.talk) return;
  cancelSpeech();
  const seq = ttsSeq;
  serverSpeak(text, seq).catch((err) => {
    if (seq !== ttsSeq || err?.name === 'AbortError') return;
    browserSpeak(text);
  });
}
function hasSpeech() {
  return !!(window.AudioContext || window.webkitAudioContext) || 'speechSynthesis' in window;
}
function unlockSpeech(text = 'Navigation started') {
  if (!nav.audio.talk || !hasSpeech()) return;
  // Called from the tap gesture so both WebAudio and browser TTS are unlocked.
  unlockPing();
  if ('speechSynthesis' in window && window.speechSynthesis.getVoices().length === 0) {
    const renew = () => { try { pickVoice(); } catch { /* ignore */ } window.speechSynthesis.removeEventListener('voiceschanged', renew); };
    window.speechSynthesis.addEventListener('voiceschanged', renew);
  }
  speak(text);
}
function setAmbientAudio() {
  // Safari/iOS: mix navigation voice over other apps instead of interrupting them.
  // Chromium ignores this (unsupported), and Web Audio doesn't take Android focus anyway.
  try { if (navigator.audioSession) navigator.audioSession.type = 'ambient'; } catch { /* unsupported */ }
}
function audioCtx() {
  setAmbientAudio();
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!nav.audioCtx) { try { nav.audioCtx = new AC(); } catch { return null; } }
  return nav.audioCtx;
}
function unlockPing() {
  const ctx = audioCtx();
  if (ctx?.state === 'suspended') ctx.resume().catch(() => {});
}
function playPing() {
  if (!nav.audio.ping) return;
  const ctx = audioCtx();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') ctx.resume();
    const t = ctx.currentTime;
    const osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, t);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.18, t + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t); osc.stop(t + 0.24);
  } catch { /* degrade gracefully */ }
}
function loadAudioPrefs() {
  try {
    const v = JSON.parse(localStorage.getItem(AUDIO_PREFS_KEY) || 'null');
    if (v && typeof v === 'object') {
      const ping = v.ping === true, talk = v.talk === true;
      if (ping && !talk) { nav.audio.ping = true; nav.audio.talk = false; } // Ping only
      else if (!ping && talk) { nav.audio.ping = false; nav.audio.talk = true; } // Voice
      else if (!ping && !talk) { nav.audio.ping = false; nav.audio.talk = false; } // Muted
      else { nav.audio.ping = false; nav.audio.talk = true; } // legacy both-on -> Voice
    }
  } catch { /* storage blocked: default Voice */ }
}
function saveAudioPrefs() {
  try { localStorage.setItem(AUDIO_PREFS_KEY, JSON.stringify(nav.audio)); } catch { /* session-only */ }
}
const AUDIO_STATES = [
  { mode: 'talk', ping: false, talk: true, label: 'Voice' },
  { mode: 'mute', ping: false, talk: false, label: 'Muted' },
  { mode: 'ping', ping: true, talk: false, label: 'Ping' },
];
function audioStateIndex() {
  const i = AUDIO_STATES.findIndex((s) => s.ping === nav.audio.ping && s.talk === nav.audio.talk);
  return i < 0 ? 0 : i;
}
function applyAudioButtons() {
  const btn = els.navAudioBtn;
  if (!btn) return;
  const i = audioStateIndex();
  const st = AUDIO_STATES[i];
  const next = AUDIO_STATES[(i + 1) % AUDIO_STATES.length];
  if (els.navAudioLabel) els.navAudioLabel.textContent = st.label;
  btn.dataset.mode = st.mode;
  const label = `Navigation audio: ${st.label}. Tap for ${next.label}.`;
  btn.setAttribute('aria-label', label);
  btn.title = label;
}
function cycleAudio() {
  const prevPing = nav.audio.ping, prevTalk = nav.audio.talk;
  const next = AUDIO_STATES[(audioStateIndex() + 1) % AUDIO_STATES.length];
  nav.audio.ping = next.ping;
  nav.audio.talk = next.talk;
  saveAudioPrefs();
  applyAudioButtons();
  if (prevTalk && !nav.audio.talk) cancelSpeech();
  if (!prevTalk && nav.audio.talk && nav.active) unlockSpeech('Voice on');
  if (!prevPing && nav.audio.ping) unlockPing();
}
async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) {
    els.navNote.textContent = 'Keep the screen on — wake lock unavailable.';
    return;
  }
  try {
    nav.wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    els.navNote.textContent = 'Keep the screen on — wake lock failed.';
  }
}
function releaseWakeLock() {
  try { nav.wakeLock?.release(); } catch {}
  nav.wakeLock = null;
}
// ---------- maneuver icons (Valhalla type -> kind -> static inline SVG) ----------
const TURN_KIND_BY_TYPE = {
  1: 'straight', 2: 'slight-right', 3: 'slight-left', 4: 'destination', 5: 'destination', 6: 'destination',
  7: 'straight', 8: 'straight', 9: 'slight-right', 10: 'right', 11: 'sharp-right', 12: 'uturn-right',
  13: 'uturn-left', 14: 'sharp-left', 15: 'left', 16: 'slight-left', 17: 'ramp-straight', 18: 'ramp-right',
  19: 'ramp-left', 20: 'exit-right', 21: 'exit-left', 22: 'straight', 23: 'keep-right', 24: 'keep-left',
  25: 'merge', 26: 'roundabout', 27: 'roundabout', 28: 'ferry', 29: 'ferry', 30: 'straight', 31: 'straight',
  32: 'straight', 33: 'straight', 34: 'straight', 35: 'straight', 36: 'straight', 37: 'merge-right',
  38: 'merge-left', 39: 'straight', 40: 'steps', 41: 'steps', 42: 'destination', 43: 'straight',
};
const turnArrowSvg = (deg) => `<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><g transform="rotate(${deg} 12 12)"><path d="M12 20V5"/><path d="m5 12 7-7 7 7"/></g></svg>`;
const TURN_ICONS = {
  straight: turnArrowSvg(0), 'slight-right': turnArrowSvg(35), right: turnArrowSvg(85),
  'sharp-right': turnArrowSvg(135), 'uturn-right': turnArrowSvg(175), 'slight-left': turnArrowSvg(-35),
  left: turnArrowSvg(-85), 'sharp-left': turnArrowSvg(-135), 'uturn-left': turnArrowSvg(-175),
  'ramp-straight': turnArrowSvg(0), 'ramp-right': turnArrowSvg(50), 'ramp-left': turnArrowSvg(-50),
  'exit-right': turnArrowSvg(60), 'exit-left': turnArrowSvg(-60),
  'keep-right': turnArrowSvg(20), 'keep-left': turnArrowSvg(-20),
  merge: '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 21v-6"/><path d="M12 15c0-5 3-7.5 7-8.5"/><path d="m15 3.5 4 3-4 3"/></svg>',
  'merge-right': '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 21v-6"/><path d="M12 15c0-5 3-7.5 7-8.5"/><path d="m15 3.5 4 3-4 3"/></svg>',
  'merge-left': '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><g transform="translate(24 0) scale(-1 1)"><path d="M12 21v-6"/><path d="M12 15c0-5 3-7.5 7-8.5"/><path d="m15 3.5 4 3-4 3"/></g></svg>',
  roundabout: '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M20.5 12a8.5 8.5 0 1 1-2.5-6"/><path d="M18.5 2.5v4h-4"/></svg>',
  destination: '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z"/><circle cx="12" cy="10" r="3"/></svg>',
  ferry: '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 15V4"/><path d="M12 4h6l-2 3h-4"/><path d="m14 4.5 4 2.5-4 2.5"/><path d="M4 15h16l-2.5 4h-11z"/><path d="M2 21.5c2-1.5 4-1.5 6 0s4 1.5 6 0 4-1.5 6 0"/></svg>',
  steps: '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 20h5v-5h5v-5h5V5"/><path d="m15 2 3 3-3 3"/></svg>',
};
function turnIconKind(type) { return TURN_KIND_BY_TYPE[type] || 'straight'; }
let currentTurnIconKind = null;
function setTurnIcon(type) {
  const kind = turnIconKind(type);
  if (kind === currentTurnIconKind || !els.navTurnIcon) return;
  currentTurnIconKind = kind;
  els.navTurnIcon.innerHTML = TURN_ICONS[kind] || TURN_ICONS.straight;
}
function fmtTurnDist(m) {
  if (m == null || !isFinite(m)) return '';
  if (m < 1000) return `${Math.max(0, Math.round(m / 10) * 10)} m`;
  return `${(m / 1000).toFixed(1)} km`;
}
function fmtClockTime(date) {
  try { return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
  catch { return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`; }
}
function navHudState() {
  if (!route) return { maneuver: null, distanceToTurnM: null, remainingM: null, remainingS: null, etaDate: null };
  const maneuver = nextManeuver();
  const remainingM = Math.max(0, route.total - nav.currentDist);
  const remainingS = route.total > 0 && route.summaryTime != null
    ? route.summaryTime * remainingM / route.total : null;
  return {
    maneuver,
    distanceToTurnM: maneuver ? Math.max(0, maneuver.along - nav.currentDist) : null,
    remainingM, remainingS,
    etaDate: remainingS != null ? new Date(Date.now() + remainingS * 1000) : null,
  };
}
function updateHud() {
  if (!route || !els.navNext) return;
  const st = navHudState();
  const m = st.maneuver;
  const isDest = m && [4, 5, 6].includes(m.type);
  const nextText = !m ? 'Continue to your destination'
    : isDest ? (dest ? `Arrive: ${dest.label}` : 'Arrive')
    : (m.instruction || 'Continue to your destination');
  els.navNext.textContent = nextText;
  els.navNext.title = nextText;
  if (els.navTurnDist) els.navTurnDist.textContent = m ? fmtTurnDist(st.distanceToTurnM) : '';
  setTurnIcon(m?.type);
  if (els.navRemaining) {
    els.navRemaining.textContent =
      `${st.remainingS != null ? fmtTime(st.remainingS) + ' · ' : ''}${fmtDistKm(st.remainingM / 1000)}`;
  }
  if (els.navEta) els.navEta.textContent = st.etaDate ? `${fmtClockTime(st.etaDate)} ETA` : '';
}
function updateSpeedChip(speedMs) {
  const kmh = typeof speedMs === 'number' && isFinite(speedMs) && speedMs >= 0 ? speedMs * 3.6 : null;
  nav.speedKmh = kmh;
  if (els.navSpeed) {
    els.navSpeed.hidden = kmh == null;
    if (kmh != null && els.navSpeedVal) els.navSpeedVal.textContent = String(Math.round(kmh));
  }
}

// ---------- heading-up follow camera ----------
const NAV_POSE = {
  auto: { pitch: 45, zoom: 16.5 },
  bicycle: { pitch: 38, zoom: 17 },
  pedestrian: { pitch: 28, zoom: 17.5 },
};
const NAV_OFFSET_RATIO = 0.22; // GPS puck sits below center, toward the bottom of the map
function navOffset() {
  const h = map?.getContainer()?.clientHeight || window.innerHeight || 0;
  return [0, Math.round(h * NAV_OFFSET_RATIO)];
}
function setNavDetached(detached) {
  nav.detached = detached;
  if (els.navRecenterBtn) {
    els.navRecenterBtn.hidden = !(detached && nav.active && !document.body.classList.contains('arrived'));
  }
}
function bearingBetween(a, b) {
  const dx = (b.lon - a.lon) * Math.cos((a.lat + b.lat) / 2 * Math.PI / 180);
  return (Math.atan2(dx, b.lat - a.lat) * 180 / Math.PI + 360) % 360;
}
function routeBearingAt(proj) {
  if (!route || !route.coords.length) return 0;
  const i = Math.max(0, Math.min(proj?.seg ?? 0, route.coords.length - 2));
  if (route.coords.length < 2) return 0;
  return bearingBetween(route.coords[i], route.coords[i + 1]);
}
function smoothHeading(next) {
  if (next == null || !isFinite(next)) return nav.heading ?? null;
  if (nav.heading == null || !isFinite(nav.heading)) { nav.heading = ((next % 360) + 360) % 360; return nav.heading; }
  const d = ((next - nav.heading + 540) % 360) - 180;
  nav.heading = Math.abs(d) > 60 ? ((next % 360) + 360) % 360 : (((nav.heading + d * 0.35) % 360) + 360) % 360;
  return nav.heading;
}
function navHeadingFor(pos, proj) {
  const h = pos.coords.heading, spd = pos.coords.speed;
  if (typeof h === 'number' && isFinite(h) && h >= 0 && pos.coords.accuracy <= 50
    && (spd == null || !isFinite(spd) || spd >= 0.5)) return smoothHeading(h);
  return smoothHeading(routeBearingAt(proj));
}
function followCamera(lonLat, headingDeg, { applyZoom = false } = {}) {
  if (!map || nav.detached) return;
  const pose = NAV_POSE[mode] || NAV_POSE.auto;
  const offset = navOffset();
  if (reducedMotion()) {
    if (applyZoom) map.jumpTo({ zoom: pose.zoom });
    map.easeTo({ center: lonLat, offset, bearing: 0, pitch: 0, duration: 0 });
    return;
  }
  // Apply the one-time pose zoom immediately: a following GPS fix's easeTo (which omits
  // zoom to preserve pinch) would otherwise cancel an in-flight zoom animation.
  if (applyZoom) map.jumpTo({ zoom: pose.zoom });
  map.easeTo({
    center: lonLat, offset, bearing: headingDeg ?? 0, pitch: pose.pitch,
    duration: applyZoom ? 600 : 500,
  });
}
function recenterNavigation() {
  if (!nav.active || !map) return;
  setNavDetached(false);
  const fix = nav.lastFix;
  const center = fix ? [fix.lon, fix.lat]
    : route?.coords?.length ? [route.coords[0].lon, route.coords[0].lat] : null;
  if (!center) return;
  const proj = fix && route ? projectToRoute(fix.lat, fix.lon, route) : { seg: 0 };
  const heading = nav.heading ?? smoothHeading(routeBearingAt(proj));
  followCamera(center, heading, { applyZoom: true });
}
function onNavUserInput() {
  if (!nav.active || nav.detached) return;
  if (document.body.classList.contains('arrived')) return;
  setNavDetached(true);
}
function onNavUserGesture(e) {
  if (!e?.originalEvent) return; // ignore programmatic camera moves
  onNavUserInput();
}
function resetCameraNorthUp(center = null) {
  nav.heading = null;
  if (!map) return;
  const c = Array.isArray(center) ? center : null;
  map.easeTo({ bearing: 0, pitch: 0, ...(c ? { center: c } : {}), duration: reducedMotion() ? 0 : 300 });
}
function onNavPosition(pos) {
  const { latitude: lat, longitude: lon, accuracy } = pos.coords;
  nav.lastFix = { lat, lon, accuracy, heading: pos.coords.heading ?? null, speed: pos.coords.speed ?? null };
  syncWalkButton();
  if (nav.gpsError) { nav.gpsError = false; if (!nav.rerouting) els.navStatus.textContent = ''; }
  updateSpeedChip(pos.coords.speed);
  if (!gpsMarker) gpsMarker = makeMarker('gps', { lat, lon }).addTo(map);
  else gpsMarker.setLngLat([lon, lat]);
  if (!route) return;
  if (accuracy > 100) return; // don't update progress/follow with poor fixes
  const proj = projectToRoute(lat, lon, route);
  nav.currentDist = proj.along;
  // arrival: within 25 m of destination
  if (dest && haversineMeters({ lat, lon }, dest) <= 25) { arrive({ lat, lon }); return; }
  followCamera([lon, lat], navHeadingFor(pos, proj)); // heading-up; zoom untouched (pinch preserved)
  // off-route counting only on accurate (<=50 m) fixes
  if (accuracy <= 50) {
    if (proj.dist > 50) nav.offRouteCount++; else nav.offRouteCount = 0;
  }
  updateHud();
  // speak next maneuver once when within 100 m
  const m = route.maneuvers[nav.maneuverIdx];
  if (m && !nav.spoken.has(nav.maneuverIdx)) {
    const ahead = m.along - nav.currentDist;
    if (ahead > 100 && ahead <= 400 && !nav.prefetched.has(nav.maneuverIdx)) {
      nav.prefetched.add(nav.maneuverIdx);
      prefetchSpeech(m.verbal || m.instruction);
    }
    if (ahead <= 100) {
      nav.spoken.add(nav.maneuverIdx);
      playPing();
      speak(m.verbal || m.instruction);
    }
  }
  if (nav.offRouteCount >= 3) {
    nav.offRouteCount = 0;
    rerouteFrom({ lat, lon });
  }
}
function dismissArrived() {
  if (!document.body.classList.contains('arrived')) return;
  document.body.classList.remove('arrived');
  placeTrafficToggle();
  syncPlannerChrome();
  if (els.navHud) els.navHud.hidden = true;
}
function arrive(fix) {
  stopNavigation(fix ? [fix.lon, fix.lat] : null); // cancel watch/wake/speech first, north-up at the arrival fix
  document.body.classList.add('arrived'); // sheet hidden, HUD alone at bottom, Done button closes
  placeTrafficToggle();
  syncPlannerChrome();
  els.navHud.hidden = false;
  els.navNext.textContent = 'Arrived';
  els.navNext.title = 'Arrived';
  if (els.navTurnDist) els.navTurnDist.textContent = '';
  setTurnIcon(4);
  if (els.navEta) els.navEta.textContent = 'Arrived';
  els.navRemaining.textContent = dest ? dest.label : '';
  els.navStatus.textContent = '';
  els.stopNavBtn.hidden = false;
  els.stopNavBtn.textContent = 'Done';
  speak('You have arrived.');
  clearError();
}
function stopNavigation(center = null) {
  if (nav.watchId != null) { navigator.geolocation.clearWatch(nav.watchId); nav.watchId = null; }
  releaseWakeLock();
  cancelSpeech();
  try { nav.audioCtx?.suspend(); } catch {}
  rerouteCtrl?.abort(); rerouteSeq++;
  nav.rerouting = false;
  nav.gpsError = false;
  nav.active = false;
  nav.offRouteCount = 0;
  setNavDetached(false);
  els.navHud.hidden = true;
  els.navNote.textContent = '';
  els.stopNavBtn.textContent = 'Stop navigation';
  updateSpeedChip(null);
  document.body.classList.remove('navigating', 'arrived');
  placeTrafficToggle();
  syncPlannerChrome();
  resetCameraNorthUp(center);
  updateStartNavBtn();
}
function startNavigation(opts = {}) {
  hidePlaceCard();
  if (!route || nav.active || !('geolocation' in navigator)) {
    if (!('geolocation' in navigator)) showError('Geolocation is not supported on this device.');
    return;
  }
  clearError();
  const resume = opts && typeof opts === 'object' && Number.isFinite(opts.currentDist);
  nav.active = true;
  nav.currentDist = resume ? Math.max(0, Math.min(opts.currentDist, route.total || 0)) : 0;
  nav.maneuverIdx = resume && Number.isInteger(opts.maneuverIdx)
    ? Math.max(0, Math.min(opts.maneuverIdx, Math.max(0, route.maneuvers.length - 1))) : 0;
  nav.spoken.clear(); nav.prefetched.clear(); nav.offRouteCount = 0; nav.lastRerouteAt = 0; nav.rerouting = false;
  setNavDetached(false);
  document.body.classList.remove('arrived');
  document.body.classList.add('navigating');
  placeTrafficToggle();
  syncPlannerChrome();
  els.navHud.hidden = false;
  els.navStatus.textContent = '';
  els.navNote.textContent = '';
  updateHud();
  // Heading-up 3D pose immediately (zoom set once here; later fixes preserve pinch zoom).
  nav.heading = null;
  const firstFix = nav.lastFix;
  const poseCenter = firstFix ? [firstFix.lon, firstFix.lat]
    : route.coords.length ? [route.coords[0].lon, route.coords[0].lat] : null;
  if (poseCenter) {
    const poseProj = firstFix && route.coords.length
      ? projectToRoute(firstFix.lat, firstFix.lon, route) : { seg: 0 };
    const gpsHeading = firstFix && typeof firstFix.heading === 'number' && isFinite(firstFix.heading) && firstFix.heading >= 0
      ? firstFix.heading : null;
    followCamera(poseCenter, smoothHeading(gpsHeading ?? routeBearingAt(poseProj)), { applyZoom: true });
  }
  // Both inside the tap gesture (iOS unlock requirements):
  unlockSpeech();
  if (nav.audio.ping) unlockPing();
  acquireWakeLock();
  updateStartNavBtn();
  nav.watchId = navigator.geolocation.watchPosition(onNavPosition, (err) => {
    if (!nav.active) return;
    if (err && err.code === 1) {
      showError(`Navigation stopped: ${geoErrorText(err)}`);
      stopNavigation(); // permission lost: route retained -> Start (retry) available
      return;
    }
    // Transient GPS gap (POSITION_UNAVAILABLE/TIMEOUT): keep the watch alive and note it.
    nav.gpsError = true;
    els.navStatus.textContent = err?.code === 3
      ? 'GPS timed out — waiting for a signal…'
      : 'GPS signal unavailable — waiting for a fix…';
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 });
}

// ---------- tile-version refresh / online ----------
async function checkTileVersion() {
  try {
    const res = await fetch('/tiles/current.json', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (data?.file && tileFile && data.file !== tileFile) els.tileBanner.hidden = false;
  } catch { /* offline etc: banner handled by offline events */ }
}
function updateOfflineBanner() {
  els.offlineBanner.hidden = navigator.onLine;
}

// ---------- Ask Ash (voice + shared assistant gateway) ----------
const ASH_APP_ID = 'maps.br3.space';
const ASH_TOKEN_KEY = 'maps-ash-token';
const ASH_SESSION_KEY = 'maps-ash-session';
const VOICE_LANG_KEY = 'maps-voice-lang';
let ashRecognition = null;
let ashBusy = false;
function ashUuid() {
  try { if (crypto.randomUUID) return crypto.randomUUID(); } catch { /* fall through */ }
  const b = new Uint8Array(16);
  try { crypto.getRandomValues(b); } catch { for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256); }
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function ashToken() {
  let tok = '';
  try { tok = localStorage.getItem(ASH_TOKEN_KEY) || ''; } catch { /* storage blocked */ }
  if (tok) return tok;
  const entered = window.prompt('Ash token');
  if (entered === null) return '';
  tok = entered.trim();
  if (!tok) return '';
  try { localStorage.setItem(ASH_TOKEN_KEY, tok); } catch { /* session-only */ }
  return tok;
}
function ashSessionId() {
  let s = '';
  try { s = localStorage.getItem(ASH_SESSION_KEY) || ''; } catch { /* storage blocked */ }
  if (!s) {
    s = ashUuid();
    try { localStorage.setItem(ASH_SESSION_KEY, s); } catch { /* session-only */ }
  }
  return s;
}
function ashVoiceLang() {
  let v = '';
  try { v = localStorage.getItem(VOICE_LANG_KEY) || ''; } catch { /* storage blocked */ }
  if (v === 'el-GR' || v === 'en-US') return v;
  return String(navigator.language || 'en').toLowerCase().startsWith('el') ? 'el-GR' : 'en-US';
}
function ashSetVoiceLang(v) { try { localStorage.setItem(VOICE_LANG_KEY, v); } catch { /* session-only */ } }
function ashStoredToken() {
  try { return localStorage.getItem(ASH_TOKEN_KEY) || ''; } catch { return ''; }
}
function ashAliasesPayload() {
  const aliases = {};
  for (const p of favouritePlaces) {
    for (const a of p.aliases || []) {
      const key = String(a).trim().replace(/\s+/g, ' ');
      if (!key || [...key].length > 60) continue;
      const label = [...String(p.name || p.label || key).trim().replace(/\s+/g, ' ')].slice(0, 80).join('') || key;
      aliases[key] = {
        lat: Number(Number(p.lat).toFixed(6)),
        lon: Number(Number(p.lon).toFixed(6)),
        label,
      };
    }
  }
  return aliases;
}
async function syncAliasesFromServer() {
  const tok = ashStoredToken();
  if (!tok) return;
  try {
    const res = await fetch('/ash/aliases', { headers: { Authorization: `Bearer ${tok}` }, cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const list = data?.aliases && typeof data.aliases === 'object' && !Array.isArray(data.aliases) ? data.aliases : {};
    let changed = false;
    const favs = new Map(favouritePlaces.map((p) => [placeKey(p), p]));
    for (const [alias, entry] of Object.entries(list)) {
      const lat = Number(entry?.lat), lon = Number(entry?.lon);
      if (!isFinite(lat) || !isFinite(lon)) continue;
      const fav = favs.get(placeKey({ lat, lon }));
      if (!fav) continue;
      const before = fav.aliases || [];
      const merged = normalizeAliases([...before, alias]);
      if (merged.length !== before.length || merged.some((a, i) => a !== before[i])) {
        fav.aliases = merged;
        changed = true;
      }
    }
    if (changed) {
      saveStoredPlaces(FAVOURITES_KEY, favouritePlaces);
      if (listMode === 'favorites') renderFavoritesOnly();
      else if (listMode === 'suggest') showSuggestions();
    }
  } catch { /* offline/session-only */ }
}
async function syncAliasesToServer() {
  const tok = ashStoredToken();
  if (!tok) return;
  try {
    const res = await fetch('/ash/aliases', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ aliases: ashAliasesPayload() }),
    });
    if (res.status === 401) {
      try { localStorage.removeItem(ASH_TOKEN_KEY); } catch { /* storage blocked */ }
      setSearchStatus('Ash token rejected — enter it again when asking Ash.');
    } else if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j?.error) msg = j.error; } catch { /* not JSON */ }
      setSearchStatus(`Alias sync failed: ${msg}`);
    }
  } catch { /* offline/session-only */ }
}
function ashContext() {
  // Only send real user coordinates; map center is just the last viewport and
  // would override Ash's Home Assistant location fallback.
  const loc = start || nav.lastFix;
  const aliases = {};
  for (const p of favouritePlaces) {
    for (const a of p.aliases || []) {
      aliases[a] = {
        lat: Number(Number(p.lat).toFixed(6)),
        lon: Number(Number(p.lon).toFixed(6)),
        label: p.name || p.label,
      };
    }
  }
  return {
    ...(loc ? { lat: Number(Number(loc.lat).toFixed(6)), lon: Number(Number(loc.lon).toFixed(6)) } : {}),
    ...(Object.keys(aliases).length ? { aliases } : {}),
    mode,
    lang: ashVoiceLang(),
    dest: dest ? { lat: dest.lat, lon: dest.lon, label: dest.label } : null,
    routeActive: !!route,
    navigating: !!nav.active,
    avoidHighways: routeOpts.avoidHighways,
    avoidNarrowStreets: routeOpts.avoidNarrowStreets,
    theme: currentTheme,
  };
}
function speakAssistant(text) {
  if (!text || !hasSpeech()) return;
  cancelSpeech();
  unlockPing();
  const seq = ttsSeq;
  serverSpeak(text, seq).catch((err) => {
    if (seq !== ttsSeq || err?.name === 'AbortError') return;
    browserSpeak(text);
  });
}
function ashSetMode(newMode) {
  if (!['auto', 'bicycle', 'pedestrian'].includes(newMode) || newMode === mode) return;
  mode = newMode;
  applyModeButtons();
  if (nav.active) stopNavigation();
  rerouteCtrl?.abort(); rerouteSeq++;
  if (start && dest) { clearRouteDisplay(); requestRoute(); }
}
function ashShowPlaces(rawPlaces) {
  const places = (Array.isArray(rawPlaces) ? rawPlaces : []).map((raw) => {
    const p = normalizePlace(raw);
    if (!p) return null;
    if (typeof raw?.distance === 'number' && isFinite(raw.distance)) p.distance = raw.distance;
    if (typeof raw?.rating === 'number' && isFinite(raw.rating)) p.rating = raw.rating;
    if (typeof raw?.ratingCount === 'number' && isFinite(raw.ratingCount)) p.ratingCount = raw.ratingCount;
    if (raw?.ratingSource) p.ratingSource = String(raw.ratingSource);
    return p;
  }).filter(Boolean);
  if (!places.length) { setSearchStatus('No places found.'); return; }
  searchTarget = 'dest';
  updateSearchModeUi();
  hidePlaceCard();
  closeResults();
  listMode = 'search';
  setFavExpanded(false);
  searchHadResults = true;
  setSearchStatus(`${places.length} result${places.length === 1 ? '' : 's'} found.`);
  for (const p of places) els.searchResults.appendChild(makeResultRow(p, { outside: !inCoverage(p.lat, p.lon) }));
  els.searchResults.hidden = false;
}
function ashSetRouteOptions(action) {
  if (!action || typeof action !== 'object') return;
  if (typeof action.avoid_highways !== 'boolean' && typeof action.avoid_narrow_streets !== 'boolean') return;
  const changed = setRouteOptsFromFlags(action);
  if (changed) recomputeRouteForOpts();
}
function ashNavigate(action) {
  const d = normalizePlace(action.destination);
  if (!d || !inCoverage(d.lat, d.lon)) return;
  setRouteOptsFromFlags(action); // apply before pickPlace/requestRoute so the route uses them
  if (['auto', 'bicycle', 'pedestrian'].includes(action.mode) && action.mode !== mode) {
    mode = action.mode;
    applyModeButtons();
  }
  searchTarget = 'dest';
  updateSearchModeUi();
  const s = action.start ? normalizePlace(action.start) : null;
  if (s && inCoverage(s.lat, s.lon)) setStart({ ...s, label: action.start.label || s.label || 'My location' });
  pickPlace(d);
  if (!start) useMyLocation('start');
}
function applyAshActions(actions) {
  if (!Array.isArray(actions)) return;
  for (const action of actions) {
    if (!action || typeof action !== 'object') continue;
    if (action.type === 'set_mode') ashSetMode(action.mode);
    else if (action.type === 'set_route_options') ashSetRouteOptions(action);
    else if (action.type === 'show_places') ashShowPlaces(action.places);
    else if (action.type === 'navigate') ashNavigate(action);
  }
}
const ASH_LOG_TTL_MS = 10000;
let ashLogPendingExpiry = [];
function ashLogOpen(open) {
  const panel = els.ashLog;
  if (!panel) return;
  panel.hidden = !open;
  els.ashLogToggle?.setAttribute('aria-expanded', String(!!open));
  if (open && els.ashLogBody) els.ashLogBody.scrollTop = 0;
}
function ashLogClock() {
  try { return new Date().toLocaleTimeString([], { hour12: false }); } catch { return ''; }
}
function ashLogAdd(kind, label, text = '') {
  const body = els.ashLogBody;
  if (!body) return { update() {} };
  els.ashLogEmpty?.setAttribute('hidden', '');
  const entry = document.createElement('div');
  entry.className = `ash-log-entry ${kind}`;
  const meta = document.createElement('div');
  meta.className = 'ash-log-meta';
  meta.textContent = `${ashLogClock()} · ${label}`;
  const value = document.createElement('div');
  value.className = 'ash-log-text';
  value.textContent = text;
  entry.append(meta, value);
  body.prepend(entry);
  body.scrollTop = 0;
  const armExpiry = () => {
    const expire = setTimeout(() => {
      entry.remove();
      if (!body.children.length && !ashBusy) ashLogOpen(false);
    }, ASH_LOG_TTL_MS);
    return expire;
  };
  let expire = null;
  if (ashBusy) ashLogPendingExpiry.push(() => { expire = armExpiry(); });
  else expire = armExpiry();
  return {
    update(nextText, nextLabel = label) {
      if (nextText !== undefined) value.textContent = nextText;
      meta.textContent = `${ashLogClock()} · ${nextLabel}`;
    },
    expiresIn: () => expire,
  };
}
function ashLogContext(ctx) {
  const parts = [];
  if (Number.isFinite(ctx?.lat) && Number.isFinite(ctx?.lon)) parts.push(`location ${ctx.lat}, ${ctx.lon}`);
  else parts.push('location: none');
  if (ctx?.mode) parts.push(`mode ${ctx.mode}`);
  const aliases = Object.keys(ctx?.aliases || {});
  if (aliases.length) parts.push(`aliases: ${aliases.join(', ')}`);
  return parts.join(' · ');
}
function ashLogAction(action) {
  if (action?.type === 'navigate') {
    const d = action.destination || {};
    const name = d.label || d.name || (d.lat != null ? `${d.lat}, ${d.lon}` : 'destination');
    return `navigate -> ${name}${action.mode ? ` (${action.mode})` : ''}`;
  }
  if (action?.type === 'show_places') {
    const names = (action.places || []).map((p) => p?.name || p?.label).filter(Boolean).slice(0, 6);
    return `show_places (${(action.places || []).length})${names.length ? ': ' + names.join(', ') : ''}`;
  }
  if (action?.type === 'set_mode') return `set_mode -> ${action.mode || ''}`;
  if (action?.type === 'set_route_options') {
    const parts = [];
    if (typeof action.avoid_highways === 'boolean') parts.push(`highways:${action.avoid_highways ? 'avoid' : 'allow'}`);
    if (typeof action.avoid_narrow_streets === 'boolean') parts.push(`narrow:${action.avoid_narrow_streets ? 'avoid' : 'allow'}`);
    return `set_route_options -> ${parts.join(', ')}`;
  }
  try { return JSON.stringify(action); } catch { return String(action?.type || 'action'); }
}
function ashVoiceButtons() {
  return [els.ashVoiceBtn, els.navAshVoiceBtn].filter(Boolean);
}
function setAshVoicePressed(pressed) {
  for (const btn of ashVoiceButtons()) btn.setAttribute('aria-pressed', String(!!pressed));
}
function setAshVoiceBusy(busy) {
  for (const btn of ashVoiceButtons()) {
    btn.disabled = !!busy;
    if (busy) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute('aria-busy');
  }
}
async function askAsh(text, { source = 'text' } = {}) {
  if (ashBusy || !text || !String(text).trim()) return;
  const token = ashToken();
  if (!token) return;
  ashBusy = true;
  setAshVoiceBusy(true);
  closeResults();
  setSearchStatus('Asking Ash…');
  const started = Date.now();
  const elapsedSec = () => ((Date.now() - started) / 1000).toFixed(1);
  ashLogOpen(true);
  ashLogAdd('you', source === 'voice' ? 'You · voice transcript' : 'You', String(text));
  const ctx = ashContext();
  ashLogAdd('context', 'Context sent', ashLogContext(ctx));
  const statusLog = ashLogAdd('status', 'Request', 'Sending to Ash…');
  try {
    const res = await fetch('/ash/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        appId: ASH_APP_ID, sessionId: ashSessionId(),
        input: { type: 'text', text: String(text) },
        context: ctx, output: ['text', 'audio'], stream: true,
      }),
    });
    if (res.status === 401) {
      try { localStorage.removeItem(ASH_TOKEN_KEY); } catch { /* storage blocked */ }
      setSearchStatus('');
      statusLog.update(`Rejected after ${elapsedSec()}s`, 'Error');
      ashLogAdd('error', 'Error', 'Ash token rejected. Try again to enter it.');
      showError('Ash token rejected. Try again to enter it.');
      return;
    }
    if (!res.ok || !res.body) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j?.error) msg = j.error; } catch { /* not JSON */ }
      setSearchStatus('');
      statusLog.update(`Failed after ${elapsedSec()}s`, 'Error');
      ashLogAdd('error', 'Error', `Ash: ${msg}`);
      showError(`Ash: ${msg}`);
      return;
    }
    statusLog.update('Accepted', 'Status');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '', final = null, failure = null, replyLog = null, replyText = '';
    const handleLine = (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === 'status') { setSearchStatus(msg.text || ''); statusLog.update(msg.text || 'Thinking…', 'Status'); }
      else if (msg.type === 'delta') {
        if (!msg.text) return;
        replyText += msg.text;
        if (!replyLog) replyLog = ashLogAdd('reply', 'Reply · streaming', replyText);
        else replyLog.update(replyText, 'Reply · streaming');
      }
      else if (msg.type === 'result') final = msg;
      else if (msg.type === 'error') { failure = msg.message || 'failed'; ashLogAdd('error', 'Error', failure); }
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handleLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    }
    buf += dec.decode();
    if (buf) handleLine(buf);
    if (failure) {
      setSearchStatus('');
      statusLog.update(`Failed after ${elapsedSec()}s`, 'Error');
      showError(`Ash: ${failure}`);
      return;
    }
    if (!final) {
      setSearchStatus('');
      statusLog.update(`Failed after ${elapsedSec()}s`, 'Error');
      ashLogAdd('error', 'Error', 'Ash: no reply.');
      showError('Ash: no reply.');
      return;
    }
    setSearchStatus('');
    statusLog.update(`Completed in ${elapsedSec()}s`, 'Done');
    if (final.text) {
      if (replyLog) replyLog.update(final.text, 'Reply');
      else ashLogAdd('reply', 'Reply', final.text);
    }
    const actions = Array.isArray(final.actions) ? final.actions : [];
    if (actions.length) for (const action of actions) ashLogAdd('action', 'Action', ashLogAction(action));
    else ashLogAdd('action', 'Actions', 'none');
    if (final.text) speakAssistant(final.text);
    applyAshActions(final.actions);
  } catch {
    setSearchStatus('');
    statusLog.update(`Failed after ${elapsedSec()}s`, 'Error');
    ashLogAdd('error', 'Error', 'Could not reach Ash.');
    showError('Could not reach Ash.');
  } finally {
    ashBusy = false;
    setAshVoiceBusy(false);
    for (const arm of ashLogPendingExpiry.splice(0)) arm();
    if (!els.ashLogBody?.children.length) ashLogOpen(false);
  }
}
function initAshVoice() {
  const buttons = ashVoiceButtons();
  if (!buttons.length) return;
  const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Ctor) { for (const btn of buttons) btn.hidden = true; return; }
  for (const btn of buttons) btn.hidden = false;
  let pressTimer = null, longPressed = false;
  const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; };
  for (const btn of buttons) {
    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      longPressed = false;
      clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        longPressed = true;
        const next = ashVoiceLang() === 'el-GR' ? 'en-US' : 'el-GR';
        ashSetVoiceLang(next);
        setSearchStatus(next === 'el-GR' ? 'Voice language: Greek' : 'Voice language: English');
        setTimeout(() => { if (!ashRecognition && !ashBusy) setSearchStatus(''); }, 1500);
      }, 600);
    });
    btn.addEventListener('pointerup', cancelPress);
    btn.addEventListener('pointerleave', cancelPress);
    btn.addEventListener('pointercancel', cancelPress);
    btn.addEventListener('click', () => {
      if (longPressed) { longPressed = false; return; }
      if (ashBusy) return;
      if (ashRecognition) { try { ashRecognition.stop(); } catch { /* already stopped */ } return; }
      // Unlock audio synchronously inside the tap gesture so the Ash reply can speak.
      unlockPing();
      if (!ashToken()) return;
      const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!Rec) return;
      const rec = new Rec();
      ashRecognition = rec;
      rec.lang = ashVoiceLang();
      rec.continuous = false;
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      let transcript = '';
      setAshVoicePressed(true);
      setSearchStatus('Listening…');
      rec.onresult = (ev) => {
        const alt = ev.results?.[0]?.[0];
        transcript = String(alt?.transcript || '').trim();
      };
      rec.onerror = (ev) => {
        const err = ev?.error;
        if (err === 'no-speech') setSearchStatus('No speech heard.');
        else if (err === 'not-allowed' || err === 'service-not-allowed') { setSearchStatus(''); showError('Microphone permission denied.'); }
        else if (err !== 'aborted') { setSearchStatus(''); showError('Voice input failed. Try again.'); }
      };
      rec.onend = () => {
        if (ashRecognition === rec) ashRecognition = null;
        setAshVoicePressed(false);
        if (transcript) void askAsh(transcript, { source: 'voice' });
        else if (els.searchStatus.textContent === 'Listening…') setSearchStatus('');
      };
      try { rec.start(); } catch {
        ashRecognition = null;
        setAshVoicePressed(false);
        setSearchStatus('');
        showError('Could not start voice input.');
      }
    });
  }
}

// ---------- session persistence (survive reload in the same tab) ----------
function validSessionPoint(p) {
  return !!p && typeof p === 'object' && Number.isFinite(p.lat) && Number.isFinite(p.lon)
    && inCoverage(p.lat, p.lon) && typeof p.label === 'string';
}
function validSessionRoute(r) {
  return !!r && typeof r === 'object' && Array.isArray(r.coords) && r.coords.length >= 2
    && Array.isArray(r.cum) && r.cum.length === r.coords.length
    && Array.isArray(r.maneuvers) && Number.isFinite(r.total);
}
function saveSession() {
  if (!els.searchInput || !els.panel) return;
  const center = map ? map.getCenter() : null;
  const data = {
    v: 1,
    start, dest, mode, route,
    routeOpts: { ...routeOpts },
    searchTarget,
    searchText: els.searchInput.value || '',
    searchOpen: !!(els.searchResults && !els.searchResults.hidden),
    searching: els.searchStatus?.textContent === 'Searching…',
    listMode,
    panelOpen: !els.panel.hidden,
    sheetOpen: els.panel.classList.contains('sheet-open'),
    place: placeCardPlace && els.placeCard && !els.placeCard.hidden ? placeCardPlace : null,
    view: map && center ? {
      center: [center.lng, center.lat], zoom: map.getZoom(),
      bearing: map.getBearing(), pitch: map.getPitch(),
    } : null,
    nav: nav.active ? { currentDist: nav.currentDist, maneuverIdx: nav.maneuverIdx } : null,
  };
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(data)); } catch { /* storage blocked/full */ }
}
function restoreSession() {
  let s = null;
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (raw) s = JSON.parse(raw);
  } catch { return null; }
  if (!s || s.v !== 1) return null;
  if (['auto', 'bicycle', 'pedestrian'].includes(s.mode)) mode = s.mode;
  if (s.routeOpts && typeof s.routeOpts === 'object') {
    routeOpts = { avoidHighways: s.routeOpts.avoidHighways === true, avoidNarrowStreets: s.routeOpts.avoidNarrowStreets === true };
  }
  start = validSessionPoint(s.start) ? s.start : null;
  dest = validSessionPoint(s.dest) ? s.dest : null;
  route = validSessionRoute(s.route) ? s.route : null;
  if (!start || !dest) route = null;
  if (s.searchTarget === 'start' || s.searchTarget === 'dest') searchTarget = s.searchTarget;
  if (typeof s.searchText === 'string') els.searchInput.value = s.searchText;
  updateSearchModeUi();
  applyModeButtons();
  applyRouteOptButtons();
  refreshEndpointUI();
  if (route) renderRouteSummary();
  updateStartNavBtn();
  if (s.panelOpen) setPanelOpen(true);
  if (s.panelOpen && s.sheetOpen) setSheetOpen(true);
  if (s.place && validSessionPoint(s.place)) showPlaceCard(s.place);
  if (s.searchOpen || s.searching) {
    const q = (els.searchInput.value || '').trim();
    if (q.length >= 2) runSearch(q);
    else if (s.listMode === 'favorites') renderFavoritesOnly();
    else showSuggestions();
  }
  const view = s.view && Array.isArray(s.view.center) && s.view.center.length === 2
    && Number.isFinite(s.view.center[0]) && Number.isFinite(s.view.center[1])
    && Number.isFinite(s.view.zoom) ? s.view : null;
  return {
    nav: route && s.nav && Number.isFinite(s.nav.currentDist) ? s.nav : null,
    view,
    reroute: !route && start && dest,
  };
}

// ---------- boot ----------
async function loadStyle(tile, theme = currentTheme) {
  const file = theme === 'dark' ? './style-dark.json' : './style.json';
  const styleRes = await fetch(file);
  if (!styleRes.ok) throw new Error(`${file} failed (HTTP ${styleRes.status})`);
  const text = await styleRes.text();
  const replaced = text.split('__ORIGIN__').join(location.origin).split('__TILES__').join(tile);
  return JSON.parse(replaced);
}
// ---------- location timeline (Dawarich via same-origin /history/* proxy) ----------
const TIMELINE_DATE_KEY = 'maps-timeline-date';
const TIMELINE_COLORS = {
  light: { casing: '#ffffff', line: '#0b57d0', visit: '#188038' },
  dark: { casing: '#0b1220', line: '#7ab3ff', visit: '#34a853' },
};
let timelineDate = timelineToday();
let timelineSeq = 0;
let timelineEntriesData = [];
let timelinePointsData = [];
function timelineToday() { return timelineFormatDate(new Date()); }
function timelineFormatDate(dt) {
  const p = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}`;
}
function shiftTimelineDate(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return timelineFormatDate(new Date(y, m - 1, d + delta));
}
function loadTimelineDate() {
  try {
    const v = localStorage.getItem(TIMELINE_DATE_KEY);
    if (/^\d{4}-\d{2}-\d{2}$/.test(v || '')) return v;
  } catch { /* storage blocked */ }
  return timelineToday();
}
function saveTimelineDate(date) {
  try { localStorage.setItem(TIMELINE_DATE_KEY, date); } catch { /* storage blocked */ }
}
function timelineTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function timelineDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}
function timelineEntryPoint(entry) {
  for (const c of [entry?.center, entry?.place, entry?.area]) {
    if (!c) continue;
    const lat = Number(c.lat), lon = Number(c.lng);
    if (Number.isFinite(lat) && Number.isFinite(lon)) return { lat, lon };
  }
  return null;
}
function installTimelineLayers() {
  if (!map || !map.getStyle()) return false;
  if (map.getSource('timeline-track')) { drawTimeline(); return true; }
  try {
    const c = TIMELINE_COLORS[currentTheme] || TIMELINE_COLORS.light;
    map.addSource('timeline-track', { type: 'geojson', data: emptyRouteGeoJSON() });
    map.addSource('timeline-visits', { type: 'geojson', data: emptyRouteGeoJSON() });
    const beforeId = firstSymbolId();
    const addOpts = beforeId ? [beforeId] : [];
    map.addLayer({ id: 'timeline-track-casing', type: 'line', source: 'timeline-track',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': c.casing, 'line-width': 7, 'line-opacity': 0.9 } }, ...addOpts);
    map.addLayer({ id: 'timeline-track-line', type: 'line', source: 'timeline-track',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': c.line, 'line-width': 4 } }, ...addOpts);
    map.addLayer({ id: 'timeline-visit-dot', type: 'circle', source: 'timeline-visits',
      paint: { 'circle-radius': 7, 'circle-color': c.visit,
        'circle-stroke-color': c.casing, 'circle-stroke-width': 2 } }, ...addOpts);
  } catch { return false; }
  drawTimeline();
  return true;
}
function drawTimeline() {
  if (!map || !map.getStyle()) return;
  const trackSrc = map.getSource('timeline-track');
  const visitSrc = map.getSource('timeline-visits');
  const coords = [];
  for (const p of timelinePointsData) {
    const lon = Number(p.longitude ?? p.lon), lat = Number(p.latitude ?? p.lat);
    if (Number.isFinite(lat) && Number.isFinite(lon)) coords.push([lon, lat]);
  }
  if (trackSrc) {
    trackSrc.setData(coords.length >= 2
      ? { type: 'Feature', geometry: { type: 'LineString', coordinates: coords } }
      : emptyRouteGeoJSON());
  }
  if (visitSrc) {
    const features = [];
    for (const e of timelineEntriesData) {
      const pt = timelineEntryPoint(e);
      if (!pt) continue;
      features.push({ type: 'Feature',
        geometry: { type: 'Point', coordinates: [pt.lon, pt.lat] },
        properties: { name: e.name || e.place?.name || 'Visited place' } });
    }
    visitSrc.setData({ type: 'FeatureCollection', features });
  }
}
function fitTimelineDay() {
  if (!map) return;
  const b = new maplibregl.LngLatBounds();
  for (const p of timelinePointsData) {
    const lon = Number(p.longitude ?? p.lon), lat = Number(p.latitude ?? p.lat);
    if (Number.isFinite(lat) && Number.isFinite(lon)) b.extend([lon, lat]);
  }
  for (const e of timelineEntriesData) {
    const pt = timelineEntryPoint(e);
    if (pt) b.extend([pt.lon, pt.lat]);
  }
  if (!b.isEmpty()) {
    map.fitBounds(b, { padding: overlayPadding(), duration: reducedMotion() ? 0 : 500, maxZoom: 15 });
  }
}
function renderTimelineDay(day, points) {
  const list = els.timelineList;
  if (!list) return;
  list.replaceChildren();
  const s = day?.summary;
  const parts = [];
  if (s?.total_distance != null) parts.push(`${s.total_distance} ${s.distance_unit || 'km'}`);
  if (s?.places_visited) parts.push(`${s.places_visited} place${s.places_visited === 1 ? '' : 's'}`);
  if (points.length) parts.push(`${points.length} point${points.length === 1 ? '' : 's'}`);
  els.timelineSummary.textContent = parts.length ? parts.join(' · ')
    : (day ? 'No movement recorded.' : 'No location history for this day.');
  if (!timelineEntriesData.length) {
    const empty = document.createElement('p');
    empty.className = 'timeline-empty';
    empty.textContent = points.length
      ? 'Points recorded, no visits or journeys detected yet.'
      : 'No location points for this day. Check that the phone app is tracking and uploading.';
    list.append(empty);
    return;
  }
  for (const e of timelineEntriesData) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'timeline-entry';
    const time = document.createElement('span');
    time.className = 'timeline-entry-time';
    time.textContent = `${timelineTime(e.started_at)} – ${timelineTime(e.ended_at)}`;
    const title = document.createElement('span');
    title.className = 'timeline-entry-title';
    const meta = document.createElement('span');
    meta.className = 'timeline-entry-meta';
    if (e.type === 'visit') {
      title.textContent = e.name || e.place?.name || 'Visited place';
      meta.textContent = e.duration != null ? `Stayed ${timelineDuration(e.duration)}` : 'Visit';
      btn.addEventListener('click', () => {
        const pt = timelineEntryPoint(e);
        if (pt && map) map.flyTo({ center: [pt.lon, pt.lat], zoom: Math.max(map.getZoom(), 14),
          duration: reducedMotion() ? 0 : 500 });
      });
    } else {
      const mode = (e.dominant_mode || '').toString();
      const modeLabel = mode && mode !== 'unknown' ? mode.charAt(0).toUpperCase() + mode.slice(1) : 'Journey';
      title.textContent = e.continuation_of_date ? `${modeLabel} (continued)` : modeLabel;
      const bits = [];
      if (e.day_distance != null && e.continuation_of_date) bits.push(`${e.day_distance} ${e.distance_unit || 'km'}`);
      else if (e.distance != null) bits.push(`${e.distance} ${e.distance_unit || 'km'}`);
      if (e.duration != null) bits.push(timelineDuration(e.duration));
      meta.textContent = bits.join(' · ');
      btn.addEventListener('click', fitTimelineDay);
    }
    btn.append(time, title, meta);
    list.append(btn);
  }
}
async function loadTimeline(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return;
  const seq = ++timelineSeq;
  timelineDate = date;
  if (els.timelineDate) els.timelineDate.value = date;
  if (els.timelineNext) els.timelineNext.disabled = date >= timelineToday();
  saveTimelineDate(date);
  if (els.timelineSummary) els.timelineSummary.textContent = 'Loading…';
  els.timelineList?.replaceChildren();
  const startAt = `${date}T00:00:00`;
  const endAt = `${date}T23:59:59`;
  let day = null, points = [];
  try {
    const [tlRes, ptRes] = await Promise.all([
      timedFetch(`/history/timeline?start_at=${date}&end_at=${date}`, {}, 15000),
      timedFetch(`/history/points?start_at=${encodeURIComponent(startAt)}&end_at=${encodeURIComponent(endAt)}&order=asc&per_page=10000&slim=true`, {}, 15000),
    ]);
    if (seq !== timelineSeq) return;
    if (!tlRes.ok) throw new Error(`Timeline failed (HTTP ${tlRes.status}).`);
    const tl = await tlRes.json();
    day = tl?.days?.[0] || null;
    if (ptRes.ok) {
      const pj = await ptRes.json();
      points = Array.isArray(pj) ? pj : [];
    }
  } catch (err) {
    if (seq !== timelineSeq) return;
    timelineEntriesData = [];
    timelinePointsData = [];
    drawTimeline();
    if (els.timelineSummary) {
      els.timelineSummary.textContent = networkErrorText(err, err?.timedOut, 'Timeline') || 'Could not load timeline.';
    }
    return;
  }
  timelineEntriesData = Array.isArray(day?.entries) ? day.entries : [];
  timelinePointsData = points;
  drawTimeline();
  renderTimelineDay(day, points);
  fitTimelineDay();
}
function setTimelineOpen(open) {
  if (!els.timelinePanel) return;
  if (open) {
    if (els.panel && !els.panel.hidden) setPanelOpen(false);
    hidePlaceCard();
  } else {
    timelineSeq++;
    timelineEntriesData = [];
    timelinePointsData = [];
    drawTimeline();
  }
  els.timelinePanel.hidden = !open;
  els.timelineToggle?.setAttribute('aria-expanded', String(!!open));
  els.timelineToggle?.setAttribute('aria-label', open ? 'Hide timeline' : 'Show timeline');
  els.timelineToggle?.setAttribute('title', open ? 'Hide timeline' : 'Timeline');
  document.body.classList.toggle('timeline-open', !!open);
  if (open) loadTimeline(timelineDate);
}

async function init() {
  for (const id of ['search-input','search-results','search-status','start-label','dest-label',
    'start-search-btn','dest-search-btn','swap-endpoints','fav-toggle','ash-voice-btn','nav-ash-voice-btn','open-planner-btn','planner-close',
    'place-card','place-name','place-address','place-meta','place-close','place-navigate-btn','place-call','place-website','place-google',
    'place-lookup-btn','place-resources','place-res-call','place-res-website','place-res-reviews','place-res-wiki','place-lookup-status',
    'place-details-dialog','place-details-title','place-details-text','place-details-link',
    'error-box','error-text','error-dismiss','route-summary','route-loading','turns','turn-list',
    'start-nav-btn','stop-nav-btn','nav-note','nav-hud','nav-next','nav-remaining','nav-status',
    'offline-banner','tile-banner','tile-reload-btn','boot-error','boot-error-text','boot-retry','theme-toggle',
    'panel','topbar','sheet-toggle','sheet-body','sheet-handle-text','map-hint',
    'nav-turn-card','nav-turn-icon','nav-turn-dist','nav-eta','nav-speed','nav-speed-val','nav-bottom-row',
    'nav-side','nav-action-row','nav-audio-btn','nav-audio-label','nav-walk-btn','nav-recenter-btn','traffic-toggle','attrib-dialog',
    'attrib-close','tomtom-year','walk-confirm-dialog','walk-confirm-yes','walk-confirm-no',
    'opt-highways','opt-narrow',
    'ash-log-toggle','ash-log','ash-log-close','ash-log-body','ash-log-empty',
    'timeline-toggle','timeline-panel','timeline-close','timeline-prev','timeline-next',
    'timeline-today','timeline-date','timeline-summary','timeline-list']) {
    els[id.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = $(id);
  }
  els.searchInput = $('search-input');
  loadSearchData();
  void syncAliasesFromServer();
  updateSearchModeUi();
  loadAudioPrefs();
  applyAudioButtons();
  loadTrafficPref();
  applyTrafficButton();
  loadRouteOpts();
  applyRouteOptButtons();
  applyTrafficAttribution();
  applyTheme(resolvedTheme());
  els.themeToggle.addEventListener('click', () => {
    setTheme(currentTheme === 'dark' ? 'light' : 'dark', { persist: true });
  });
  els.trafficToggle.addEventListener('click', () => setTraffic(!trafficOn, { persist: true }));
  els.optHighways?.addEventListener('click', () => toggleRouteOpt('avoidHighways'));
  els.optNarrow?.addEventListener('click', () => toggleRouteOpt('avoidNarrowStreets'));
  els.attribDialog?.addEventListener('click', (e) => {
    if (e.target === els.attribDialog) els.attribDialog.close();
  });
  els.ashLogToggle?.addEventListener('click', () => ashLogOpen(!!els.ashLog?.hidden));
  els.ashLogClose?.addEventListener('click', () => ashLogOpen(false));
  timelineDate = loadTimelineDate();
  if (els.timelineDate) { els.timelineDate.max = timelineToday(); els.timelineDate.value = timelineDate; }
  els.timelineToggle?.addEventListener('click', () => setTimelineOpen(!!els.timelinePanel?.hidden));
  els.timelineClose?.addEventListener('click', () => setTimelineOpen(false));
  els.timelinePrev?.addEventListener('click', () => loadTimeline(shiftTimelineDate(timelineDate, -1)));
  els.timelineNext?.addEventListener('click', () => {
    if (timelineDate < timelineToday()) loadTimeline(shiftTimelineDate(timelineDate, 1));
  });
  els.timelineToday?.addEventListener('click', () => loadTimeline(timelineToday()));
  els.timelineDate?.addEventListener('change', () => { if (els.timelineDate.value) loadTimeline(els.timelineDate.value); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (els.ashLog && !els.ashLog.hidden) ashLogOpen(false);
    if (els.timelinePanel && !els.timelinePanel.hidden) setTimelineOpen(false);
  });
  const colorSchemeMq = window.matchMedia?.('(prefers-color-scheme: dark)');
  const onSystemTheme = (e) => {
    if (storedTheme()) return; // explicit user choice wins over system changes
    setTheme(e.matches ? 'dark' : 'light');
  };
  if (colorSchemeMq?.addEventListener) colorSchemeMq.addEventListener('change', onSystemTheme);
  else colorSchemeMq?.addListener?.(onSystemTheme);
  // service worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  // wire controls (guarded; elements exist in index.html)
  els.searchInput.addEventListener('input', onSearchInput);
  els.searchInput.addEventListener('keydown', onSearchKeydown);
  els.searchInput.addEventListener('focus', onSearchFocus);
  els.searchInput.addEventListener('blur', () => setTimeout(() => { if (!els.searchResults.contains(document.activeElement)) closeResults(); }, 150));
  els.favToggle?.addEventListener('click', onFavToggle);
  initAshVoice();
  els.startSearchBtn?.addEventListener('click', focusStartSearch);
  els.openPlannerBtn?.addEventListener('click', () => setPanelOpen(true));
  els.plannerClose?.addEventListener('click', () => setPanelOpen(false));
  if (typeof ResizeObserver !== 'undefined' && els.panel) new ResizeObserver(syncPeekHeight).observe(els.panel);
  els.destSearchBtn?.addEventListener('click', focusDestSearch);
  els.swapEndpoints?.addEventListener('click', swapEndpoints);
  els.placeClose?.addEventListener('click', hidePlaceCard);
  els.placeNavigateBtn?.addEventListener('click', () => { hidePlaceCard(); setPanelOpen(true); });
  els.placeLookupBtn?.addEventListener('click', lookupPlaceDetails);
  els.placeResReviews?.addEventListener('click', openPlaceReviewsDialog);
  els.placeResWiki?.addEventListener('click', openPlaceWikiDialog);
  els.placeDetailsDialog?.addEventListener('click', (e) => {
    if (e.target === els.placeDetailsDialog) els.placeDetailsDialog.close();
  });
  els.placeDetailsLink?.addEventListener('click', () => els.placeDetailsDialog?.close());
  if (typeof ResizeObserver !== 'undefined' && els.placeCard) new ResizeObserver(syncPlaceHeight).observe(els.placeCard);
  els.sheetToggle.addEventListener('click', () => {
    setSheetOpen(!els.panel.classList.contains('sheet-open'));
    if (els.panel.classList.contains('sheet-open') && route) fitRoute(); // keep route visible above expanded sheet
  });
  els.errorDismiss.addEventListener('click', clearError);
  els.bootRetry.addEventListener('click', () => location.reload());
  els.tileReloadBtn.addEventListener('click', () => location.reload());
  els.startNavBtn.addEventListener('click', startNavigation);
  els.stopNavBtn.addEventListener('click', () => stopNavigation());
  els.navAudioBtn?.addEventListener('click', cycleAudio);
  els.navWalkBtn?.addEventListener('click', askStartWalking);
  els.navRecenterBtn?.addEventListener('click', recenterNavigation);
  els.walkConfirmDialog?.addEventListener('click', (e) => {
    if (e.target === els.walkConfirmDialog) els.walkConfirmDialog.close();
  });
  els.walkConfirmYes?.addEventListener('click', () => {
    els.walkConfirmDialog?.close();
    startWalking();
  });
  els.walkConfirmNo?.addEventListener('click', () => els.walkConfirmDialog?.close());
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const newMode = btn.dataset.mode;
      if (newMode === mode) return;
      mode = newMode;
      applyModeButtons();
      if (nav.active) stopNavigation();
      rerouteCtrl?.abort(); rerouteSeq++;
      if (start && dest) { clearRouteDisplay(); requestRoute(); } // no stale geometry in new mode
    });
  });
  window.addEventListener('online', updateOfflineBanner);
  window.addEventListener('offline', updateOfflineBanner);
  updateOfflineBanner();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { saveSession(); return; }
    checkTileVersion();
    if (nav.active) acquireWakeLock();
  });
  window.addEventListener('pagehide', saveSession);

  const restoredSession = restoreSession();

  // MapLibre 6 (ESM): worker URL before map creation.
  maplibregl.setWorkerUrl(new URL('./vendor/maplibre-gl-worker.mjs', import.meta.url).href);
  const protocol = new pmtiles.Protocol();
  maplibregl.addProtocol('pmtiles', protocol.tile);

  // Style + tiles
  let style, styleTheme = currentTheme;
  try {
    const curRes = await fetch('./tiles/current.json', { cache: 'no-store' });
    if (!curRes.ok) throw new Error(`tiles/current.json failed (HTTP ${curRes.status})`);
    const cur = await curRes.json();
    if (!cur?.file) throw new Error('tiles/current.json has no file');
    tileFile = cur.file;
    currentTheme = resolvedTheme();
    styleTheme = currentTheme;
    style = await loadStyle(tileFile, currentTheme);
  } catch (e) {
    els.bootError.hidden = false;
    els.bootErrorText.textContent = !navigator.onLine
      ? 'You appear to be offline. Connect to the map server and retry.'
      : `Could not load the map (${e.message || 'network error'}). Check your server connection and retry.`;
    return;
  }
  map = new maplibregl.Map({
    container: 'map', style, center: [23.7275, 37.9838], zoom: 11,
    maxBounds: [[17.0, 32.5], [32.0, 44.0]],
    attributionControl: { compact: false },
  });
  // MapLibre console.errors unhandled error events; aborted tile/style fetches are routine.
  map.on('error', (e) => {
    const err = e?.error;
    const msg = String(err?.message || err || '');
    if (err?.name === 'AbortError' || /aborted|ERR_ABORTED/i.test(msg)) return;
    console.warn('Map error:', msg);
  });
  wireAttributionDialog();
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: false }), 'bottom-right');
  map.on('load', () => {
    wireAttributionDialog();
    installTimelineLayers();
    installRouteLayers(); // route under traffic; traffic under labels
    installTrafficLayer();
    if (start && !startMarker) startMarker = makeMarker('start', start).addTo(map);
    if (dest && !destMarker) destMarker = makeMarker('dest', dest).addTo(map);
    if (currentTheme !== styleTheme) switchMapStyle(currentTheme); // toggled during boot fetch
    if (restoredSession?.nav && route) {
      startNavigation(restoredSession.nav);
    } else if (restoredSession?.view) {
      const v = restoredSession.view;
      map.jumpTo({ center: v.center, zoom: v.zoom, bearing: v.bearing || 0, pitch: v.pitch || 0 });
    } else if (route) {
      fitRoute();
    }
    if (restoredSession?.reroute) requestRoute();
  });
  map.on('click', onMapTap);
  for (const ev of ['dragstart', 'zoomstart', 'rotatestart', 'pitchstart']) map.on(ev, onNavUserGesture);
  // MapLibre's wheel/pinch zoom updates the camera without an originalEvent; watch DOM input directly.
  map.getCanvasContainer().addEventListener('wheel', onNavUserInput, { passive: true });
  map.getCanvasContainer().addEventListener('touchmove', onNavUserInput, { passive: true });
  refreshEndpointUI();
  updateStartNavBtn();
  window.__maps = { decodePolyline6, haversineMeters, setStart, setDest, buildRouteFromTrip, turnIconKind,
    askAsh, applyAshActions, speakAssistant, ashContext,
    mapInstance: () => map,
    theme: () => currentTheme, setTheme: (t, persist = false) => setTheme(t, { persist }),
    setTraffic: (on, persist = false) => setTraffic(on, { persist }),
    routeOpts: () => ({ ...routeOpts }),
    layerIds: () => map?.getStyle()?.layers?.map((l) => l.id) ?? [],
    traffic: () => {
      const src = map?.getSource('tomtom-traffic');
      const styleSrc = map?.getStyle()?.sources?.['tomtom-traffic'];
      return {
        on: trafficOn,
        layer: !!map?.getLayer('traffic-flow'), source: !!src,
        tiles: src?.tiles ?? styleSrc?.tiles ?? [],
        attribution: styleSrc?.attribution ?? src?.attribution ?? '',
        routeTraffic: routeTrafficClasses.slice(),
      };
    },
    camera: () => ({
      bearing: map?.getBearing(), pitch: map?.getPitch(), zoom: map?.getZoom(),
      center: map ? map.getCenter() : null,
    }),
    nav: () => {
      const st = navHudState();
      const m = st.maneuver;
      return {
        active: nav.active, currentDist: nav.currentDist, maneuverIdx: nav.maneuverIdx,
        maneuver: m ? {
          type: m.type, instruction: m.instruction, street: m.street, verbal: m.verbal,
          exit: m.exit, along: m.along, iconKind: turnIconKind(m.type),
        } : null,
        distanceToTurnM: st.distanceToTurnM,
        etaText: els.navEta ? els.navEta.textContent : '',
        remainingText: els.navRemaining ? els.navRemaining.textContent : '',
        speedKmh: nav.speedKmh ?? null, heading: nav.heading ?? null,
        detached: nav.detached,
        recenterVisible: !!els.navRecenterBtn && !els.navRecenterBtn.hidden,
        audio: { ping: nav.audio.ping, talk: nav.audio.talk },
      };
    } };
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
}
