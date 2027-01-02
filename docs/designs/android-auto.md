# Android Auto companion app

## Problem

`maps.br3.space` is a private, tailnet-only PWA. Android Auto cannot run a PWA:
the car host only launches native apps built with the Android for Cars App
Library (or the Google Maps SDK). We want the same private maps stack in the
car: MapLibre-rendered Greece PMTiles, Valhalla routing, turn-by-turn
navigation, Ask Ash, and server TTS, without exposing the server publicly and
without Google Play fees or an account (AARE is the primary real-car host;
Play internal testing is only a fallback).

The app is built on the MacBook because the Android SDK, Desktop Head Unit
(DHU), and a USB-connected phone live there. The server only needs small,
backward-compatible API additions later (STT and alias sync); it does not need
an Android toolchain.

## Technical Plan

### Shape

A single-module Kotlin Android app (`space.br3.maps`) installed on the phone.
The phone keeps its Tailscale connection (Always-on VPN recommended) and talks
HTTPS to `https://maps.br3.space`; the car sees the app through Android Auto
projection.

```
phone: SetupActivity (server URL, Ash token, pending destination/search/Ash message)
       MapsCarAppService -> MapsCarSession -> MapsScreen
         Car App templates: NavigationTemplate / MapWithContentTemplate
         SurfaceCallback -> VirtualDisplay -> Presentation -> MapView (MapLibre Native)
       NavEngine + AshClient + AudioGuidance
          |
          | HTTPS over Tailscale
          v
maps.br3.space (homelab/hosts/server/Caddyfile is deployed source of truth)
  existing: /tiles/current.json, /tiles/<current>.pmtiles, /style*.json, /vendor/*
            /valhalla/route, /nominatim/*, /lookup, /traffic/*, /tts/speak
            /ash/* -> handle_path strips /ash -> 127.0.0.1:8090
  to add:   /ash/aliases -> Ash internal /aliases (M2)
            /stt/transcribe -> maps-stt internal /transcribe, /stt/health -> /health (M3)
```

- **Rendering:** MapLibre Native Android renders the existing style JSON into
  a `Presentation` backed by a `VirtualDisplay` whose output surface is the
  `Surface` from `SurfaceCallback.onSurfaceAvailable`. This is the documented
  Car App Library virtual-display path and avoids the bitmap-copy texture
  renderer. The style loader fetches `tiles/current.json` (`{"file":"<name>"}`),
  fetches `style.json` or `style-dark.json`, replaces `__ORIGIN__` with the
  configured base URL and `__TILES__` with `cur.file`, and passes the JSON to
  `Style.Builder.fromJson`. MapLibre Native 13.8.1 supports `pmtiles://` source
  URLs (remote HTTP Range); M0 is the spike that proves this on the DHU.
- **Map bounds vs coverage:** keep the PWA's two separate boxes.
  `COVERAGE = (19.0, 34.5)–(30.0, 42.0)` (the PWA's `BBOX`) is used for all
  validation: destinations, recent-fix filtering, geocoding results, alias
  coordinates. `CAMERA_MAX_BOUNDS = (17.0, 32.5)–(32.0, 44.0)` is only the
  camera pan limit (`setLatLngBoundsForCameraTarget`). Never use camera bounds
  to accept a destination or a fix.
- **Car UI:** idle and active guidance use `NavigationTemplate` (map surface,
  navigation info, action strips). Idle info shows title "br3 Maps" and a
  status line; no `Trip` is required when not navigating. Active guidance
  sends `Trip` with current step, remaining distance/time, ETA, and destination
  estimate. M2 place results use `MapWithContentTemplate` with a
  `ListTemplate` overlay (Car App API 7). There is no on-car keyboard in the
  MVP: destinations and search arrive from navigation intents, phone-composed
  pending items, or M3 voice. The phone SetupActivity is for configuration,
  permissions, and composing a one-shot pending destination/search/Ash message;
  it is not a second map screen.
- **Templates and surface:** declare category `androidx.car.app.category.NAVIGATION`,
  permissions `androidx.car.app.NAVIGATION_TEMPLATES` and
  `androidx.car.app.ACCESS_SURFACE`, `<meta-data android:name="com.google.android.gms.car.application" android:resource="@xml/automotive_app_desc"/>`
  with `res/xml/automotive_app_desc.xml` containing
  `<automotiveApp><uses name="template"/></automotiveApp>`, and
  `androidx.car.app.minCarApiLevel` = 7 (declared from M0 so the floor never
  changes; M0 itself uses only API 1/2 templates). Register the
  `SurfaceCallback` with the `Session` lifecycle so the map survives screen
  changes.
- **Map surface lifecycle:** `MapsCarSession` owns one `CarMapSurface` and
  one `MapsScreen` (which builds templates and pushes temporary screens);
  Session observers forward lifecycle to the surface. `CarMapSurface` creates
  a fresh VirtualDisplay + Presentation + MapView on every
  `onSurfaceAvailable`, tearing down any previous one first (the host can
  call it again on resize). Creation order: `MapView(presentationContext, ...)`,
  `mapView.onCreate(null)`, `setContentView`, `presentation.show()`, then
  `getMapAsync`. Because the replacement view may be created while the Session
  is already STARTED/RESUMED, call `MapView.onStart()` / `onResume()`
  immediately when the current Session state is at least those states. Teardown
  runs on `onSurfaceDestroyed` and Session `ON_DESTROY`: dismiss Presentation,
  release VirtualDisplay, call `mapView.onStop()` if started,
  `mapView.onDestroy()`, null references. `MapLibre.getInstance(applicationContext)`
  is called once before creating MapView. Surface failures are caught and
  shown as a NavigationTemplate info message with a Retry action, never a
  crash.
- **Navigation engine (M1):** port the logic from `web/app.js` (`web/check.mjs`
  has static assertions plus a polyline6 round-trip/truncation unit check; it
  has no navigation state-machine tests). Port: Valhalla `/valhalla/route`
  request with `directions_options:{units:"kilometers",language:"en-US"}` and
  response validation, polyline6 decode, cumulative distance, maneuver
  selection, GPS projection to route, arrival within 25 m, off-route counter
  (3 consecutive fixes, only when accuracy <= 50 m; fixes worse than 100 m
  ignored for progress), 15 s-throttled reroute, 3D heading-up follow camera
  (mode pitch/zoom: auto 45/16.5, bicycle 38/17, pedestrian 28/17.5; 22%
  bottom offset), and spoken cue threshold <= 100 m. Modes are `auto`,
  `bicycle`, and `pedestrian` with the same Valhalla costing names. M1
  installs only the `route` GeoJSON source and layers `route-casing` (width
  12) and `route-line` (width 8), copying theme colours and per-mode dash
  arrays from `web/app.js`; traffic sampling and `route-traffic` source /
  `route-traffic-line` layer are deferred. Android draws the vehicle and
  destination as its own GeoJSON sources/layers (`car-position`,
  `car-destination`) because PWA markers are DOM elements, not style layers.
  Initial camera matches the PWA: Athens 37.9838, 23.7275, zoom 11, camera
  max bounds above. Location uses platform `LocationManager` (no Play Services
  dependency); "recent fix" means the newest last-known GPS or NETWORK fix no
  older than 10 minutes whose coordinates are inside `COVERAGE`. While
  navigating, request updates from GPS_PROVIDER (fallback NETWORK_PROVIDER)
  every 1 s / 5 m; idle makes no location requests.
- **Navigation intents and phone handoff (M1):** SetupActivity declares
  `android.intent.action.NAVIGATE` + `geo` (phone), `android.intent.action.VIEW`
  + `geo` (phone search), `google.navigation` with VIEW/DEFAULT/BROWSABLE, and
  `androidx.car.app.action.NAVIGATE` + `geo` (car host delivery);
  MapsCarSession handles intents in `onCreateScreen` and `onNewIntent`. Parse
  `geo:lat,lon` or `q=` (if coordinates are 0,0 or absent, geocode `q` with
  `/nominatim/search?q=...&format=jsonv2&limit=1&accept-language=en`), `mode`
  `d/b/w` -> auto/bicycle/pedestrian (default auto), `intent=navigation`
  (default) vs `directions`; `add_a_stop` is unsupported and shows a
  MessageTemplate saying so. `navigation` plans and starts guidance
  immediately (or requests location permission first); `directions` plans and
  draws the route with a summary and Start action, without starting guidance.
  Legacy `google.navigation` parses `q=` or `d=lat,lng`; `mode=d` is driving.
  Geocode failure shows "Could not find destination". Phone-delivered intents
  open SetupActivity with the form and store a one-shot pending navigation in
  Prefs (`pending_nav` JSON `{lat,lon,label,mode,autoStart}`, newest replaces
  older, expires after 1 h, consumed at next car session start and cleared
  once the route request begins). If location permission is denied, the
  destination stays pending and a parked-only Grant action is shown; guidance
  does not start.
- **Navigation metadata and host callback (M1):** register
  `NavigationManagerCallback` on the Session for `onStopNavigation` (stop
  route, GPS, voice, notification, route line, call `navigationEnded`) and
  `onAutoDriveEnabled`. Auto-drive simulates a position marching along the
  active route at 13.9 m/s (about 50 km/h), updating once per second from the
  route origin, ignoring real GPS; it starts only if guidance is active and no
  route exists yet after a pending destination triggers a route. It ends on
  arrival, Stop/host stop, a reroute (which restarts simulation from the new
  route origin), or Session destroy; `onAutoDriveEnabled` has no disable
  callback. Call `NavigationManager.navigationStarted()` when guidance
  begins, `updateTrip(Trip)` on every maneuver change and at least every
  second while moving, and `navigationEnded()` on Stop/Arrival. Post an
  ongoing `CATEGORY_NAVIGATION` notification with `CarAppExtender` (title:
  current instruction, text: distance + ETA; tap opens the app; same channel
  as the foreground service). Request `USAGE_ASSISTANCE_NAVIGATION_GUIDANCE`
  audio focus for TTS.
- **Android runtime prerequisites (M1/M3):** location permission
  (`ACCESS_FINE_LOCATION` + `ACCESS_COARSE_LOCATION`) is requested from the car
  screen with `CarContext.requestPermissions` behind a `ParkedOnlyOnClickListener`
  Action when guidance or Recenter needs it; denial leaves the map working and
  shows a grant-permission message. On Android 13+, `POST_NOTIFICATIONS` is
  requested the same way; denial loses the notification but not navigation.
  `NavigationForegroundService` (`foregroundServiceType="location"`) is
  declared in the manifest, starts on guidance start, calls `startForeground`
  within 5 s on channel `navigation` (low importance), owns the location
  updates, and stops on Stop/Arrival/Session destroy. It starts only after
  location permission is granted. Mic permission is requested only when Ask
  Ash voice starts in M3.
- **Guidance audio (M1):** three persisted states in PWA cycle order:
  **Voice** -> **Muted** -> **Ping** -> Voice; default Voice. Voice speaks
  cues and never pings; Muted does neither; Ping plays only the ping. Ash
  replies are spoken in every state (matching the PWA's `speakAssistant`,
  which ignores navigation mute; no ping). `/tts/speak` takes a raw UTF-8 text
  body and returns a RIFF/WAVE file (24 kHz mono 16-bit PCM); parse the RIFF
  `fmt ` and `data` chunks and feed only PCM data to `AudioTrack` with
  navigation-guidance attributes. Request `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK`;
  if focus is denied, skip speech without crashing; abandon on
  stop/completion and cancel audio on newer cue, Stop, or reroute. The ping is
  an 880 Hz sine, 0.24 s, exponential decay. Cues are prefetched with
  `/tts/speak?warm=1` when 100–400 m before the maneuver (ignore 204; clear
  prefetched/spoken sets on new route/reroute/stop), then synthesized at <=
  100 m. Text is split at sentence boundaries under both server limits
  (<= 600 characters and <= 4096 UTF-8 bytes); an oversized single sentence is
  hard-split at whitespace, or at the byte/character limit if needed. Stale
  chunks are cancelled; if TTS fails, show the cue/reply text in the template.
- **Ask Ash (M2):** reuse the `/ash/command` NDJSON protocol (`status`,
  `delta`, `result`, `error`), `appId = "maps.br3.space"`, persistent session
  ID, and request body `{appId, sessionId, input:{type:"text",text},
  context, output:["text","audio"], stream:true}` with `Authorization: Bearer
  <token>`. `context` has real user coordinates only (current/last GPS, never
  map centre), `aliases` map `{alias:{lat,lon,label}}`, `mode`, `lang`
  (`el-GR` or `en-US`, persisted and editable in SetupActivity; default from
  device locale), `dest`, `routeActive`, `navigating`, `theme`. The serialized
  context must stay under the gateway's 16,000-character limit: Android first
  includes aliases whose folded key appears in the user text, then remaining
  aliases in order until the serialized context would exceed 15,000 chars.
  M2 car Ask Ash has no keyboard or mic: SetupActivity has an "Ask Ash message"
  field + Send; it stores a one-shot pending message in Prefs, which the next
  car session (or the car Ask Ash action, whichever is first) sends. The car
  action without a pending message shows "Send a message from SetupActivity on
  the phone (voice arrives in M3)". M3 adds voice as the primary Ask Ash
  action. Actions: `navigate` replaces destination/mode/start (start is
  action.start if valid, otherwise current/last GPS), replans and resets
  progress while preserving active guidance if it was active (matching PWA
  `ashNavigate`); `show_places` opens the M2 place list and selecting a place
  behaves like `navigate` (keeps guidance active if navigating);
  `set_mode` changes mode, stops active guidance first, and replans if start
  and destination are known (matching PWA `ashSetMode`). Show streaming
  status/reply text in the template and speak final `result.text` using the
  Ash-reply rule above. On HTTP 401 clear the stored token, stop retrying, and
  show "Ash token rejected — update it in SetupActivity on the phone"; on
  409/429 show "Ash is busy — try again" and re-enable; on other errors show
  the error text. Client timeout is 120 s (matching `ASH_TIMEOUT_MS`), cancel
  the request on Session destroy or a newer request.
- **Search and pending items (M1/M2):** SetupActivity persists one-shot
  `pending_nav` and `pending_ash` as above. M2 adds a "Search" field + Send
  that geocodes with `/nominatim/search?q=...&format=jsonv2&limit=5&accept-language=en`
  on the phone and stores `pending_search` (query + up to 5 places, 1 h
  expiry, newest replaces older). The next car session consumes it and opens
  the `MapWithContentTemplate` + `ListTemplate` results list. The car Search
  action opens that list if a pending search exists, otherwise a local recent
  destinations list (last 10 successfully routed places stored in Prefs), or
  a MessageTemplate explaining how to send a search from the phone. No
  favourites sync in M2.
- **Aliases (M2):** aliases are server data so PWA and Android share them.
  Add to the existing Ash gateway: external `/ash/aliases` maps through
  `handle_path` to internal `/aliases`; `GET /aliases` and `PUT /aliases`,
  both requiring `Authorization: Bearer <ASH_TOKEN>`. CORS allows `GET, PUT,
  POST, OPTIONS` and `Authorization, Content-Type`. JSON body/response is
  `{"aliases":{"<alias>":{"lat":37.98,"lon":23.72,"label":"Home"}}}`; PUT
  replaces the whole map (last-write-wins). Limits: body <= 64 KiB, <= 64
  aliases, key 1–60 chars, label 1–80 chars, coordinates finite and inside
  `COVERAGE`; keys are normalized with the same folding as PWA `aliasFold`
  (NFD, strip accents, lowercase, final sigma -> sigma, collapse whitespace),
  duplicates after folding or invalid entries return 400. Ash stores it
  atomically (temp + rename) at `${ASH_DATA_DIR:-/data}/aliases.json`, a
  writable `/var/lib/ash:/data` volume (host dir owned by uid 10001, added to
  homelab backup); missing file means `{}`. The PWA is the M2 writer: on load
  it GETs `/ash/aliases` and merges aliases into matching favourites by
  `placeKey` (lat/lon rounded to 5 decimals), and after any favourite-alias
  edit PUTs the complete flattened alias map; server aliases with no matching
  favourite are ignored by the PWA UI. Android only GETs in M2, caches the map
  in Prefs, and sends it in Ash context with the truncation rule above. No
  favourites/recents sync in M2.
- **STT (M3):** add a `maps-stt` service beside the shared tts service (loopback port 8085).
  External `/stt/transcribe` maps to internal `/transcribe`, `/stt/health` to
  `/health`. Contract: `POST /transcribe` with raw body `audio/wav` (16 kHz
  mono 16-bit PCM, decoded duration <= 15 s / <= 480 KB), `X-Lang: el` or
  `en` optional (other values 400), Bearer Ash token required; response `200
  {"text":"...","language":"el"|"en"}` (empty text is allowed); JSON errors
  `{error}` with 400/401/413/500, 503 if model missing. `GET /health` is
  unauthenticated and returns `{"ok":true,"model":"small"}`. The service runs
  whisper.cpp with the multilingual `ggml-small.bin` model (the OpenClaw
  `base.en` model cannot transcribe Greek), writes the body to a tmpfs temp
  file, deletes it immediately after transcription, and does not log
  audio/text. Deployment in homelab: `maps-stt` Nix-built image in
  `pkgs/images.nix` includes the whisper.cpp binary and a pinned, hashed
  `ggml-small.bin` derivation (about 466 MB, no host volume); add it to
  `maps-images.service` loading, `maps-docker.service` Compose list and
  `maps.nix` restart triggers; add a `maps-stt` service in
  `hosts/server/maps/docker-compose.yml` (host network, read_only, tmpfs /tmp
  16m, cap_drop ALL, mem_limit 1500m, pids_limit 256, user 10001),
  `maps.nix` creates `/run/secrets/maps-stt-env` (root 0400, sops template
  providing `ASH_TOKEN` from the same sops source as ash-env) used as its
  env_file, and add `/stt/*` proxy in homelab Caddyfile plus local
  `docker/Caddyfile`/`compose.yaml` with `ASH_TOKEN` env. `CarAudioRecord`
  captures 16 kHz mono PCM16 (resample only if the car returns another rate),
  stops on 1.2 s of silence below -45 dBFS RMS measured over 30 ms frames
  after at least 0.6 s (hard cap 12 s). Before recording, cancel any playing
  TTS, request `AUDIOFOCUS_GAIN_TRANSIENT` (abandon after), then call
  `/stt/transcribe` and feed text to Ask Ash; mic unavailable/denied shows a
  parked-only Grant action or error. The phone's own mic is not used while
  projected. While listening, transcribing, or waiting on Ash, the action
  toggles to **Cancel**: cancelling an in-flight Ash request aborts the stream
  (the gateway aborts upstream on client close) and starts a new capture; the
  next command is prefixed with the cancelled request so Ash can retrigger
  with the correction.
- **Credentials and security:** token and server URL live in the phone app's
  private SharedPreferences. The token is never compiled into the APK and
  never sent to the car host. `<application>` sets `android:allowBackup="false"`,
  `android:dataExtractionRules="@xml/data_extraction_rules"` (exclude
  sharedpref from cloud backup and device transfer), and
  `android:networkSecurityConfig="@xml/network_security_config"`. Release
  config has `cleartextTrafficPermitted="false"`; debug override in
  `src/debug/res/xml` permits cleartext, and SetupActivity allows `http://`
  only when `BuildConfig.DEBUG`. Release builds reject non-https URLs. No
  secrets in git. The Ash token is the one in homelab sops `ash-env` (the same
  token the PWA prompts for).
- **Updates and release:** package ID stays `space.br3.maps`; `versionName`
  and `versionCode` live in checked-in `android/version.properties`. Signing
  inputs: `android/keystore.properties` (gitignored; `storeFile`,
  `storePassword`, `keyAlias`, `keyPassword`) or env vars
  `MAPS_KEYSTORE_FILE`, `MAPS_STORE_PASSWORD`, `MAPS_KEY_ALIAS`,
  `MAPS_KEY_PASSWORD`; env overrides properties; relative `storeFile` resolves
  against `android/`. If none exists, debug builds work and release produces
  an unsigned bundle (not uploadable). `scripts/release.sh` copies
  `version.properties`, unsets `MAPS_VERSION_CODE`, runs
  `./gradlew bumpVersionCode`, then `./gradlew bundleRelease`; if the build
  fails it restores the old version file, if it succeeds it keeps the bump.
  `bumpVersionCode` is a Gradle task that increments `VERSION_CODE` in the
  file. `MAPS_VERSION_CODE`/`MAPS_VERSION_NAME` env overrides exist only for
  local non-Play builds. Keystore backup: encrypted copy in homelab SOPS
  secrets (outside git, path chosen before M4); losing it is recoverable via
  Play Console upload-key reset but should be avoided. Play signing re-signs
  installs; package ID and keystore never change. Internal app sharing is
  only for one-off links (60-day expiry). Primary real-car path is **AARE**
  (`net.prototux.aare`), an open-source Android Auto phone-side host that
  hosts Car App Library apps itself: a normally installed self-built APK
  works with no Play install mark, account, or fee. Release `HostValidator`
  must allow AARE's release signing certificate (plain lowercase SHA-256 hex,
  colons stripped: `63ef0de1db2c09bb7fb25ce7ea4adc3538af423b885278b59df2889c7f18286f`,
  AARE v1.6.0 release key; verify in the "Unrecognized host" log if AARE
  changes keys); debug builds already allow all hosts for AARE Preview.
  Fallback is Google Android Auto via Play internal testing: Google AA only
  loads Play-installed car-screen apps; Play Console ownership and whether
  `space.br3.maps` is already registered are the fallback prerequisite
  (one-time $25 if no account).
- **Testing:** JVM unit tests under `android/app/src/test` cover polyline6
  (same cases as `web/check.mjs`), route building, projection, off-route
  counter, arrival, reroute throttle, and audio-state/chunking logic. DHU with
  a USB phone in developer mode tests templates, surface resize, touch
  scroll/scale, dark mode, auto-drive, notification, host Stop, TTS playback,
  and style failure/retry. `adb shell dumpsys activity service
  space.br3.maps/.MapsCarAppService AUTO_DRIVE` verifies auto-drive callback.
  Real GPS, microphone, and real-car projection are checked on the phone/car
  at M4 (DHU can simulate mic with its `mic begin` command for M3 UI). Debug
  host validator allows DHU and all hosts; the release host validator
  allowlists the Google sample array plus AARE (`net.prototux.aare`). AARE's
  Preview car screen on the phone tests the AARE host without a car; M4
  verifies on the real car.
- **MacBook workflow:** develop on the server, commit to
  `github.com/sdaveas/maps`, pull on the MacBook, build there. The
  `android/` project is self-contained; no generated files cross machines.
  Install Android Studio with SDK 36, then SDK Tools -> Android Auto Desktop
  Head Unit Emulator.
- **Dependencies:** only Car App Library `androidx.car.app:app:1.8.0` +
  `app-projected:1.8.0`, MapLibre `org.maplibre.gl:android-sdk:13.8.1`, and
  platform APIs: `HttpURLConnection`, `org.json`, `LocationManager`,
  `AudioTrack`, `SharedPreferences`. No coroutines/Retrofit/Play Services
  dependency; network work uses a small single-thread executor and posts
  results to the main `Handler`.

### Milestones

1. **M0 scaffold (first implementation commit):** Gradle project, wrapper,
   release signing config and `scripts/release.sh`, SetupActivity, navigation
   CarAppService + session + screen, MapLibre on the car surface,
   `NavigationTemplate` with map/action strips, light/dark style, bounds, and
   DHU-testable map. No navigation engine, permissions, or GPS dot yet;
   Search/Ask Ash show an informational template.
2. **M1 navigation:** Valhalla route from navigation intents/phone handoff, GPS
   permissions + foreground service, projection, reroute, HUD metadata,
   notification, TTS audio, audio mode action, arrival, auto-drive, host stop,
   JVM unit tests.
3. **M2 Ash and search:** Ash NDJSON client with phone-composed pending
   messages, actions, reply/status text, `/ash/aliases` gateway API + PWA sync
   writer, phone-composed search results and local recents via
   `MapWithContentTemplate` + `ListTemplate`.
4. **M3 voice:** `/stt` service with multilingual Whisper, `CarAudioRecord`
   capture with silence stop, Ask Ash voice action.
5. **M4 real car (AARE primary):** add AARE to the release host validator;
   install the signed APK normally on the phone, host it with AARE (trust the
   car certificate, AA key extraction if the head unit requires it), verify
   projection, navigation, TTS and Ash in the car. Play Console internal
   testing stays as the fallback.

## Alternatives

- **PWA in a WebView or remote-control car app:** Android Auto templates have
  no browser and no arbitrary WebView; a phone-hosted screen stream is
  distraction-unsafe and not a navigation app. Rejected.
- **Google Maps SDK for Android:** renders well in car templates but needs a
  Google Cloud billing account/API key and cannot use our Protomaps style and
  PMTiles archive. Rejected in favour of MapLibre Native.
- **MapLibre texture-renderer (offscreen `MapView` -> bitmap -> canvas):** the
  official sample's original approach measures around 8 fps on a real phone;
  rejected. **Direct custom EGL renderer** (Grab PR #3333) performs better but
  duplicates MapLibre internals (about 2,200 lines) and breaks on upgrades;
  rejected. **VirtualDisplay + Presentation** is the documented Car App
  Library path, reuses the public `MapView`, measured around 35 fps in the
  same test, and is what M0 uses.
- **AARE (`net.prototux.aare`) as the real-car host (accepted, primary):**
  open-source replacement for the phone side of Android Auto; hosts Car App
  Library apps itself, so a normally installed self-built APK runs without a
  Play install mark, account, or fee. Release `HostValidator` must allow AARE's
  signing certificate. Costs: head-unit compatibility varies (factory units
  usually need AARE's Google AA certificate download), AARE becomes the
  projection host on the phone, and car audio/TTS routing needs AARE's
  screen-capture or Shizuku setup. Play internal testing remains the fallback.
- **UnknownAuto (installer-attribution hack via Shizuku):** installs a single
  self-built APK recording `com.android.vending` as installer so Google AA
  accepts it; needs Shizuku after every update and is a Play-attribution
  workaround Google can break. Rejected in favour of AARE.
- **Sideload APK into Google's Android Auto / AAAD or unknown-sources browser
  hacks:** Google AA only lists Play-installed car-screen apps; unknown sources
  covers media apps only. Rejected for Google AA; AARE removes that check.
  Debug sideload is retained for DHU and AARE Preview.
- **Play internal app sharing as the routine update path:** free and instant
  but each build has a new link that expires after 60 days, so every update
  means re-sharing and re-installing. Rejected as routine; keep for one-off
  test builds. Internal testing track costs nothing beyond the one-time $25
  registration and updates through Play.
- **Free Google AI Studio personal-library publishing:** US-only,
  age-verified personal accounts, AI-generated apps, no custom Android Auto
  navigation app path; ineligible in Greece. Rejected.
- **Build on the home server:** possible to compile, but DHU needs a desktop
  GUI and the phone is USB-attached to the MacBook. Rejected as the primary
  build/test host.
- **Server-side navigation API:** would duplicate Valhalla and gain nothing;
  the phone already reaches Valhalla directly over HTTPS. Rejected.
- **Play Services location (`FusedLocationProviderClient`):** extra dependency
  with no benefit for a single foreground navigation app; platform
  `LocationManager` is enough. Rejected.
- **On-car text input in M2:** templates have no keyboard; adding a custom
  voice/text flow before M3 duplicates the planned STT path. Phone-composed
  pending messages are the interim. Rejected for M2.

## Detailed Implementation

### Repository layout

```
android/
  README.md                  MacBook, DHU, signing and Play update steps
  settings.gradle.kts
  build.gradle.kts
  gradle.properties
  version.properties         VERSION_CODE=1, VERSION_NAME=0.1.0
  gradlew, gradlew.bat, gradle/wrapper/*
  scripts/release.sh         bumpVersionCode then bundleRelease; rollback on build failure
  .gitignore
  keystore.properties.example
  app/
    build.gradle.kts
    proguard-rules.pro
    src/main/AndroidManifest.xml
    src/debug/res/xml/network_security_config.xml
    src/main/res/xml/network_security_config.xml
    src/main/res/xml/automotive_app_desc.xml
    src/main/res/xml/data_extraction_rules.xml
    src/main/res/values/strings.xml, themes.xml
    src/main/res/drawable/ic_car_*.xml, ic_launcher_foreground.xml
    src/main/res/mipmap-anydpi-v26/ic_launcher.xml
    src/main/java/space/br3/maps/
      SetupActivity.kt
      Prefs.kt
      MapsCarAppService.kt
      MapsCarSession.kt
      MapsScreen.kt
      CarMapSurface.kt
      MapStyle.kt
```

### Manifest and Gradle

- `compileSdk = 36`, `targetSdk = 36`, `minSdk = 29`, Java/Kotlin 17.
- AGP 8.13.2, Kotlin 2.2.21, Gradle 8.13; Car App Library 1.8.0 (`app` and
  `app-projected`), MapLibre Native `org.maplibre.gl:android-sdk:13.8.1`.
- `versionCode`/`versionName` read from `android/version.properties`; Gradle
  task `bumpVersionCode` rewrites the file; env overrides local only;
  `scripts/release.sh` bumps then runs `bundleRelease`.
- Permissions: `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_FINE_LOCATION`,
  `ACCESS_COARSE_LOCATION`, `RECORD_AUDIO`, `POST_NOTIFICATIONS` (M1),
  `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_LOCATION` (M1),
  `androidx.car.app.ACCESS_SURFACE`, `androidx.car.app.NAVIGATION_TEMPLATES`.
- `<application>` attributes: `android:allowBackup="false"`,
  `android:dataExtractionRules="@xml/data_extraction_rules"`,
  `android:networkSecurityConfig="@xml/network_security_config"`. `SetupActivity`
  only carries `android:exported="true"` and its intent filters.
- `MapsCarAppService` is exported with the `CarAppService` action and
  `NAVIGATION` category, label/icon, `minCarApiLevel` 7 metadata.
  `createHostValidator`: debug returns `HostValidator.ALLOW_ALL_HOSTS_VALIDATOR`;
  release builds `HostValidator.Builder(this).addAllowedHosts(androidx.car.app.R.array.hosts_allowlist_sample).addAllowedHost("net.prototux.aare", "<AARE release cert SHA-256 hex, lowercase, no colons>").build()`
  (digest value in the Updates/release section; the library compares against
  colon-less lowercase hex even though `addAllowedHost` javadoc shows colons).
- `<meta-data android:name="com.google.android.gms.car.application" android:resource="@xml/automotive_app_desc"/>`
  in `<application>`; `res/xml/automotive_app_desc.xml` contains
  `<automotiveApp><uses name="template"/></automotiveApp>`.

### SetupActivity

Plain `android.app.Activity` with a form: server URL (default
`https://maps.br3.space`), Ash token (password field, masked), voice language
spinner (Greek/English), Save, Test, and status text. Save validates URL
(`https://`; `http://` only in debug) and writes `Prefs`. Test uses the URL
currently in the text field (not stale saved value) on a background thread and
GETs `/tiles/current.json` (report tile filename) and `/ash/health` (report
reachable/unreachable). It does not validate the token in M0; M2 extends Test
with a minimal authenticated `/ash/command` "ping" (or reports 401). M0 screen
also shows instructions to connect the phone and launch br3 Maps. M1 adds the
pending destination display and a location-permission diagnostics button;
M2 adds "Send destination/search/Ask Ash message to car" fields (one-shot
pending items with 1 h expiry); M3 adds mic permission status.

### Car map surface and screen

`MapsCarSession` owns one `CarMapSurface` and registers it as the
`SurfaceCallback` in `onCreate`; it adds a `DefaultLifecycleObserver` to its
own lifecycle. `MapsScreen` is the first Screen: it builds templates and
action strips, pushes informational/retry/list screens, and invalidates on
state changes. `CarMapSurface`:

- `onSurfaceAvailable`: tear down any previous virtual display/presentation,
  create `VirtualDisplay` with the container's width, height, DPI and surface,
  create `Presentation(carContext, display)`, create MapView with the
  Presentation context, call `mapView.onCreate(null)`, set a `FrameLayout`
  containing the MapView and a small attribution `TextView` ("© OpenStreetMap
  contributors · Protomaps"), call `presentation.show()`, apply Session
  start/resume state, then `getMapAsync`. On size changes recreate as above.
- Session lifecycle callbacks `onStart`/`onResume`/`onPause`/`onStop` forward to
  the current MapView; `onDestroy` tears down and removes the observer.
- `MapLibre.getInstance(applicationContext)` once before creating the MapView.
- Style: background thread loads `tiles/current.json` and `style.json` or
  `style-dark.json` from the configured base URL. On error keep the
  NavigationTemplate visible with an info message and a Retry action in the
  map strip. Dark/light follows `carContext.isDarkMode`; reload on
  `Session.onCarConfigurationChanged`.
- Camera: initial centre Athens (`37.9838, 23.7275`), zoom 11; no GPS in M0.
  Apply `setLatLngBoundsForCameraTarget` with `CAMERA_MAX_BOUNDS`. M1 car
  gestures map `onScroll` to `MapLibreMap.scrollBy`, `onScale` to zoom around
  the focus point; `onFling` remains ignored (not needed for MVP). Any manual
  gesture detaches follow mode; Recenter during guidance resumes follow pose
  at the latest (or recent) in-coverage fix — never Athens while a fix exists —
  and idle Recenter centers north-up on that fix (or requests a fresh one)
  instead of falling back to Athens; follow offsets against the host's
  `visibleArea` height so the car dot stays inside the padded visible strip.
  With no cached fix, idle Recenter requests a fresh one instead of jumping to
  Athens; missing permission shows a message and leaves the camera alone.
  `onVisibleAreaChanged` adjusts camera
  padding so the vehicle/route is not under template overlays.
- Action strips, every state <= 4 actions:
  - idle template strip: `[Search, Ask Ash, Info]`; map strip `[PAN, Zoom in, Zoom out, Recenter]`.
  - active guidance template strip: `[Audio, Stop, Ask Ash, Info]` (Search
    dropped while guiding); map strip unchanged (4).
  - arrived template strip: `[Done, Ask Ash, Info]`; map strip unchanged.
  - style/error state: map strip `[Retry]` (or adds Retry as first), template
    strip as idle.
  `Info` pushes a MessageTemplate with attribution, app version, server host,
  and alias count. In M0 Search/Ask Ash push an informational MessageTemplate;
  M1/M2 wire them as described.
- M1 installs `route` source/layers and `car-position`/`car-destination`
  GeoJSON layers once style loads.

### First vertical slice acceptance

1. On a MacBook with Android Studio/SDK 36, `./gradlew assembleDebug` passes.
2. `adb install -r app/build/outputs/apk/debug/app-debug.apk` installs.
3. DHU shows `br3 Maps` in the car launcher with the navigation icon.
4. Opening it draws the Protomaps light style from the remote PMTiles archive
   over the tailnet, with pan and pinch zoom working, bounded to the camera
   max bounds.
5. Switching the head unit to dark mode reloads the dark style, and a network
   failure shows a retry message instead of a crash.
6. With a keystore configured, `scripts/release.sh` increments
   `version.properties` once and produces a signed AAB whose versionCode equals
   the new file value and versionName is `0.1.0`; without a keystore,
   `assembleDebug` still passes and `bundleRelease` produces an unsigned bundle
   with a clear log warning.

### Update routine (after M4)

Primary (AARE):
1. Commit changes on the MacBook.
2. Run `android/scripts/release.sh` (increments versionCode, builds signed
   AAB) and produce an APK with the same key/version (`./gradlew
   assembleRelease`), or use the APK from the release build.
3. `adb install -r` the release APK on the phone (same signing key, higher
   versionCode). AARE needs no Shizuku or installer trick for updates.
4. Car picks up the new version on next launch; settings and Ash token persist.

Fallback (Google Android Auto, Play internal testing):
1. Run `android/scripts/release.sh` (signed AAB).
2. Play Console -> same app -> Internal testing -> create release -> upload
   AAB -> roll out to internal testers.
3. Phone updates via Play Store; car picks up the new version on next launch.
   No new fee, no reinstall; settings and Ash token persist.
