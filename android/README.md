# br3 Maps Android Auto app (M0 scaffold)

Kotlin app for Android Auto. It keeps the phone on Tailscale and talks to
`https://maps.br3.space`. M0 renders the existing Protomaps style and remote
PMTiles inside the car map surface. Navigation, Ask Ash, and voice arrive in
later milestones.

Build on the MacBook; the server has no Android SDK. This directory is
self-contained and syncs through the `maps` git repo.

## MacBook setup

1. Install Android Studio and let it install **Android SDK Platform 36** and
   **Android SDK Build-Tools 36** (JDK 17 is bundled; approximately 10 GB disk).
2. In **SDK Tools**, install **Android Auto Desktop Head Unit Emulator**.
3. On the phone, install Android Auto, enable Developer mode in the Android
   Auto settings, enable **Unknown sources** (or developer mode's equivalent),
   and start the **Head unit server** from the Android Auto developer settings.
4. Connect the phone by USB and authorize adb.

## Build and install (debug, DHU)

```bash
cd android
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Open **br3 Maps** on the phone once and set the server URL (default
`https://maps.br3.space`) and Ash token. **Test connection** checks
`/tiles/current.json` and `/ash/health`; the token is not validated in M0.

Start the DHU:

```bash
adb forward tcp:5277 tcp:5277
# Apple Silicon: install Rosetta once if the DHU binary is x86-only.
# Start desktop-head-unit from the SDK cmake/head-unit tools path, or open the
# DHU from Android Studio's SDK Tools installation.
```

The phone must stay connected to Tailscale, since `maps.br3.space` is
tailnet-only.

## Signing (needed before the first Play upload)

Keep the keystore outside git. Generate it once and back it up encrypted
outside the repo (losing it is recoverable through Play Console, but avoid it):

```bash
keytool -genkeypair -v \
  -keystore upload-keystore.jks \
  -alias upload -keyalg RSA -keysize 2048 -validity 10000
cp keystore.properties.example keystore.properties
# edit keystore.properties with the real passwords
```

Signing precedence: environment variables `MAPS_KEYSTORE_FILE`,
`MAPS_STORE_PASSWORD`, `MAPS_KEY_ALIAS`, `MAPS_KEY_PASSWORD` override
`keystore.properties`. Relative `storeFile` paths resolve against `android/`.
Without a signing config, `assembleDebug` still works and `bundleRelease`
produces an unsigned bundle that is not uploadable.

## Release and car updates

```bash
./scripts/release.sh
```

`scripts/release.sh` increments `VERSION_CODE` in `version.properties`, builds
the AAB, and restores the version file if the build fails. Never lower
`VERSION_CODE`. `MAPS_VERSION_CODE` / `MAPS_VERSION_NAME` are for local
non-Play builds only.

Primary real-car path is **AARE** (`net.prototux.aare`), an open-source
Android Auto phone-side host that runs Car App Library apps without a Play
install mark. The release `HostValidator` in `MapsCarAppService` allowlists
AARE's release signing certificate. Build a signed APK with the same key and
`adb install -r` it on the phone; AARE picks up the new version on next
launch. AARE's **Preview car screen** tests the host without a car. Factory
head units may need AARE's Google AA certificate download.

Fallback (Google Android Auto via Play internal testing):

1. Upload `app/build/outputs/bundle/release/app-release.aab` to the same Play
   Console app (`space.br3.maps`) -> **Internal testing**.
2. Roll out to internal testers, install/update from Play on the phone.
3. Google AA only loads Play-installed car apps. A debug APK sideloaded via adb
   works in the DHU and AARE, not in Google AA.

## What works in M0

- Launcher/setup screen with server URL, Ash token, language preference.
- Android Auto `NavigationTemplate` with MapLibre Native rendering
  `style.json` / `style-dark.json` and the remote PMTiles archive.
- Pan, pinch zoom, zoom in/out, and recenter; dark mode reload on host change.
- Network failure shows an error and a Retry action instead of crashing.
- Search and Ask Ash are informational placeholders until M1/M2.

## Design

See `docs/designs/android-auto.md` in the repository root.
