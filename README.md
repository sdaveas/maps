# Maps

A private, self-hosted maps and navigation PWA: MapLibre GL JS + PMTiles basemap,
Valhalla routing, Nominatim search/reverse geocoding, opt-in place details, and
optional TomTom live traffic. Every browser request stays same-origin; API keys
and upstream calls live on the server.

Built for Greece out of the box (`19.0–30.0°E, 34.5–42.0°N`), but the data
extract, bbox and services are easy to retarget.

## Screenshots

![Dark route and turn-by-turn directions](docs/screenshots/desktop-route-dark.png)

| Search & place card | Route overview |
| --- | --- |
| <img src="docs/screenshots/mobile-search-light.png" width="240" alt="Mobile search results"> | <img src="docs/screenshots/mobile-route-dark.png" width="240" alt="Mobile route overview"> |
| <img src="docs/screenshots/mobile-place-light.png" width="240" alt="Mobile place card with lookup resources"> | <img src="docs/screenshots/mobile-home-light.png" width="240" alt="Mobile map home"> |

### Navigation mode

| Mobile | Desktop |
| --- | --- |
| <img src="docs/screenshots/mobile-navigation-dark.png" width="240" alt="Mobile navigation mode: turn card, live traffic and voice buttons, speedometer, ETA and Stop button"> | <img src="docs/screenshots/desktop-navigation-dark.png" width="640" alt="Desktop navigation mode with turn-by-turn HUD and live traffic"> |

## Features

- Search-first mobile planner with favourites and recent searches
- Driving, bicycle and pedestrian routing via Valhalla
- Car route options: avoid highways and avoid narrow streets (persisted, exposed to Ash/MCP)
- Turn-by-turn navigation HUD, natural Kokoro voice cues (browser voice fallback), rerouting and arrival state
- Start walking navigation from your current location while driving (parks
  the car, replans the rest of the trip on foot)
- Place cards with tap-to-navigate, Call/Website, and opt-in Look up details
  (phone, website, reviews, Google search, Wikipedia)
- Map tap selects a rendered POI label/icon with a generous hit area at any
  zoom, keeping the POI's exact coordinates/name while reverse geocoding only
  enriches address/contact details
- Optional live traffic overlay proxied server-side (key never reaches browser)
- Offline app-shell cache and installed-PWA support; light/dark themes

## Architecture

```
browser ──HTTPS──▶ Caddy (same origin)
                    ├─ /              static PWA (web/)
                    ├─ /valhalla/*    Valhalla 3.9.3   (routing)
                    ├─ /nominatim/*   Nominatim 5.3    (search/reverse)
                    ├─ /lookup/*      maps-lookup      (opt-in place details)
                    ├─ /tts/*         tts             (shared Kokoro voice)
                    ├─ /stt/*         maps-stt        (whisper.cpp speech-to-text)
                    ├─ /tiles/*       PMTiles          (Range-served vector tiles)
                    └─ /traffic/*     TomTom flow tiles (optional, key added here)
```

Everything behind the front door is loopback-only in the reference setup.
`compose.yaml` puts the same services on an internal Compose network and binds
only Caddy to `127.0.0.1:${MAPS_HTTP_PORT:-8080}`.

## Quick start with Docker Compose

```sh
cp .env.example .env        # optional
docker compose up -d        # first boot builds Valhalla + Nominatim data (20–60 min)
docker compose --profile data run --rm maps-data
# open http://localhost:8080
```

`http://localhost:8080` is a secure context, so the service worker, geolocation
and PWA install work. A plain-HTTP LAN IP is not; put HTTPS in front for other
devices.

Check the stack:

```sh
scripts/maps-smoke.sh       # defaults to http://127.0.0.1:8080
node web/check.mjs          # static/unit assertions
```

### Environment

All keys are optional; `ASH_TOKEN` is required to use `/stt/transcribe`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `TOMTOM_API_KEY` | empty | Enables `/traffic/*` flow tiles; rest of stack works without it |
| `MAPS_HTTP_PORT` | `8080` | Localhost port published by Compose |
| `MAPS_LOOKUP_HOST` | `127.0.0.1` (set to `0.0.0.0` in Compose) | Lookup service bind address |
| `MAPS_LOOKUP_PORT` | `8083` | Lookup service port |
| `TTS_HOST` | `127.0.0.1` (set to `0.0.0.0` in Compose) | TTS service bind address |
| `TTS_PORT` | `8084` | TTS service port |
| `TTS_VOICE` | `af_heart` | Kokoro voice id |
| `TTS_SPEED` | `1.0` | Kokoro speech rate |
| `TTS_ESPEAK_BIN` | `espeak-ng` | espeak-ng binary used to phonemize Greek text |
| `ASH_TOKEN` | empty | Bearer token accepted by `/stt/transcribe` (same token as Ash) |
| `STT_HOST` | `127.0.0.1` (set to `0.0.0.0` in Compose) | STT service bind address |
| `STT_PORT` | `8085` | STT service port |
| `STT_MODEL` | `/models/ggml-small.bin` | whisper.cpp multilingual model path |

## Exposing it

The stack has no app-level authentication; access control belongs to the
network layer. To put it on a Tailscale/VPN or reverse proxy:

- Bind Caddy to the VPN interface (or use `tailscale serve` / a sidecar) and
  proxy to `127.0.0.1:8080`.
- Terminate HTTPS at that layer (Tailscale MagicDNS certs, your own DNS/TLS).
- Keep the URL paths unchanged so the PWA and service worker contract holds.

## Route options

The car route panel has two persisted chips (`localStorage.maps-route-opts`):
**Avoid highways** and **Avoid narrow streets**. Toggling either while a route is
shown (or while navigating) recomputes it; during navigation it reroutes from
the last GPS fix without stopping navigation.

Options apply to the **car (`auto`) mode only** and are sent to Valhalla as
`costing_options: { auto: { ... } }`:

| Option | Valhalla costing_options |
| --- | --- |
| avoid highways | `use_highways: 0` |
| avoid narrow streets | `use_living_streets: 0`, `alley_factor: 5` |

`avoid narrow streets` is a **soft preference** (strongly discourages alleys and
living streets), not a guarantee — Valhalla can still use a narrow street when
no reasonable alternative exists. Bicycle and pedestrian requests never carry
these flags.

Ash/MCP uses `maps_set_route_options({avoid_highways?, avoid_narrow_streets?})`
(partial updates; explicit `false` turns an option off), or passes
`avoid_highways` / `avoid_narrow_streets` directly to
`maps_navigate` / `maps_route_summary`. Examples: "avoid highways" /
"χωρίς εθνική οδό" → `avoid_highways: true`; "avoid narrow streets" /
"μη με πας από τα στενά" → `avoid_narrow_streets: true`. The PWA context
reports current values as `avoidHighways` / `avoidNarrowStreets`, and the Ash
action is `{app, type:"set_route_options", avoid_highways?, avoid_narrow_streets?}`.

## Data

- Valhalla and Nominatim import the pinned Geofabrik extract in `compose.yaml`
  (`greece-261221.osm.pbf`). Update both `tile_urls`/`PBF_URL` to
  refresh.
- `scripts/maps-data.sh` downloads a regional Protomaps PMTiles extract into
  `TILES_DIR` (default `/var/lib/maps/tiles`), keeps the new + previous publish
  and atomically updates `current.json`. Allowed overrides: `TILES_DIR`, `BBOX`,
  `MAX_ZOOM`, `BASE_URL`, `FETCH_THREADS`, `MAPS_LOCK_FILE`.
- In Compose, `docker compose --profile data run --rm maps-data` writes into the
  `maps-tiles` volume.

## Development

`web/` is plain static JS/CSS/HTML with vendored MapLibre GL JS and pmtiles;
there is no build step. `node web/check.mjs` runs static assertions.

`lookup/maps-lookup.py` is a stdlib HTTP service (plus `curl` for serialized
Brave HTML lookups) with in-memory result caching. It fetches outbound pages
only when the user taps **Look up details**.

`tts/tts.py` serves 24 kHz WAV navigation cues (`POST /tts/speak`,
`GET /tts/health`) with an in-memory LRU cache. English passages use
Kokoro-82M. Any Greek-script passage (e.g. an Athens street name inside an
English instruction) is converted to Greek IPA with `espeak-ng` and passed to
Kokoro as a phoneme override, so the same voice says the Greek street name in
the same clip. `POST /tts/speak?lang=en` (used by the Android app for English
Ash replies) instead transliterates Greek runs to Latin letters for English
phonetics; default requests are unchanged for the PWA. The PWA falls back to
browser SpeechSynthesis when the service is unreachable, including offline.

`stt/stt.py` is a stdlib HTTP service wrapping `whisper-cli` with the
multilingual `ggml-small.bin` model. It serves `POST /stt/transcribe`
(raw 16 kHz mono 16-bit WAV, <= 15 s, optional `X-Lang: el|en`, Bearer
`ASH_TOKEN`) and `GET /stt/health`, writes audio to a tmpfs temp file, deletes
it immediately, and never logs audio or transcript text.

`scripts/maps-smoke.sh` covers the routed APIs, PMTiles Range GET, manifest,
lookup proxy and no-external-runtime-URL guarantee.

## Attribution

- Map data © OpenStreetMap contributors (ODbL)
- Basemap tiles/styles: Protomaps / OpenStreetMap
- MapLibre GL JS (BSD-3-Clause), pmtiles (BSD-3-Clause), Protomaps basemaps
  (BSD-3-Clause), Noto Sans fonts (OFL) — license texts in `web/vendor/`
- Optional traffic tiles: TomTom Orbis Maps

## License

MIT — see [LICENSE](LICENSE). Vendored libraries and fonts retain their own
licenses in `web/vendor/`.
