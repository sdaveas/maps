import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { decodePolyline6 } from './polyline6.js';

// Independent polyline6 encoder (scale 1e6, zigzag, 5-bit chunks +63).
function encodeValue(v) {
  let x = v < 0 ? ~(v << 1) : v << 1, out = '';
  while (x >= 0x20) { out += String.fromCharCode((0x20 | (x & 0x1f)) + 63); x >>= 5; }
  return out + String.fromCharCode(x + 63);
}
function encode(coords) {
  let plat = 0, plon = 0, out = '';
  for (const { lat, lon } of coords) {
    const ilat = Math.round(lat * 1e6), ilon = Math.round(lon * 1e6);
    out += encodeValue(ilat - plat) + encodeValue(ilon - plon);
    plat = ilat; plon = ilon;
  }
  return out;
}

const cases = [
  [{ lat: 37.9838, lon: 23.7275 }],
  [{ lat: 37.9838, lon: 23.7275 }, { lat: 37.942, lon: 23.646 }],
  // negatives / southern+western hemisphere
  [{ lat: -33.8688, lon: 151.2093 }, { lat: -34.9285, lon: 138.6007 }, { lat: 0, lon: 0 }],
  // close points (small deltas) and a long jump
  [{ lat: 38, lon: 24 }, { lat: 38.000001, lon: 24.000001 }, { lat: 34.5, lon: 19 }],
];
for (const arr of cases) {
  const enc = encode(arr);
  const dec = decodePolyline6(enc);
  assert.equal(dec.length, arr.length, `length ${enc}`);
  arr.forEach((p, i) => {
    assert.ok(Math.abs(dec[i].lat - p.lat) < 1e-6, `lat ${i}: ${dec[i].lat} != ${p.lat} (${enc})`);
    assert.ok(Math.abs(dec[i].lon - p.lon) < 1e-6, `lon ${i}: ${dec[i].lon} != ${p.lon} (${enc})`);
  });
}
assert.deepEqual(decodePolyline6(''), []);
assert.deepEqual(decodePolyline6(null), []);
assert.throws(() => decodePolyline6('~'), /Truncated/);
console.log(`check.mjs OK (${cases.length} round-trip cases)`);

// ---------- dark mode wiring ----------
const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const html = read('./index.html'), css = read('./style.css'), app = read('./app.js'), sw = read('./sw.js');
assert.ok(html.includes('id="theme-toggle"'), 'index.html: theme toggle button');
assert.ok(html.includes("localStorage.getItem('maps-theme')"), 'index.html: pre-paint theme script reads maps-theme');
assert.ok(html.indexOf("localStorage.getItem('maps-theme')") < html.indexOf('./style.css'), 'index.html: theme script before stylesheet');
assert.ok(css.includes('html[data-theme="dark"]'), 'style.css: dark theme block');
assert.ok(css.includes('--panel:'), 'style.css: theme variables');
assert.ok(app.includes('./style-dark.json') && app.includes('./style.json'), 'app.js: fetches both map styles');
assert.ok(app.includes("localStorage") && app.includes('maps-theme'), 'app.js: persists maps-theme');
assert.ok(app.includes('installRouteLayers') && app.includes('setStyle'), 'app.js: live style switch reinstalls route');
assert.ok(sw.includes("'./style-dark.json'"), 'sw.js: precaches style-dark.json');
assert.ok(sw.includes('maps-shell-v54-'), 'sw.js: cache version bumped to v54');
assert.ok(sw.includes("url.pathname.startsWith('/ash/')"), 'sw.js: never caches /ash/');
assert.ok(sw.includes("url.pathname.startsWith('/history/')"), 'sw.js: never caches /history/');
assert.ok(html.includes('id="ash-voice-btn"') && html.includes('aria-pressed="false"') && html.includes('aria-label="Ask Ash"'),
  'index.html: Ask Ash mic button');
assert.ok(html.includes('id="nav-ash-voice-btn"') && html.includes('class="nav-assistant-btn"')
  && html.indexOf('id="nav-action-row"') < html.indexOf('id="nav-ash-voice-btn"')
  && html.indexOf('id="nav-ash-voice-btn"') < html.indexOf('id="nav-audio-btn"')
  && html.includes('<svg width="22" height="22"'),
  'index.html: Ask Ash icon button sits in nav action row beside traffic/audio');
assert.ok(app.includes('els.navActionRow.insertBefore(btn, els.navAshVoiceBtn || els.navAudioBtn || null)'),
  'app.js: traffic button is placed beside the nav Ask Ash button');
assert.ok(css.includes('.mic-btn') && css.includes('.mic-btn[aria-pressed="true"]'), 'style.css: mic button styles');
assert.ok(css.includes('.nav-assistant-btn') && css.includes('.nav-assistant-btn[aria-pressed="true"]')
  && css.includes('pointer-events: auto'), 'style.css: navigation assistant button styles');
assert.ok(app.includes('function ashVoiceButtons()') && app.includes('els.navAshVoiceBtn')
  && app.includes('for (const btn of buttons) btn.hidden = false')
  && app.includes('function setAshVoiceBusy'), 'app.js: both Ask Ash mic buttons are wired and stay in sync');
assert.ok(app.includes("fetch('/ash/command'") && app.includes("appId: ASH_APP_ID") && app.includes("stream: true")
  && app.includes('function speakAssistant') && app.includes('function applyAshActions')
  && app.includes('function ashShowPlaces') && app.includes('function ashNavigate') && app.includes('function ashSetMode')
  && app.includes('function initAshVoice') && app.includes('initAshVoice()')
  && app.includes('webkitSpeechRecognition') && app.includes('maps-ash-token') && app.includes('maps-voice-lang'),
  'app.js: Ash command stream, actions, TTS helper and Web Speech mic wired');
assert.ok(app.includes("action.type === 'show_places'") && app.includes("action.type === 'navigate'") && app.includes("action.type === 'set_mode'")
  && app.includes('els.ashVoiceBtn'), 'app.js: handles maps Ash actions and mic element');
assert.ok(app.includes('const loc = start || nav.lastFix;') && !/function ashContext\(\)[^}]*getCenter/.test(app),
  'app.js: Ash context sends only user location, never map center');
assert.ok(html.includes('id="ash-log-toggle"') && html.includes('id="ash-log"') && html.includes('id="ash-log-body"')
  && html.includes('id="ash-log-close"') && html.includes('id="ash-log-empty"'),
  'index.html: side Ash log drawer with toggle, body and close');
assert.ok(app.includes('function ashLogAdd') && app.includes('function ashLogOpen') && app.includes('function ashLogContext')
  && app.includes('function ashLogAction') && app.includes("msg.type === 'delta'") && app.includes("source === 'voice'")
  && app.includes("askAsh(transcript, { source: 'voice' })") && app.includes("ashLogOpen(true)")
  && app.includes('Reply · streaming') && app.includes('Completed in ')
  && app.includes('body.prepend(entry)') && app.includes('ASH_LOG_TTL_MS = 10000')
  && app.includes('entry.remove()') && app.includes('ASH_LOG_TTL_MS')
  && app.includes('ashLogPendingExpiry') && app.includes('for (const arm of ashLogPendingExpiry.splice(0)) arm()'),
  'app.js: Ash log shows transcript, context, live stream deltas, actions, timing and post-reply 10s expiry, newest first');
assert.ok(app.includes("const SESSION_KEY = 'maps-session'") && app.includes('function saveSession()')
  && app.includes('function restoreSession()') && app.includes("sessionStorage.setItem(SESSION_KEY")
  && app.includes("window.addEventListener('pagehide', saveSession)")
  && app.includes("document.visibilityState === 'hidden'") && app.includes('const restoredSession = restoreSession()')
  && app.includes('if (restoredSession?.nav && route)') && app.includes('if (restoredSession?.reroute) requestRoute()')
  && app.includes('Number.isFinite(opts.currentDist)') && app.includes('searchOpen:'),
  'app.js: reload restores start/dest/mode/route/nav/search/panel state from sessionStorage');
assert.ok(css.includes('.ash-log {') && css.includes('background: transparent') && css.includes('.ash-log-toggle')
  && css.includes('.ash-log-entry.reply') && css.includes('.ash-log-entry.action') && css.includes('pointer-events: none'),
  'style.css: transparent non-invasive shadow log styles');
console.log('check.mjs ash OK');
console.log('check.mjs dark-mode OK');

// ---------- opt-in traffic overlay ----------
assert.ok(html.includes('id="traffic-toggle"') && html.includes('aria-pressed="false"'), 'index.html: traffic toggle off by default');
assert.ok(html.includes('aria-label="Show traffic"') && html.includes('title="Show traffic"'), 'index.html: traffic toggle label');
assert.ok(!html.includes('id="traffic-attrib"'), 'index.html: no floating traffic attribution pill');
assert.ok(html.includes('id="attrib-dialog"') && html.includes('id="attrib-close"') && html.includes('id="tomtom-year"'), 'index.html: copyright dialog controls');
assert.ok(html.includes('© 1992 - <span id="tomtom-year">') && html.includes('Any unauthorized copying or disclosure'), 'index.html: TomTom copyright notice');
assert.ok(html.indexOf('id="traffic-toggle"') < html.indexOf('id="theme-toggle"'), 'index.html: traffic toggle before theme toggle');
for (const src of [html, css, app]) assert.ok(!src.includes('api.tomtom.com'), 'no upstream TomTom URL in frontend');
assert.ok(!html.includes('id="nav-traffic-note"'), 'index.html: no stale traffic pause indicator');
for (const field of ['TRAFFIC_KEY', "maps-traffic", 'loadTrafficPref', 'setTraffic', 'installTrafficLayer',
  'removeTrafficLayer', 'syncTrafficLayer', '/traffic/flow/', 'Traffic © TomTom',
  "l.type === 'symbol'", 'attribution:', 'traffic: () =>']) {
  assert.ok(app.includes(field), `app.js: traffic ${field}`);
}
assert.ok(app.includes('beforeId') && app.includes('map.addLayer(layer, beforeId)'), 'app.js: traffic inserted before first symbol layer');
assert.ok(app.includes("map.moveLayer('traffic-flow', beforeId)") && app.includes("map.moveLayer('traffic-flow', 'route-casing')")
  && app.includes('route-traffic-line') && app.includes('firstSymbolId'),
  'app.js: traffic flow under route, colored route stripe above route, all under labels');
assert.ok(app.includes("'line-width': 8") && app.includes("'line-width': 3.5"),
  'app.js: blue route line wider than colored traffic stripe (route stays visible)');
assert.ok(app.includes("source: 'route-traffic'") && app.includes("id: 'route-traffic-line'")
  && app.includes('scheduleRouteTraffic') && app.includes('clearRouteTraffic')
  && app.includes('flowTileClass') && app.includes('routeTrafficRuns')
  && app.includes('TRAFFIC_ROUTE_COLORS'), 'app.js: Waze-style route traffic coloring from sampled flow tiles');
assert.ok(!app.includes('trafficSuspended') && !app.includes('trafficHold') && !/traffic[^\n]*paused/i.test(app),
  'app.js: traffic stays active during navigation/arrival (no pause logic)');
assert.ok(app.includes('placeTrafficToggle') && app.includes("classList.add('navigating')")
  && app.includes("classList.add('arrived')") && app.includes("classList.remove('navigating', 'arrived')"),
  'app.js: traffic toggle moves into HUD during navigation/arrival and returns to topbar');
assert.ok(css.includes('body.arrived #nav-side { display: grid; }')
  && css.includes('body.arrived #nav-side > :not(.nav-action-row) { display: none; }')
  && css.includes('body.arrived #nav-action-row > :not(.traffic-toggle):not(.nav-assistant-btn) { display: none; }'),
  'style.css: traffic + assistant buttons stay visible on arrival while audio/walk/recenter hide');
assert.ok(app.includes('attributionControl: { compact: false }') && app.includes('wireAttributionDialog')
  && app.includes(".querySelector('.maplibregl-ctrl-attrib')") && app.includes('openAttribDialog()'),
  'app.js: always-visible MapLibre attribution opens the copyright dialog');
assert.ok(!app.includes('trafficAttrib') && !html.includes('traffic-attrib') && !css.includes('.traffic-attrib'),
  'maps-web: no floating traffic attribution pill');
assert.ok(sw.includes("url.pathname.startsWith('/traffic/')"), 'sw.js: never intercepts /traffic/');
assert.ok(sw.includes("url.pathname.startsWith('/lookup/')"), 'sw.js: never intercepts /lookup/');
assert.ok(app.includes('ROUTE_DASH') && app.includes('bicycle: [2, 2]') && app.includes('pedestrian: [0, 2]')
  && app.includes('function applyRouteLineStyle') && app.includes("'line-dasharray'")
  && app.includes('applyRouteLineStyle(route?.costing'),
  'app.js: route line differs by mode (solid car, dashed bike, dotted walk)');
for (const rule of ['.traffic-toggle', 'min-height: 52px', '.traffic-toggle[aria-pressed="true"]',
  '.maplibregl-ctrl.maplibregl-ctrl-attrib', 'min-height: 28px', '.attrib-dialog']) {
  assert.ok(css.includes(rule), `style.css: traffic rule ${rule}`);
}
console.log('check.mjs traffic-mode OK');

// ---------- mobile sheet layout ----------
const darkStyle = JSON.parse(read('./style-dark.json'));
assert.equal(darkStyle.layers.length, 71, 'style-dark.json: 71 layers intact');
assert.ok(read('./style-dark.json').includes('__ORIGIN__') && read('./style-dark.json').includes('__TILES__'), 'style-dark.json: placeholders intact');
const labelColor = (id) => darkStyle.layers.find((l) => l.id === id)?.paint?.['text-color'];
assert.equal(labelColor('places_locality'), '#dbe1ea', 'style-dark.json: locality labels brightened');
assert.equal(labelColor('address_label'), '#a9b2c0', 'style-dark.json: address labels brightened');
assert.ok(html.includes('id="sheet-toggle"') && html.includes('id="topbar"'), 'index.html: sheet handle + top search bar');
assert.ok(html.includes('id="stop-nav-btn"') && html.indexOf('id="stop-nav-btn"') > html.indexOf('id="nav-hud"'), 'index.html: stop button inside nav HUD');
assert.ok(!html.includes('class="attribution"'), 'index.html: duplicate custom attribution removed (MapLibre one remains)');
for (const id of ['search-input','search-results','search-status','start-label','dest-label',
  'error-box','error-text','error-dismiss','route-summary','route-loading','turns','turn-list',
  'start-nav-btn','stop-nav-btn','nav-note','nav-hud','nav-next','nav-remaining','nav-status',
  'offline-banner','tile-banner','tile-reload-btn','boot-error','boot-error-text','boot-retry','theme-toggle','map']) {
  assert.ok(html.includes(`id="${id}"`), `index.html: preserves #${id}`);
}
assert.ok(css.includes('body.navigating .panel'), 'style.css: planner hidden while navigating');
assert.ok(css.includes('text-overflow: ellipsis'), 'style.css: endpoint labels clamped');
assert.ok(css.includes('.maplibregl-ctrl-group { display: none; }'), 'style.css: zoom stack hidden on mobile');
assert.ok(app.includes('overlayPadding') && app.includes('setSheetOpen'), 'app.js: overlay-aware fit + sheet state');
assert.ok(app.includes('els.turns.open = true'), 'app.js: turn-by-turn list opens when route renders');
console.log('check.mjs mobile-sheet OK');

// ---------- Waze-style navigation ----------
for (const id of ['nav-turn-icon', 'nav-turn-dist', 'nav-eta', 'nav-speed', 'nav-turn-card', 'nav-bottom-row', 'nav-audio-btn', 'nav-audio-label', 'nav-walk-btn', 'nav-recenter-btn']) {
  assert.ok(html.includes(`id="${id}"`), `index.html: nav card #${id}`);
}
assert.ok(html.includes('id="nav-recenter-btn"') && html.includes('aria-label="Reset map to current location"')
  && /id="nav-recenter-btn"[^>]*hidden/.test(html), 'index.html: hidden Reset map button during navigation');
assert.ok(app.includes('NAV_OFFSET_RATIO') && app.includes('navOffset') && app.includes('offset,')
  && app.includes('center: lonLat, offset,'), 'app.js: nav camera offsets GPS point below center');assert.ok(app.includes('setNavDetached') && app.includes('nav.detached') && app.includes('recenterNavigation')
  && app.includes('els.navRecenterBtn'), 'app.js: gesture detach + recenter button wiring');
assert.ok(app.includes("for (const ev of ['dragstart', 'zoomstart', 'rotatestart', 'pitchstart'])")
  && app.includes('onNavUserGesture') && app.includes('!e?.originalEvent')
  && app.includes("addEventListener('wheel', onNavUserInput") && app.includes("addEventListener('touchmove', onNavUserInput"),
  'app.js: user pan/zoom/wheel/pinch detaches follow without programmatic false positives');
assert.ok(app.includes("if (nav.active || document.body.classList.contains('arrived')) return;"), 'app.js: map tap locked during navigation/arrival');
assert.ok(app.includes('detached: nav.detached') && app.includes('recenterVisible:'), 'app.js: __maps nav debug exposes detach/recenter state');
assert.ok(css.includes('.nav-recenter-btn') && css.includes('.nav-walk-btn[hidden] { display: none; }')
  && css.includes('.nav-recenter-btn[hidden],')
  && /\.nav-recenter-btn,\s*\.nav-walk-btn \{[^}]*width: 52px; height: 52px/s.test(css)
  && css.includes('.nav-walk-btn { grid-column: 2; }')
  && css.includes('.nav-recenter-btn { grid-column: 1; }'),
  'style.css: icon-only 52px recenter button aligned in nav-side grid');
assert.ok(html.includes('id="nav-walk-btn"') && /id="nav-walk-btn"[^>]*hidden[^>]*disabled/.test(html)
  && html.includes('aria-label="Start walking from your current location"')
  && html.indexOf('id="nav-side"') < html.indexOf('id="nav-recenter-btn"')
  && html.indexOf('id="nav-recenter-btn"') < html.indexOf('id="nav-walk-btn"')
  && !/<span>(Walk|Reset)<\/span>/.test(html),
  'index.html: hidden icon-only Start walking button in nav side stack');
assert.ok(css.includes('.nav-side') && css.includes('grid-template-columns: 52px 52px')
  && css.includes('.nav-walk-btn { grid-column: 2; }')
  && css.includes('.nav-recenter-btn { grid-column: 1; }')
  && css.includes('.nav-action-row { grid-column: 1 / -1;')
  && css.includes('.nav-walk-btn[hidden] { display: none; }'),
  'style.css: icon-only walk/recenter buttons align to the two-button HUD grid');
assert.ok(html.includes('id="walk-confirm-dialog"') && html.includes('Wanna continue the ride on foot?')
  && html.includes('id="walk-confirm-yes"') && html.includes('id="walk-confirm-no"'),
  'index.html: Start walking asks Yes/No confirmation');
assert.ok(app.includes('function syncWalkButton') && app.includes("nav.active && mode === 'auto'")
  && app.includes("!document.body.classList.contains('arrived')")
  && app.includes('function askStartWalking') && app.includes('walkConfirmDialog.open')
  && app.includes('function startWalking') && app.includes("mode = 'pedestrian'")
  && app.includes('applyModeButtons') && app.includes("label: 'My location'")
  && app.includes('clearRouteDisplay();') && app.includes('requestRoute({ autoStartWalking: true })')
  && app.includes("els.navWalkBtn?.addEventListener('click', askStartWalking)")
  && app.includes("els.walkConfirmYes?.addEventListener('click'")
  && app.includes("els.walkConfirmNo?.addEventListener('click'"),
  'app.js: Start walking confirmation switches driving nav to a pedestrian route from current location');
assert.ok(app.includes('AUDIO_PREFS_KEY') && app.includes("maps-nav-audio"), 'app.js: nav audio preferences persisted');
assert.ok(app.includes('function playPing') && app.includes('function cycleAudio') && app.includes('AUDIO_STATES'), 'app.js: ping sound + single rotating audio button');
assert.ok(app.includes("mode: 'talk'") && app.includes("mode: 'mute'") && app.includes("mode: 'ping'"), 'app.js: audio modes are Voice / Muted / Ping only');
assert.ok(app.includes('!nav.audio.talk') && app.includes('!nav.audio.ping'), 'app.js: talk/ping mutes gate speech and chime');
assert.ok(css.includes('.nav-audio-btn') && css.includes('min-height: 52px') && css.includes('data-mode="ping"') && css.includes('data-mode="mute"'), 'style.css: audio button 52px square with per-mode icons');
assert.ok(html.includes('id="nav-hud" class="nav-hud" dir="ltr"') && html.includes('id="nav-next"') && html.includes('dir="ltr"'),
  'index.html: navigation text forced LTR');
assert.ok(html.includes('id="nav-action-row"') && html.indexOf('id="nav-action-row"') > html.indexOf('id="nav-side"')
  && html.indexOf('id="nav-action-row"') < html.indexOf('id="nav-audio-btn"')
  && /id="nav-audio-label"[^>]*class="visually-hidden"/.test(html),
  'index.html: audio + traffic row, icon-only audio label');
assert.ok(css.includes('.nav-action-row') && css.includes('.nav-hud .traffic-toggle') && css.includes('border-radius: 14px'),
  'style.css: square 52px traffic/audio buttons in nav row');
assert.ok(css.includes('.nav-hud .traffic-toggle[aria-pressed="true"]') && css.includes('min-width: 52px') && !css.includes('.nav-speed {\n  position: fixed'),
  'style.css: HUD traffic matches dark controls and speed chip sits in bottom row');
assert.ok(html.indexOf('id="nav-bottom-row"') < html.indexOf('id="nav-speed"') && html.indexOf('id="nav-speed"') < html.indexOf('id="stop-nav-btn"'), 'index.html: speed chip sits between ETA card and stop button');
assert.ok(html.indexOf('id="stop-nav-btn"') > html.indexOf('id="nav-bottom-row"'), 'index.html: stop button in bottom row of HUD');
for (const field of ['street_names', 'verbal_pre_transition_instruction', 'verbal_succinct_transition_instruction', 'roundabout_exit_count']) {
  assert.ok(app.includes(field), `app.js: maneuver enrichment reads ${field}`);
}
assert.ok(app.includes('verbal:') && app.includes('type: typeof m.type'), 'app.js: maneuver carries type/verbal');
assert.ok(app.includes('TURN_KIND_BY_TYPE') && app.includes('turnIconKind'), 'app.js: maneuver type -> icon kind helper');
for (const t of [1, 4, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 20, 21, 24, 25, 26, 27, 28, 37, 38, 40, 42, 43]) {
  assert.ok(app.includes(`${t}:`), `app.js: icon mapping covers Valhalla type ${t}`);
}
for (const kind of ['straight', 'slight-right', 'right', 'sharp-right', 'uturn-right', 'uturn-left', 'sharp-left',
  'left', 'slight-left', 'ramp-right', 'ramp-left', 'exit-right', 'exit-left', 'keep-right', 'keep-left',
  'merge', 'merge-right', 'merge-left', 'roundabout', 'destination', 'ferry', 'steps']) {
  assert.ok(app.includes(`'${kind}'`) || app.includes(`${kind}:`), `app.js: icon template for ${kind}`);
}
assert.ok(app.includes('NAV_POSE') && app.includes('pitch: 45') && app.includes('zoom: 16.5'), 'app.js: car heading-up pose (closer zoom)');
assert.ok(app.includes('followCamera') && app.includes('resetCameraNorthUp'), 'app.js: follow + north-up reset helpers');
assert.ok(app.includes('resetCameraNorthUp(center)') && app.includes('arrive({ lat, lon })'), 'app.js: arrival centers north-up on destination fix');
assert.ok(app.includes('map.jumpTo({ zoom: pose.zoom })'), 'app.js: one-time pose zoom applied before follow ease (first fix cannot cancel it)');
assert.ok(app.includes('nav.gpsError') && app.includes('err.code === 1'), 'app.js: transient GPS gaps keep navigation alive, permission errors stop');
assert.ok(app.includes('bearing: 0, pitch: 0'), 'app.js: north-up reset / reduced-motion pose');
assert.ok(app.includes('getBearing') && app.includes('getPitch') && app.includes('distanceToTurnM'), 'app.js: __maps camera/nav debug hooks');
assert.ok(app.includes('m.verbal || m.instruction'), 'app.js: speech prefers verbal instruction');
assert.ok(app.includes("fetch('/tts/speak'") && app.includes('decodeAudioData') && app.includes('browserSpeak(text)'),
  'app.js: navigation voice uses server TTS with browser speech fallback');
assert.ok(app.includes('setAmbientAudio') && app.includes("navigator.audioSession.type = 'ambient'"),
  'app.js: voice mixes over music in ambient audio session');
assert.ok(sw.includes("url.pathname.startsWith('/tts/')"), 'sw.js: never caches TTS responses');
assert.ok(app.includes('haversineMeters(start, p)') && app.includes('.sort((a, b) => a.d - b.d || a.i - b.i)'), 'app.js: search results sorted by distance from route start');
assert.ok(css.includes('.nav-hud { position: fixed; inset: 0;') && css.includes('pointer-events: none'), 'style.css: full-screen pointer-events:none HUD overlay');
assert.ok(css.includes('.nav-turn-card') && css.includes('.nav-speed') && css.includes('.mk-gps::before'), 'style.css: turn card, speed chip, GPS arrow');
assert.ok(!/[\u{1F000}-\u{1FAFF}]/u.test(html + app + css), 'no emoji pictographs in frontend UI code');
console.log('check.mjs waze-nav OK');

// ---------- search-first planner ----------
for (const id of ['fav-toggle', 'open-planner-btn', 'planner-close', 'start-search-btn', 'map-hint']) {
  assert.ok(html.includes(`id="${id}"`), `index.html: planner control #${id}`);
}
assert.ok(/<section class="panel" id="panel"[^>]* hidden>/.test(html), 'index.html: start/destination sheet hidden on initial screen');
assert.ok(html.includes('id="fav-toggle"') && html.includes('aria-expanded="false"') && html.includes('aria-controls="search-results"'),
  'index.html: favourites toggle expands results');
assert.ok(/id="open-planner-btn"[^>]*aria-label="Navigate"/.test(html) && /id="open-planner-btn"[^>]*hidden/.test(html),
  'index.html: icon-only Navigate button hidden until destination chosen');
assert.ok(/id="start-search-btn"[^>]*aria-label="Search for start"/.test(html),
  'index.html: start row offers search icon action');
assert.ok(!html.includes('id="use-location-btn"') && !html.includes('id="dest-location-btn"'),
  'index.html: endpoint rows no longer carry location buttons (location lives in search results)');
assert.ok(css.includes('.panel {') && /\.panel \{[^}]*position: fixed/s.test(css) && /\.panel \{[^}]*bottom: 0/s.test(css),
  'style.css: start/destination sheet anchored to bottom');
assert.ok(css.includes('.fav-toggle {') && /\.fav-toggle \{[^}]*min-height: 48px/s.test(css), 'style.css: 48px favourite toggle');
assert.ok(app.includes("RECENT_KEY") && app.includes("FAVOURITES_KEY") && app.includes('RECENT_LIMIT = 5')
  && app.includes("'maps-recent-searches'") && app.includes("'maps-favourites'"),
  'app.js: recent searches capped at 5 + favourites in localStorage');
assert.ok(app.includes('function addRecentPlace') && app.includes('.slice(0, RECENT_LIMIT)') && app.includes('function toggleFavourite'),
  'app.js: recent list trimmed to 5 and favourites toggled');
assert.ok(app.includes('function makeFavButton') && app.includes('aria-pressed') && app.includes('function renderFavoritesOnly'),
  'app.js: favourite star on results + expandable favourites list');
assert.ok(app.includes('function normalizeAliases') && app.includes('function makeAliasButton')
  && app.includes('showAlias: true') && app.includes('aliases[a] = {')
  && app.includes('Aliases for ') && app.includes('(comma-separated, e.g. home'),
  'app.js: favourite aliases editable and sent to Ash context');
assert.ok(app.includes('function syncAliasesFromServer') && app.includes('function syncAliasesToServer')
  && app.includes('function ashAliasesPayload') && app.includes("fetch('/ash/aliases'")
  && app.includes("method: 'PUT'") && app.includes('void syncAliasesFromServer()')
  && app.includes('void syncAliasesToServer()'),
  'app.js: cross-device aliases GET on load, PUT after favourite/alias edits');
assert.ok(css.includes('.alias-btn') && css.includes('.result-alias'), 'style.css: alias button and badge');
assert.ok(app.includes('onFavToggle') && app.includes('els.favToggle') && app.includes('els.startSearchBtn') && app.includes('els.openPlannerBtn')
  && app.includes('els.plannerClose'), 'app.js: planner controls wired');
assert.ok(app.includes('els.openPlannerBtn.hidden = !dest || panelOpen || trip'), 'app.js: navigate icon appears after choosing destination and opens sheet');
assert.ok(app.includes('function focusStartSearch') && app.includes('searchTarget === \'start\'') && app.includes("placeholder = startMode ? 'Search start…'"),
  'app.js: start search targets start field');
assert.ok(/id="dest-search-btn"[^>]*aria-label="Search for destination"/.test(html),
  'index.html: destination row offers search icon action');
assert.ok(/id="swap-endpoints"[^>]*aria-label="Swap start and destination"/.test(html) && /id="swap-endpoints"[^>]*disabled/.test(html),
  'index.html: swap start/destination button between endpoint rows');
assert.ok(css.includes('.swap-endpoints {') && app.includes('function swapEndpoints') && app.includes("els.swapEndpoints?.addEventListener('click', swapEndpoints)"),
  'app.js/style.css: swap button wired to exchange start and destination');
assert.ok(html.includes('id="place-card"') && html.includes('id="place-navigate-btn"') && html.includes('id="place-name"')
  && html.includes('id="place-address"') && html.includes('id="place-meta"') && html.includes('id="place-call"')
  && html.includes('id="place-website"') && html.includes('id="place-google"'),
  'index.html: place card has Navigate/call/website actions plus Google search link');
assert.ok(html.includes('id="place-lookup-btn"') && html.includes('id="place-resources"') && html.includes('id="place-res-call"')
  && html.includes('id="place-res-website"') && html.includes('id="place-res-reviews"') && html.includes('id="place-res-wiki"')
  && html.includes('id="place-lookup-status"') && !html.includes('place-lookup-summary'),
  'index.html: opt-in look-up button is replaced by equal icon-only resource bar');
assert.ok(html.includes('id="place-details-dialog"') && html.includes('id="place-details-title"') && html.includes('id="place-details-text"')
  && html.includes('id="place-details-link"'),
  'index.html: floating place-details dialog holds wiki summary/review details and wiki link');
assert.ok(!html.includes('place-tripadvisor') && !app.includes('placeTripadvisor'), 'TripAdvisor outbound link removed');
assert.ok(html.includes('id="place-google"') && html.includes('id="place-res-wiki"')
  && html.indexOf('id="place-google"') < html.indexOf('id="place-res-wiki"')
  && html.indexOf('id="place-res-wiki"') < html.indexOf('</div>\n  <p id="place-lookup-status"'),
  'index.html: Google icon sits before Wikipedia, which is the rightmost resource');
assert.ok(css.includes('.place-resources') && css.includes('.place-res-btn') && css.includes('.place-lookup-btn')
  && css.includes('.place-lookup-status') && css.includes('.place-details-text') && !css.includes('.place-ext-links'),
  'style.css: icon resource bar, look-up status and details dialog styles');
assert.ok(app.includes('function lookupPlaceDetails') && app.includes('/lookup/?') && app.includes('function applyLookupResult')
  && app.includes('function openPlaceWikiDialog') && app.includes('function openPlaceReviewsDialog')
  && app.includes('els.placeResWiki?.addEventListener') && app.includes('place-resources'),
  'app.js: look-up fetches /lookup/ then swaps button for resource bar + floating details dialogs');
assert.ok(app.includes('renderPlaceContactActions') && app.includes('resetPlaceLookup') && app.includes('place-details-dialog'),
  'app.js: look-up merges found contacts into bar icons and resets dialog/bar per card');
const lookupPy = readFileSync(new URL('../lookup/maps-lookup.py', import.meta.url), 'utf8');
assert.ok(lookupPy.includes('"reviews"') && lookupPy.includes('wiki_search') && lookupPy.includes('brave_get')
  && lookupPy.includes('parse_search_html') && lookupPy.includes('os.environ.get("MAPS_LOOKUP_HOST", "127.0.0.1")'),
  'maps-lookup.py: loopback on-demand lookup returns phone/website/reviews/wiki');
assert.ok(css.includes('.place-card {') && css.includes('.result-name {') && css.includes('.result-dist {'),
  'style.css: place card + result summary styles');
assert.ok(app.includes('function isKnownPlaceResult') && app.includes("zoom: '18'") && app.includes('extratags') && app.includes('showPlaceCard(place)'),
  'app.js: map tap reverse geocode resolves known POIs to place info card');
assert.ok(app.includes('function showPlaceCard') && app.includes('function focusDestSearch') && app.includes('function locationRow')
  && app.includes('useMyLocation(searchTarget, btn)') && app.includes('box.appendChild(locationRow())') && app.includes('els.placeNavigateBtn'),
  'app.js: My location offered in search suggestions/results + place info card wired');
assert.ok(app.includes("searchTarget = target === 'start' ? 'dest' : 'start'"),
  'app.js: picking an endpoint switches search to the other endpoint');
assert.ok(app.includes('place-card') && app.includes('result-name') && app.includes('result-address') && app.includes('result-dist'),
  'app.js: search result rows show name, address and distance summary');
assert.ok(app.includes('addressdetails') && app.includes('extratags') && app.includes('function addressMatchesQuery')
  && app.includes('function addressPlaceFromRaw') && app.includes('function buildSearchPlaces'),
  'app.js: address-level results synthesized from Nominatim address data + place extratags');
assert.ok(app.includes('cleanPhone') && app.includes('cleanWebsite') && app.includes('els.placeCall') && app.includes('tel:') && app.includes('els.placeWebsite')
  && app.includes('els.placeResCall') && app.includes('els.placeResWebsite'),
  'app.js: place card wires tel: call link and sanitized website link in actions and resource bar');
assert.ok(app.includes('els.placeGoogle.href') && app.includes('google.com/search?q=')
  && app.includes('encodeURIComponent(searchQuery)') && !app.includes('tripadvisor'),
  'app.js: place card builds encoded Google search link only');
assert.ok(css.includes('.place-actions') && css.includes('.place-action-btn'), 'style.css: place card action row styles');
assert.ok(css.includes('.endpoint-value.is-placeholder { color: var(--placeholder); }'),
  'style.css: unset endpoint values use placeholder color');
assert.ok(app.includes("els.startLabel.classList.toggle('is-placeholder', !start)")
  && app.includes("els.destLabel.classList.toggle('is-placeholder', !dest)"),
  'app.js: endpoint placeholder class reflects whether start/dest are set');
assert.ok(html.includes('id="start-label" class="endpoint-value is-placeholder"')
  && html.includes('id="dest-label" class="endpoint-value is-placeholder"'),
  'index.html: initial unset endpoints carry placeholder class');
console.log('check.mjs planner-ux OK');

// ---------- POI label tap hit-testing ----------
assert.ok(app.includes('POI_TAP_PADDING') && app.includes('function poiFeatureAtPoint')
  && app.includes("queryRenderedFeatures(") && app.includes("layers: ['pois']")
  && app.includes('map.project([place.lon, place.lat])'),
  'app.js: map tap hit-tests rendered POI labels/icons with screen-space padding');
assert.ok(app.includes('function poiPlaceFromFeature') && app.includes('props.name') && app.includes("replace(/_/g, ' ')")
  && app.includes('normalizePlace({ lat, lon, name, label: name, kind }, name)'),
  'app.js: POI hit uses tile feature name/kind and exact coordinates');
assert.ok(app.includes('function mergeReverseIntoPoi') && app.includes('Keep the tapped POI\'s name/coordinates')
  && app.includes('if (samePlaceCoords(placeCardPlace, poi))') && app.includes('function samePlaceCoords'),
  'app.js: reverse geocode only enriches tapped POI address/contact, never overwrites name/coords');
assert.ok(app.includes('const poi = poiFeatureAtPoint(e.point)') && app.includes('reverseLabel(poi.lat, poi.lon, mySeq, poi)'),
  'app.js: onMapTap selects tile POI before falling back to reverse geocode');
assert.ok(app.includes('mapInstance: () => map'), 'app.js: __maps exposes mapInstance for E2E hit-testing');
console.log('check.mjs poi-tap OK');

// ---------- mobile polish: no placeholder clip at 393px, >=48px targets ----------
assert.ok(html.includes('placeholder="Search…"') && html.includes('aria-label="Search for a place"'),
  'index.html: short placeholder fits at 393px, full label stays accessible');
assert.ok(css.includes('.search-results { right: auto; width: calc(100vw - 24px); }'),
  'style.css: results dropdown spans phone width, not the narrow pill');
assert.ok(!css.includes('min-height: 44px'), 'style.css: no interactive target below 48px');
assert.ok(!read('./manifest.webmanifest').includes('"orientation"'), 'manifest: no portrait lock (landscape nav supported)');
console.log('check.mjs mobile-polish OK');

// ---------- route options (avoid highways / narrow streets) ----------
assert.ok(html.includes('id="opt-highways"') && html.includes('id="opt-narrow"')
  && html.includes('aria-pressed="false"') && html.includes('class="route-opt-btn"') && html.includes('Avoid highways') && html.includes('Avoid narrow streets'),
  'index.html: route option chips in panel');
assert.ok(html.indexOf('class="mode-row"') < html.indexOf('id="route-opts"')
  && html.indexOf('id="route-opts"') < html.indexOf('id="error-box"'),
  'index.html: route options sit right after mode row');
assert.ok(css.includes('.route-opts') && css.includes('.route-opt-btn') && css.includes('.route-opt-btn[aria-pressed="true"]'),
  'style.css: route option chip styles');
for (const field of ['ROUTE_OPTS_KEY', "maps-route-opts", 'costingOptionsFor', 'use_highways', 'use_living_streets',
  'alley_factor', 'costing_options', 'routeOpts: { ...routeOpts }', 'loadRouteOpts', 'saveRouteOpts',
  'applyRouteOptButtons', 'toggleRouteOpt', 'function ashSetRouteOptions', "action.type === 'set_route_options'",
  'function ashNavigate', 'rerouteFrom(nav.lastFix, { force: true, quiet: true })', 'avoidHighways: routeOpts.avoidHighways',
  'routeOpts: () =>']) {
  assert.ok(app.includes(field), `app.js: route options ${field}`);
}
assert.ok(html.includes('id="route-opts"') && html.includes('aria-label="Route options (car only)"'),
  'index.html: route options group labelled car only');
assert.ok(app.includes("if (costing !== 'auto') return undefined;"), 'app.js: costing options auto-only');
assert.ok(app.includes('let routePending = false;') && app.includes('} else if (route || routePending) {')
  && app.includes("if (mySeq === routeSeq) routePending = false;"),
  'app.js: route options recompute also handles an in-flight route request');
assert.ok(app.includes('routeOpts: { avoidHighways: opts.avoidHighways === true') && app.includes('const usedOpts = route.routeOpts || {};'),
  'app.js: route summary labels options stored on the built route, not live state');
assert.ok(app.includes('{ force = false, quiet = false } = {}') && app.includes("if (!quiet) els.navStatus.textContent = 'Off route")
  && app.includes("if (!quiet) { els.navStatus.textContent = ''; speak('Rerouting.'); }"),
  'app.js: manual option reroute is quiet (no off-route status or speech)');
assert.ok(app.includes("if (!start || !dest || mode !== 'auto') return; // flags are auto-only"),
  'app.js: route option recompute skipped outside auto mode');
console.log('check.mjs route-options OK');

// ---------- location timeline (Dawarich /history proxy) ----------
for (const id of ['timeline-toggle', 'timeline-panel', 'timeline-close', 'timeline-prev', 'timeline-next',
  'timeline-today', 'timeline-date', 'timeline-summary', 'timeline-list']) {
  assert.ok(html.includes(`id="${id}"`), `index.html: timeline control #${id}`);
}
assert.ok(/id="timeline-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="timeline-panel"/.test(html),
  'index.html: timeline toggle collapsed by default');
assert.ok(html.indexOf('id="timeline-panel"') < html.indexOf('id="place-card"'), 'index.html: timeline panel before place card');
assert.ok(css.includes('.timeline-toggle') && css.includes('.timeline-panel') && css.includes('.timeline-entry'),
  'style.css: timeline toggle, panel and entry styles');
for (const field of ['TIMELINE_DATE_KEY', "maps-timeline-date", 'installTimelineLayers', 'drawTimeline',
  'renderTimelineDay', 'loadTimeline', 'setTimelineOpen', 'timedFetch(`/history/timeline', 'timeline-track', 'timeline-visits']) {
  assert.ok(app.includes(field), `app.js: timeline ${field}`);
}
assert.ok(app.includes('/history/timeline?start_at=') && app.includes('/history/points?start_at='),
  'app.js: timeline fetches day entries and points from /history proxy');
assert.ok(app.includes("timelineOk") && app.includes('installTimelineLayers();'),
  'app.js: timeline layers installed on map load and style switch');
assert.ok(app.includes("'timeline-toggle','timeline-panel'"), 'app.js: timeline elements registered');
console.log('check.mjs timeline OK');
