package space.br3.maps

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.car.app.Session
import androidx.car.app.media.CarAudioRecord
import androidx.car.app.model.DateTimeWithZone
import androidx.car.app.model.Distance
import androidx.car.app.navigation.NavigationManager
import androidx.car.app.navigation.model.Destination
import androidx.car.app.navigation.model.Maneuver as CarManeuver
import androidx.car.app.navigation.model.Step
import androidx.car.app.navigation.model.TravelEstimate
import androidx.car.app.navigation.model.Trip
import java.time.Instant
import java.time.ZoneId
import java.util.concurrent.Executor
import java.util.concurrent.Executors

class NavController(
    private val session: Session,
    private val surface: CarMapSurface,
) {
    private val carContext = session.carContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val voiceExecutor = Executors.newSingleThreadExecutor()
    private val navManager: NavigationManager = carContext.getCarService(NavigationManager::class.java)
    private val mainExecutor = Executor { r -> mainHandler.post(r) }

    val audio = GuidanceAudio(carContext)
    private val ashClient = AshClient()
    private val aliasExecutor = Executors.newSingleThreadExecutor()
    var onChange: (() -> Unit)? = null
    var onShowMessage: ((String, String) -> Unit)? = null
    var onOpenPlaces: ((String, List<Place>) -> Unit)? = null
    var askAsh: AskAshUi = AskAshUi()
        private set

    var route: Route? = null
        private set
    var dest: PendingNav? = null
        private set
    var mode: TravelMode = TravelMode.AUTO
        private set
    var active: Boolean = false
        private set
    var arrived: Boolean = false
        private set
    var errorText: String? = null
        private set
    var permissionNeeded: Boolean = false
        private set
    var permissionMessage: String? = null
        private set
    var micPermissionNeeded: Boolean = false
        private set
    var micPermissionMessage: String? = null
        private set
    var voiceActive: Boolean = false
        private set
    var hud: HudState? = null
        private set
    var lastFix: Fix? = null
        private set
    var audioNotice: String? = null
        private set

    private var statusLine: String? = null
    private var currentDist = 0.0
    private var maneuverIdx = 0
    private val spoken = HashSet<Int>()
    private val prefetched = HashSet<Int>()
    private var offRouteCount = 0
    private var lastRerouteAt = 0L
    private var rerouting = false
    private var routeInFlight = false
    private var requestSeq = 0
    private var detached = false
    private var heading: Double? = null
    private var cueFallback: String? = null
    private var deferredDest: PendingNav? = null
    private var deferredFromPrefs = false
    private var deferredStart: LatLon? = null
    private var deferredPreserve = false
    private var ashSeq = 0
    private var inFlightAshText: String? = null
    private var pendingAshContext: String? = null
    private var voiceSeq = 0
    private var voicePendingPermission = false
    @Volatile private var activeRecord: CarAudioRecord? = null
    private var recenterRequested = false
    private var waitingForStartFix = false
    private var savedDest: PendingNav? = null
    private var destroyed = false
    private var managerStarted = false
    private var autoDrive = false
    private var autoDriveRunnable: Runnable? = null
    private var resumeAutoDriveAfterReroute = false
    private var autoDriveDist = 0.0

    init {
        surface.onUserGesture = { onUserGesture() }
        audio.onFailure = { text ->
            if (!destroyed) {
                cueFallback = text
                AaLog.append(carContext, "TTS failed; showing text: ${text.take(80)}")
                onChange?.invoke()
            }
        }
        LocationHub.listener = { fix -> onFix(fix) }
    }

    fun onSessionStarted(intent: Intent?) {
        refreshAliases()
        val pendingSearch = Prefs.takePendingSearch(carContext)
        val pendingAsh = Prefs.takePendingAsh(carContext)
        AaLog.append(
            carContext,
            "Session started" + (if (pendingSearch != null) " · pending search" else "") +
                (if (pendingAsh != null) " · pending Ash" else "")
        )
        if (!handleCarIntent(intent)) {
            val pending = Prefs.pendingNav(carContext)
            if (pending != null) planWithDest(pending, fromPrefs = true)
        }
        // Screen pushes from onCreateScreen happen before the root screen is on the stack;
        // defer until the host has attached MapsScreen.
        if (pendingSearch != null || pendingAsh != null) {
            mainHandler.post {
                if (destroyed) return@post
                if (pendingSearch != null) {
                    onOpenPlaces?.invoke("Search: ${pendingSearch.query}", pendingSearch.places)
                }
                if (pendingAsh != null) sendAsh(pendingAsh)
            }
        }
    }

    private fun refreshAliases() {
        val token = Prefs.ashToken(carContext)
        if (token.isBlank()) return
        val base = Prefs.serverUrl(carContext)
        aliasExecutor.execute {
            val fetched = try {
                Net.fetchAliases(base, token)
            } catch (_: Exception) {
                null
            } ?: return@execute
            mainHandler.post {
                if (destroyed) return@post
                Prefs.setAliases(carContext, fetched)
                AaLog.append(carContext, "Aliases updated: ${fetched.size}")
                onChange?.invoke()
            }
        }
    }

    fun onAskAshAction() {
        if (voiceActive) {
            cancelVoice()
            askAsh = AskAshUi()
            AaLog.append(carContext, "Voice cancelled by user")
            Log.i(TAG, "voice cancelled by user")
            onChange?.invoke()
            return
        }
        if (inFlightAshText != null) cancelAshForRetry()
        val pending = Prefs.takePendingAsh(carContext)
        if (pending != null) {
            sendAsh(pending)
            return
        }
        if (!hasMicPermission()) {
            micPermissionNeeded = true
            voicePendingPermission = true
            micPermissionMessage = MIC_PERMISSION_MESSAGE
            onChange?.invoke()
            return
        }
        startVoiceCapture()
    }

    private fun cancelAshForRetry() {
        val prev = inFlightAshText
        if (prev != null) pendingAshContext = prev
        inFlightAshText = null
        ashSeq++
        ashClient.cancel()
        askAsh = AskAshUi()
        AaLog.append(carContext, "Ash cancelled; listening for correction")
        Log.i(TAG, "ash cancelled by user; listening for correction")
    }

    private fun hasMicPermission(): Boolean =
        carContext.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun startVoiceCapture() {
        if (destroyed || voiceActive) return
        val seq = ++voiceSeq
        voiceActive = true
        micPermissionMessage = null
        errorText = null
        askAsh = AskAshUi(busy = true, status = "Listening…")
        AaLog.append(carContext, "Listening (car microphone)")
        audio.beginVoiceCapture()
        onChange?.invoke()
        voiceExecutor.execute {
            val pcm = java.io.ByteArrayOutputStream()
            var failure: String? = null
            try {
                val record = CarAudioRecord.create(carContext)
                activeRecord = record
                record.startRecording()
                Log.i(TAG, "voice capture started")
                val gate = VoiceCore.SilenceGate()
                val buf = ByteArray(CarAudioRecord.AUDIO_CONTENT_BUFFER_SIZE)
                while (!destroyed && seq == voiceSeq) {
                    val n = record.read(buf, 0, buf.size)
                    if (n <= 0) break
                    pcm.write(buf, 0, n)
                    if (gate.feed(buf, n) || pcm.size() >= VoiceCore.MAX_PCM_BYTES) break
                }
                Log.i(TAG, "voice capture stopped bytes=${pcm.size()} ms=${gate.recordedMs}")
                AaLog.append(carContext, "Captured ${gate.recordedMs} ms audio")
            } catch (e: Exception) {
                failure = "Microphone unavailable"
                Log.w(TAG, "voice capture failed: ${e.message}")
                AaLog.append(carContext, "Microphone capture failed")
            } finally {
                val record = activeRecord
                activeRecord = null
                if (record != null) try { record.stopRecording() } catch (_: Exception) {}
                audio.endVoiceCapture()
            }
            if (destroyed || seq != voiceSeq) return@execute
            val raw = pcm.toByteArray()
            val err = failure
            if (err != null) {
                mainHandler.post { if (!destroyed && seq == voiceSeq) finishVoiceError(err) }
                return@execute
            }
            if (raw.size < VoiceCore.MIN_PCM_BYTES) {
                mainHandler.post { if (!destroyed && seq == voiceSeq) finishVoiceError("No speech recognized. Try again.") }
                return@execute
            }
            mainHandler.post {
                if (!destroyed && seq == voiceSeq) {
                    askAsh = AskAshUi(busy = true, status = "Transcribing…")
                    onChange?.invoke()
                }
            }
            val base = Prefs.serverUrl(carContext)
            val token = Prefs.ashToken(carContext)
            val wav = TtsWav.buildWav(VoiceCore.SAMPLE_RATE, 1, 16, raw)
            val outcome = Net.transcribe(base, token, wav, VoiceCore.langHeader(Prefs.lang(carContext)))
            mainHandler.post {
                if (destroyed || seq != voiceSeq) return@post
                voiceActive = false
                when (outcome) {
                    is TranscribeOutcome.Ok -> {
                        val text = outcome.result.text.trim()
                        if (text.isEmpty()) {
                            finishVoiceError("No speech recognized. Try again.")
                        } else {
                            Log.i(TAG, "voice transcribed chars=${text.length} lang=${outcome.result.language}")
                            AaLog.append(carContext, "STT [${Prefs.lang(carContext)}]: $text")
                            sendAsh(text)
                        }
                    }
                    is TranscribeOutcome.HttpError -> {
                        if (outcome.code == 401) {
                            handleAshHttpError(ashSeq, 401, "")
                        } else {
                            finishVoiceError(sttErrorMessage(outcome))
                        }
                    }
                    is TranscribeOutcome.NetworkError -> finishVoiceError(outcome.message)
                }
            }
        }
    }

    private fun sttErrorMessage(error: TranscribeOutcome.HttpError): String = when (error.code) {
        413 -> "Recording too long. Try again."
        503 -> "Speech recognition is unavailable."
        400 -> error.message?.takeIf { it.isNotBlank() } ?: "Speech recognition failed."
        else -> error.message?.takeIf { it.isNotBlank() } ?: "Speech recognition failed (HTTP ${error.code})."
    }

    private fun finishVoiceError(message: String) {
        voiceActive = false
        AaLog.append(carContext, "Voice error: $message")
        askAsh = AskAshUi(busy = false, error = message)
        onChange?.invoke()
    }

    private fun cancelVoice() {
        voiceSeq++
        voiceActive = false
        val record = activeRecord
        activeRecord = null
        if (record != null) try { record.stopRecording() } catch (_: Exception) {}
        audio.endVoiceCapture()
    }

    fun onSearchAction() {
        val pending = Prefs.takePendingSearch(carContext)
        if (pending != null) {
            onOpenPlaces?.invoke("Search: ${pending.query}", pending.places)
            return
        }
        val recents = Prefs.recents(carContext)
        if (recents.isNotEmpty()) {
            onOpenPlaces?.invoke("Recent destinations", recents)
            return
        }
        onShowMessage?.invoke("Search", SEARCH_EMPTY_MESSAGE)
    }

    /** Selecting a search/recent/show_places result: preview when idle, keep guidance while navigating. */
    fun choosePlace(place: Place) {
        val wasActive = active
        val pending = PendingNav(place.lat, place.lon, place.label, mode, autoStart = wasActive)
        planWithDest(pending, fromPrefs = false, preserveGuidance = wasActive)
    }

    fun ashDisplayText(): String? {
        val ui = askAsh
        ui.error?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        val reply = ui.reply.trim()
        if (reply.isNotEmpty()) return reply
        ui.status?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        return if (ui.busy) "Asking Ash…" else null
    }

    private fun currentFixForContext(): Fix? =
        lastFix ?: LocationHub.recentFix(carContext)

    private fun sendAsh(rawText: String) {
        val newText = rawText.trim()
        if (newText.isEmpty() || destroyed) return
        val token = Prefs.ashToken(carContext)
        if (voiceActive) cancelVoice()
        inFlightAshText?.let { pendingAshContext = it }
        val hadPrior = !pendingAshContext.isNullOrBlank()
        val text = AshCore.withPriorRequest(pendingAshContext, newText)
        pendingAshContext = null
        val seq = ++ashSeq
        ashClient.cancel()
        inFlightAshText = text
        askAsh = AskAshUi(busy = true, status = "Asking Ash…")
        AaLog.append(carContext, "Ash request: $newText" + (if (hadPrior) " (with previous request context)" else ""))
        onChange?.invoke()
        if (token.isBlank()) {
            handleAshHttpError(seq, 401, "")
            return
        }
        val fix = currentFixForContext()
        val contextJson = AshCore.buildContext(
            fix = fix?.let { LatLon(it.lat, it.lon) },
            aliases = Prefs.aliases(carContext),
            mode = mode,
            lang = ASH_REPLY_LANG,
            dest = dest,
            routeActive = route != null && !arrived,
            navigating = active,
            theme = if (carContext.isDarkMode) "dark" else "light",
            userText = text,
        )
        val body = AshCore.buildCommandBody(
            Prefs.ashSessionId(carContext),
            AshCore.buildAaPrompt(text),
            contextJson,
        )
        ashClient.start(Prefs.serverUrl(carContext), token, body, AshCall(seq))
    }

    private fun ashOnMain(seq: Int, block: () -> Unit) {
        mainHandler.post {
            if (destroyed || seq != ashSeq) return@post
            block()
        }
    }

    private fun handleAshHttpError(seq: Int, code: Int, message: String) {
        inFlightAshText = null
        if (code == 401) {
            Prefs.setAshToken(carContext, "")
            askAsh = AskAshUi(busy = false, error = ASH_TOKEN_REJECTED)
            AaLog.append(carContext, "Ash error: HTTP 401; token cleared")
            // Main template body clips to two lines; show the full required message on its own screen.
            onShowMessage?.invoke("Ask Ash", ASH_TOKEN_REJECTED)
            Log.i(TAG, "ash token rejected (401); token cleared")
        } else if (code == 409 || code == 429) {
            askAsh = askAsh.copy(busy = false, status = null, error = ASH_BUSY)
            AaLog.append(carContext, "Ash busy: HTTP $code")
        } else {
            askAsh = askAsh.copy(busy = false, status = null, error = message)
            AaLog.append(carContext, "Ash error: HTTP $code ${message.take(120)}")
        }
        onChange?.invoke()
    }

    private inner class AshCall(private val seq: Int) : AshClient.Callback {
        private var settled = false

        override fun onStatus(text: String) {
            ashOnMain(seq) {
                if (settled) return@ashOnMain
                if (text.isNotBlank()) askAsh = askAsh.copy(status = text)
                onChange?.invoke()
            }
        }

        override fun onDelta(text: String) {
            ashOnMain(seq) {
                if (settled) return@ashOnMain
                askAsh = askAsh.copy(reply = askAsh.reply + text)
                onChange?.invoke()
            }
        }

        override fun onResult(event: AshEvent.Result) {
            ashOnMain(seq) {
                if (settled) return@ashOnMain
                settled = true
                inFlightAshText = null
                val finalText = event.text.trim()
                askAsh = AskAshUi(
                    busy = false,
                    status = null,
                    reply = if (finalText.isNotEmpty()) event.text else askAsh.reply,
                    error = null,
                    finalText = finalText.takeIf { it.isNotEmpty() },
                )
                AaLog.append(carContext, "Ash reply: " + finalText.ifEmpty { "(empty)" })
                // Apply actions before speaking so a replan/stop's cancelSpeech does not drop the reply.
                applyAshActions(event.actions)
                if (finalText.isNotEmpty()) audio.speakAssistant(event.text)
                onChange?.invoke()
            }
        }

        override fun onErrorEvent(message: String) {
            ashOnMain(seq) {
                if (settled) return@ashOnMain
                settled = true
                inFlightAshText = null
                val err = message.ifBlank { "Ash failed." }
                askAsh = askAsh.copy(busy = false, status = null, error = err)
                AaLog.append(carContext, "Ash error: $err")
                onChange?.invoke()
            }
        }

        override fun onHttpError(code: Int, message: String) {
            ashOnMain(seq) {
                if (settled) return@ashOnMain
                settled = true
                handleAshHttpError(seq, code, message)
            }
        }

        override fun onNetworkError(message: String) {
            ashOnMain(seq) {
                if (settled) return@ashOnMain
                settled = true
                inFlightAshText = null
                askAsh = askAsh.copy(busy = false, status = null, error = message)
                AaLog.append(carContext, "Ash network error: $message")
                onChange?.invoke()
            }
        }

        override fun onEnd() {
            ashOnMain(seq) {
                if (settled) return@ashOnMain
                settled = true
                inFlightAshText = null
                if (askAsh.busy) {
                    askAsh = askAsh.copy(busy = false, status = null, error = "Ash returned no reply.")
                    AaLog.append(carContext, "Ash returned no reply")
                    onChange?.invoke()
                }
            }
        }
    }

    private fun applyAshActions(actions: List<AshAction>) {
        for (action in actions) {
            when (action) {
                is AshAction.SetMode -> {
                    AaLog.append(carContext, "Action set_mode: ${action.mode.label}")
                    applySetMode(action.mode)
                }
                is AshAction.ShowPlaces -> {
                    AaLog.append(carContext, "Action show_places: ${action.places.size} result(s)")
                    onOpenPlaces?.invoke("Places", action.places)
                }
                is AshAction.Navigate -> {
                    AaLog.append(carContext, "Action navigate: ${action.destination.label} (${(action.mode ?: mode).label})")
                    applyNavigate(action)
                }
            }
        }
    }

    private fun applySetMode(newMode: TravelMode) {
        if (newMode == mode) return
        mode = newMode
        val prevDest = dest
        if (active) stopNavigation()
        if (prevDest != null && currentStartFix() != null) {
            val pending = PendingNav(prevDest.lat, prevDest.lon, prevDest.label, newMode, autoStart = false)
            planWithDest(pending, fromPrefs = false)
        } else {
            onChange?.invoke()
        }
    }

    private fun applyNavigate(action: AshAction.Navigate) {
        val d = action.destination
        val newMode = action.mode ?: mode
        val start = action.start
        val startOverride = if (start != null && Geo.inCoverage(start.lat, start.lon)) {
            LatLon(start.lat, start.lon)
        } else {
            null
        }
        val wasActive = active
        val pending = PendingNav(d.lat, d.lon, d.label, newMode, autoStart = wasActive)
        planWithDest(pending, fromPrefs = false, startOverride = startOverride, preserveGuidance = wasActive)
    }

    fun handleCarIntent(intent: Intent?): Boolean {
        if (intent == null) return false
        val rawData = intent.dataString
        val parsed = IntentCore.parse(intent.action, rawData) ?: return false
        if (parsed.addStop || parsed.query?.addStop == true) {
            Log.i(TAG, "add_a_stop unsupported")
            onShowMessage?.invoke("Add a stop", "Adding a stop is not supported. Start a new navigation instead.")
            return true
        }
        handleGeoQuery(parsed.query!!)
        return true
    }

    private fun handleGeoQuery(q: GeoQuery) {
        if (q.addStop) {
            onShowMessage?.invoke("Add a stop", "Adding a stop is not supported. Start a new navigation instead.")
            return
        }
        if (q.lat != null && q.lon != null) {
            val label = q.label?.takeIf { it.isNotBlank() } ?: Geo.coordLabel(q.lat, q.lon)
            planWithDest(PendingNav(q.lat, q.lon, label, q.mode, q.autoStart), fromPrefs = false)
            return
        }
        val query = q.query?.trim().orEmpty()
        if (query.isEmpty()) {
            errorText = "Could not find destination"
            onChange?.invoke()
            return
        }
        errorText = null
        statusLine = "Finding destination…"
        onChange?.invoke()
        val base = Prefs.serverUrl(carContext)
        ioExecutor.execute {
            val result = try {
                Net.geocode(base, query)
            } catch (e: Exception) {
                null
            }
            mainHandler.post {
                if (destroyed) return@post
                if (result == null) {
                    statusLine = null
                    errorText = "Could not find destination"
                    onChange?.invoke()
                } else {
                    statusLine = null
                    planWithDest(
                        PendingNav(result.lat, result.lon, result.label, q.mode, q.autoStart),
                        fromPrefs = false
                    )
                }
            }
        }
    }

    private fun planWithDest(
        d: PendingNav,
        fromPrefs: Boolean,
        startOverride: LatLon? = null,
        preserveGuidance: Boolean = false,
    ) {
        dest = d
        mode = d.mode
        AaLog.append(carContext, "Destination: ${d.label} (${d.mode.label}, ${if (d.autoStart) "start" else "preview"})")
        errorText = null
        arrived = false
        audioNotice = null
        if (!LocationHub.hasPermission(carContext)) {
            permissionNeeded = true
            permissionMessage = "Location permission is required to navigate to ${d.label}. Tap Grant while parked."
            deferredDest = d
            deferredFromPrefs = fromPrefs
            deferredStart = startOverride
            deferredPreserve = preserveGuidance
            Log.i(TAG, "location permission needed for ${d.label}")
            onChange?.invoke()
            return
        }
        permissionNeeded = false
        permissionMessage = null
        deferredDest = null
        deferredStart = null
        deferredPreserve = false
        val start = startOverride?.let { Fix(it.lat, it.lon, 0.0) } ?: currentStartFix()
        if (start != null) {
            planRoute(start, d, fromPrefs, isReroute = false, preserveGuidance = preserveGuidance)
        } else {
            if (waitingForStartFix) return
            waitingForStartFix = true
            statusLine = "Waiting for location…"
            onChange?.invoke()
            LocationHub.requestSingle(carContext) { fix ->
                mainHandler.post {
                    if (destroyed || !waitingForStartFix) return@post
                    waitingForStartFix = false
                    if (fix != null && Geo.inCoverage(fix.lat, fix.lon)) {
                        lastFix = fix
                        surface.setCarPosition(fix.lat, fix.lon)
                        statusLine = null
                        planRoute(fix, d, fromPrefs, isReroute = false, preserveGuidance = preserveGuidance)
                    } else {
                        statusLine = null
                        errorText = "Could not get current location. Try again."
                        onChange?.invoke()
                    }
                }
            }
        }
    }

    private fun currentStartFix(): Fix? {
        val f = lastFix
        if (f != null && Geo.inCoverage(f.lat, f.lon)) return f
        return LocationHub.recentFix(carContext)
    }

    private fun planRoute(
        fromFix: Fix,
        d: PendingNav,
        fromPrefs: Boolean,
        isReroute: Boolean,
        preserveGuidance: Boolean = false,
    ) {
        val keepGuidance = preserveGuidance && active
        if (!Geo.inCoverage(fromFix.lat, fromFix.lon) || !Geo.inCoverage(d.lat, d.lon)) {
            errorText = COVERAGE_ERROR
            statusLine = null
            AaLog.append(carContext, "Route error: $COVERAGE_ERROR")
            if (!isReroute) {
                endGuidanceIfNeeded()
                route = null
                active = false
                preview = false
                surface.setRoute(null, d.mode, false)
                surface.setDestination(d.lat, d.lon)
            }
            onChange?.invoke()
            return
        }
        if (!isReroute) {
            if (keepGuidance) {
                stopAutoDrive()
                audio.cancelSpeech()
                rerouting = false
                offRouteCount = 0
                detached = false
                cueFallback = null
            } else {
                resetForNewPlan()
            }
            dest = d
            mode = d.mode
            savedDest = d
            preview = false
        }
        val seq = ++requestSeq
        routeInFlight = true
        rerouting = isReroute
        errorText = null
        statusLine = if (isReroute) "Off route — rerouting…" else "Finding route…"
        if (fromPrefs) Prefs.clearPendingNav(carContext)
        onChange?.invoke()
        val base = Prefs.serverUrl(carContext)
        val from = LatLon(fromFix.lat, fromFix.lon)
        val to = LatLon(d.lat, d.lon)
        val m = d.mode
        ioExecutor.execute {
            var result: Route? = null
            var failure: String? = null
            try {
                result = Net.fetchRoute(base, from, to, m)
            } catch (e: Exception) {
                failure = e.message ?: "Routing failed. Try again."
            }
            mainHandler.post {
                if (destroyed || seq != requestSeq) return@post
                routeInFlight = false
                statusLine = null
                val r = result
                if (r == null) {
                    if (isReroute) {
                        rerouting = false
                        errorText = "Rerouting failed — keeping the current route."
                        AaLog.append(carContext, "Reroute failed: ${failure ?: "unknown"}")
                        if (resumeAutoDriveAfterReroute) {
                            resumeAutoDriveAfterReroute = false
                            if (active && route != null) startAutoDrive(reset = false)
                        }
                        onChange?.invoke()
                    } else {
                        endGuidanceIfNeeded()
                        route = null
                        preview = false
                        active = false
                        arrived = false
                        errorText = failure ?: "Routing failed. Try again."
                        AaLog.append(carContext, "Routing failed: ${errorText}")
                        surface.setRoute(null, m, false)
                        surface.setDestination(d.lat, d.lon)
                        onChange?.invoke()
                    }
                    return@post
                }
                route = r
                dest = d
                mode = m
                currentDist = 0.0
                maneuverIdx = 0
                spoken.clear()
                prefetched.clear()
                offRouteCount = 0
                rerouting = false
                cueFallback = null
                errorText = null
                if (!isReroute) Prefs.addRecent(carContext, Place(d.lat, d.lon, d.label))
                if (isReroute) {
                    AaLog.append(carContext, "Rerouted")
                    audio.cancelSpeech()
                    refreshHud()
                    surface.setRoute(r, m, false)
                    audio.speakCue("Rerouting.")
                    if (resumeAutoDriveAfterReroute) {
                        resumeAutoDriveAfterReroute = false
                        if (active) startAutoDrive(reset = true)
                    } else {
                        val fix = lastFix
                        if (fix != null && !detached) followPose(fix.lat, fix.lon, routeBearing(0), applyZoom = false)
                    }
                    updateTripAndNotification()
                    onChange?.invoke()
                } else if (keepGuidance && active) {
                    audio.cancelSpeech()
                    surface.setRoute(r, m, false)
                    surface.setDestination(d.lat, d.lon)
                    val fix = currentStartFix()
                    val lat = fix?.lat ?: r.coords.first().lat
                    val lon = fix?.lon ?: r.coords.first().lon
                    val proj = if (fix != null) NavCore.projectToRoute(r, fix.lat, fix.lon, 0.0, true) else null
                    val rb = routeBearing(proj?.seg ?: 0)
                    val gpsHeading = fix?.heading?.takeIf { fix.accuracy <= 50.0 && (fix.speed == null || fix.speed >= 0.5) }
                    val h = NavCore.smoothHeading(gpsHeading ?: rb, null) ?: rb
                    heading = h
                    followPose(lat, lon, h, applyZoom = false)
                    refreshHud()
                    updateTripAndNotification()
                    onChange?.invoke()
                } else if (d.autoStart) {
                    surface.setRoute(r, m, false)
                    startGuidanceInternal()
                    onChange?.invoke()
                } else {
                    active = false
                    arrived = false
                    preview = true
                    refreshHud()
                    AaLog.append(
                        carContext,
                        "Route preview: ${d.label} · ${r.summaryText(hud?.etaMs)}"
                    )
                    surface.setRoute(r, m, true)
                    onChange?.invoke()
                }
            }
        }
    }

    private var preview = false
    val isPreview: Boolean get() = preview && route != null && !active && !arrived

    private fun endGuidanceIfNeeded() {
        if (active || managerStarted) {
            active = false
            if (managerStarted) {
                managerStarted = false
                try { navManager.navigationEnded() } catch (_: Exception) {}
            }
            NavigationForegroundService.stop(carContext)
        }
    }

    private fun resetForNewPlan() {
        val hadGuidance = active
        stopAutoDrive()
        if (hadGuidance && managerStarted) {
            managerStarted = false
            try { navManager.navigationEnded() } catch (_: Exception) {}
        }
        NavigationForegroundService.stop(carContext)
        audio.cancelSpeech()
        active = false
        arrived = false
        preview = false
        route = null
        spoken.clear()
        prefetched.clear()
        offRouteCount = 0
        rerouting = false
        detached = false
        heading = null
        cueFallback = null
        managerStarted = false
        surface.setRoute(null, mode, false)
        if (dest != null) surface.setDestination(dest?.lat, dest?.lon)
    }

    private fun startGuidanceInternal() {
        val r = route ?: return
        val d = dest ?: return
        if (active) return
        active = true
        arrived = false
        preview = false
        errorText = null
        permissionNeeded = false
        permissionMessage = null
        deferredDest = null
        cueFallback = null
        audioNotice = null
        detached = false
        heading = null
        offRouteCount = 0
        rerouting = false
        if (currentDist > r.total || currentDist < 0) currentDist = 0.0
        refreshHud()
        surface.setRoute(r, mode, false)
        surface.setDestination(d.lat, d.lon)
        val poseFix = currentStartFix()
        val lat = poseFix?.lat ?: r.coords.first().lat
        val lon = poseFix?.lon ?: r.coords.first().lon
        lastFix = poseFix ?: lastFix
        surface.setCarPosition(lat, lon)
        val routeBearing = if (poseFix != null) {
            val proj = NavCore.projectToRoute(r, poseFix.lat, poseFix.lon, currentDist, true)
            routeBearing(proj.seg)
        } else routeBearing(0)
        val gpsHeading = poseFix?.heading?.takeIf { poseFix.accuracy <= 50.0 && (poseFix.speed == null || poseFix.speed >= 0.5) }
        val h = NavCore.smoothHeading(gpsHeading ?: routeBearing, null) ?: routeBearing
        heading = h
        followPose(lat, lon, h, applyZoom = true)
        if (!managerStarted) {
            managerStarted = true
            try { navManager.navigationStarted() } catch (e: Exception) { Log.w(TAG, "navigationStarted failed: ${e.message}") }
        }
        NavigationForegroundService.start(carContext, hud?.nextText ?: "Navigating", notifText())
        AaLog.append(carContext, "Guidance started: ${d.label} (${mode.label})")
        Log.i(TAG, "guidance started mode=${mode.costing} dest=${d.label} demo=${d.autoStart}")
        audio.speakCue("Navigation started")
        if (Build.VERSION.SDK_INT >= 33 && !hasNotificationPermission()) {
            launchPermissionRequest(listOf(Manifest.permission.POST_NOTIFICATIONS)) {}
        }
        updateTripAndNotification()
        onChange?.invoke()
    }

    private fun followPose(lat: Double, lon: Double, bearing: Double, applyZoom: Boolean) {
        heading = bearing
        surface.follow(lat, lon, bearing, mode, applyZoom)
    }

    private fun routeBearing(seg: Int): Double {
        val r = route ?: return heading ?: 0.0
        return NavCore.routeBearingAt(r, seg)
    }

    private fun refreshHud() {
        val r = route ?: return
        val sel = NavCore.selectManeuver(r, currentDist, maneuverIdx)
        maneuverIdx = sel.index
        hud = NavCore.hudState(r, currentDist, dest?.label, System.currentTimeMillis(), sel.maneuver)
    }

    private fun handleCue() {
        if (voiceActive) return
        val r = route ?: return
        val action = NavCore.evaluateCue(r, maneuverIdx, currentDist, prefetched, spoken)
        action.prefetchText?.let { audio.prefetch(it) }
        action.speakText?.let { text ->
            cueFallback = null
            audio.playCue(text)
        }
    }

    private fun onFix(fix: Fix) {
        if (destroyed) return
        if (autoDrive) {
            Log.d(TAG, "ignoring real GPS fix during auto-drive")
            return
        }
        lastFix = fix
        if (Geo.inCoverage(fix.lat, fix.lon)) surface.setCarPosition(fix.lat, fix.lon)
        if (!active) return
        val r = route ?: return
        if (fix.accuracy > NavCore.ACCURACY_IGNORE_METERS) return
        val proj = NavCore.projectToRoute(r, fix.lat, fix.lon, currentDist, true)
        currentDist = proj.along.coerceIn(0.0, r.total)
        val d = dest
        if (d != null && NavCore.arrivalReached(fix.lat, fix.lon, d.lat, d.lon)) {
            arrive(fix.lat, fix.lon)
            return
        }
        val rb = routeBearing(proj.seg)
        val h = NavCore.navHeadingFor(fix.heading, fix.speed, fix.accuracy, rb, heading) ?: rb
        if (!detached) {
            followPose(fix.lat, fix.lon, h, applyZoom = false)
        } else {
            heading = h
        }
        offRouteCount = NavCore.updateOffRouteCount(offRouteCount, fix.accuracy, proj.dist)
        refreshHud()
        handleCue()
        updateTripAndNotification()
        if (NavCore.shouldReroute(offRouteCount)) {
            offRouteCount = 0
            val now = System.currentTimeMillis()
            if (!rerouting && !routeInFlight && NavCore.rerouteThrottleAllows(now, lastRerouteAt)) {
                lastRerouteAt = now
                beginReroute(fix)
            }
        }
        onChange?.invoke()
    }

    private fun beginReroute(fix: Fix) {
        val d = dest ?: return
        if (!active) return
        rerouting = true
        statusLine = "Off route — rerouting…"
        AaLog.append(carContext, "Off route — rerouting")
        if (autoDrive) {
            autoDrive = false
            autoDriveRunnable?.let { mainHandler.removeCallbacks(it) }
            autoDriveRunnable = null
            resumeAutoDriveAfterReroute = true
        }
        audio.cancelSpeech()
        planRoute(fix, d, fromPrefs = false, isReroute = true)
    }

    fun startGuidance() {
        if (route == null || active || arrived) return
        if (!LocationHub.hasPermission(carContext)) {
            permissionNeeded = true
            permissionMessage = "Location permission is required for navigation. Tap Grant while parked."
            Log.i(TAG, "location permission needed to start guidance")
            onChange?.invoke()
            return
        }
        startGuidanceInternal()
    }

    private fun arrive(lat: Double, lon: Double) {
        val d = dest
        Log.i(TAG, "arrived at ${d?.label}")
        AaLog.append(carContext, "Arrived: ${d?.label ?: "destination"}")
        active = false
        arrived = true
        preview = false
        requestSeq++
        routeInFlight = false
        autoDrive = false
        autoDriveRunnable?.let { mainHandler.removeCallbacks(it) }
        autoDriveRunnable = null
        resumeAutoDriveAfterReroute = false
        rerouting = false
        statusLine = null
        if (managerStarted) {
            managerStarted = false
            try { navManager.navigationEnded() } catch (_: Exception) {}
        }
        NavigationForegroundService.stop(carContext)
        audio.cancelSpeech()
        surface.setCarPosition(lat, lon)
        surface.resetNorthUpAt(lat, lon)
        hud = HudState(
            maneuver = null,
            distanceToTurnM = null,
            remainingM = 0.0,
            remainingSeconds = 0.0,
            etaMs = System.currentTimeMillis(),
            nextText = "Arrived",
            subtitle = d?.label ?: "",
        )
        audio.speakCue("You have arrived.")
        onChange?.invoke()
    }

    fun stopNavigation() {
        if (destroyed) return
        val wasActive = active || managerStarted
        Log.i(TAG, "stop navigation")
        AaLog.append(carContext, "Navigation stopped")
        if (voiceActive) cancelVoice()
        active = false
        arrived = false
        preview = false
        autoDrive = false
        autoDriveRunnable?.let { mainHandler.removeCallbacks(it) }
        autoDriveRunnable = null
        resumeAutoDriveAfterReroute = false
        requestSeq++
        routeInFlight = false
        rerouting = false
        detached = false
        heading = null
        errorText = null
        statusLine = null
        cueFallback = null
        audioNotice = null
        offRouteCount = 0
        spoken.clear()
        prefetched.clear()
        route = null
        dest = null
        savedDest = null
        hud = null
        if (wasActive || managerStarted) {
            managerStarted = false
            try { navManager.navigationEnded() } catch (_: Exception) {}
        }
        NavigationForegroundService.stop(carContext)
        audio.cancelSpeech()
        surface.setRoute(null, mode, false)
        surface.clearCarPosition()
        surface.setDestination(null, null)
        surface.resetNorthUpCurrent()
        onChange?.invoke()
    }

    fun dismissArrived() {
        arrived = false
        route = null
        dest = null
        savedDest = null
        hud = null
        statusLine = null
        errorText = null
        cueFallback = null
        surface.setRoute(null, mode, false)
        surface.clearCarPosition()
        surface.setDestination(null, null)
        onChange?.invoke()
    }

    fun cycleAudio() {
        val (prev, next) = audio.cycleState()
        if (prev.talk && !next.talk) audio.cancelSpeech()
        if (!prev.talk && next.talk && active) audio.speakCue("Voice on")
        audioNotice = "Audio: ${next.label}"
        onChange?.invoke()
    }

    fun onUserGesture() {
        if (!active || arrived || detached) return
        detached = true
        surface.clearFollow()
        Log.i(TAG, "follow detached by gesture")
        onChange?.invoke()
    }

    fun recenter() {
        val fix = NavCore.pickRecenterFix(lastFix, LocationHub.recentFix(carContext))
        if (active && route != null && !arrived) {
            detached = false
            val r = route!!
            val lat: Double
            val lon: Double
            val source: String
            if (fix != null) {
                lat = fix.lat
                lon = fix.lon
                lastFix = fix
                surface.setCarPosition(lat, lon)
                source = "fix"
            } else {
                lat = r.coords.first().lat
                lon = r.coords.first().lon
                source = "route start"
            }
            val h = heading ?: NavCore.smoothHeading(routeBearing(0), null) ?: routeBearing(0)
            followPose(lat, lon, h, applyZoom = true)
            AaLog.append(carContext, "Recenter: resumed follow ($source)")
            Log.i(TAG, "recenter resumed follow ($source)")
            onChange?.invoke()
            return
        }
        if (!LocationHub.hasPermission(carContext)) {
            permissionNeeded = true
            permissionMessage = "Location permission is required to recenter. Tap Grant while parked."
            recenterRequested = true
            AaLog.append(carContext, "Recenter: location permission needed")
            onChange?.invoke()
            return
        }
        if (fix != null) {
            surface.centerNorthUp(fix.lat, fix.lon, 15.0)
            AaLog.append(carContext, "Recenter: centered on current location")
            return
        }
        // No cached fix: request one instead of jumping to the Athens fallback.
        statusLine = "Waiting for location…"
        onChange?.invoke()
        LocationHub.requestSingle(carContext) { fresh ->
            mainHandler.post {
                if (destroyed) return@post
                statusLine = null
                if (fresh != null && Geo.inCoverage(fresh.lat, fresh.lon)) {
                    lastFix = fresh
                    surface.setCarPosition(fresh.lat, fresh.lon)
                    surface.centerNorthUp(fresh.lat, fresh.lon, 15.0)
                    AaLog.append(carContext, "Recenter: centered on fresh location fix")
                } else {
                    AaLog.append(carContext, "Recenter: no location fix available")
                }
                onChange?.invoke()
            }
        }
    }

    fun requestPermissions() {
        val perms = ArrayList<String>()
        if (!LocationHub.hasPermission(carContext)) {
            perms.add(Manifest.permission.ACCESS_FINE_LOCATION)
            perms.add(Manifest.permission.ACCESS_COARSE_LOCATION)
        }
        if (Build.VERSION.SDK_INT >= 33 && !hasNotificationPermission()) {
            perms.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if ((micPermissionNeeded || voicePendingPermission) && !hasMicPermission()) {
            perms.add(Manifest.permission.RECORD_AUDIO)
        }
        if (perms.isEmpty()) {
            onPermissionResult()
            return
        }
        launchPermissionRequest(perms) { onPermissionResult() }
    }

    private fun launchPermissionRequest(perms: List<String>, onDone: () -> Unit) {
        try {
            PermissionActivity.pendingResult = onDone
            val intent = Intent(carContext, PermissionActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                .putExtra(EXTRA_PERMS, perms.toTypedArray())
            val pending = android.app.PendingIntent.getActivity(
                carContext,
                0,
                intent,
                android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE
            )
            pending.send()
        } catch (e: Exception) {
            PermissionActivity.pendingResult = null
            Log.w(TAG, "pending permission launch failed: ${e.message}")
            try {
                carContext.requestPermissions(perms, mainExecutor) { _, _ -> onDone() }
            } catch (e2: Exception) {
                Log.w(TAG, "permission request failed: ${e2.message}")
                onDone()
            }
        }
    }

    private fun onPermissionResult() {
        var handled = false
        if (LocationHub.hasPermission(carContext)) {
            permissionNeeded = false
            permissionMessage = null
            Log.i(TAG, "location permission granted")
            val d = deferredDest
            if (d != null) {
                val deferredStartValue = deferredStart
                val deferredPreserveValue = deferredPreserve
                deferredDest = null
                deferredStart = null
                deferredPreserve = false
                planWithDest(d, deferredFromPrefs, deferredStartValue, deferredPreserveValue)
                handled = true
            } else if (recenterRequested) {
                recenterRequested = false
                recenter()
                handled = true
            }
        } else if (permissionNeeded || deferredDest != null) {
            permissionNeeded = true
            permissionMessage = "Location permission denied. Navigation cannot start; tap Grant while parked."
            Log.i(TAG, "location permission denied")
        }
        val voicePending = voicePendingPermission
        if (hasMicPermission()) {
            micPermissionNeeded = false
            micPermissionMessage = null
            if (voicePending) {
                voicePendingPermission = false
                if (!handled) {
                    Log.i(TAG, "microphone permission granted")
                    startVoiceCapture()
                    return
                }
            }
        } else if (voicePending) {
            voicePendingPermission = false
            micPermissionNeeded = true
            micPermissionMessage = MIC_PERMISSION_MESSAGE
            Log.i(TAG, "microphone permission denied")
        }
        if (!handled) onChange?.invoke()
    }

    private fun hasNotificationPermission(): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            carContext.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    fun onAutoDriveEnabled() {
        Log.i(TAG, "onAutoDriveEnabled active=$active route=${route != null}")
        if (!active || route == null) return
        startAutoDrive(reset = true)
    }

    private fun startAutoDrive(reset: Boolean) {
        val r = route ?: return
        if (!active) return
        autoDriveRunnable?.let { mainHandler.removeCallbacks(it) }
        autoDrive = true
        if (reset) {
            currentDist = 0.0
            maneuverIdx = 0
            spoken.clear()
            prefetched.clear()
            offRouteCount = 0
            heading = null
            cueFallback = null
        }
        autoDriveDist = currentDist
        detached = false
        refreshHud()
        val start = Geo.pointAlong(r.coords, r.cum, autoDriveDist)
        surface.setCarPosition(start.lat, start.lon)
        val b = routeBearing(segmentFor(r, autoDriveDist))
        val h = NavCore.smoothHeading(b, heading) ?: b
        heading = h
        followPose(start.lat, start.lon, h, applyZoom = reset)
        Log.i(TAG, "auto-drive started dist=$autoDriveDist")
        updateTripAndNotification()
        onChange?.invoke()
        scheduleAutoDriveTick()
    }

    private fun scheduleAutoDriveTick() {
        val runnable = Runnable {
            if (!autoDrive || !active || destroyed) return@Runnable
            tickAutoDrive()
        }
        autoDriveRunnable = runnable
        mainHandler.postDelayed(runnable, NavCore.AUTO_DRIVE_INTERVAL_MS)
    }

    private fun tickAutoDrive() {
        val r = route ?: return
        val d = dest ?: return
        val nextDist = (currentDist + NavCore.AUTO_DRIVE_SPEED_MPS).coerceAtMost(r.total)
        currentDist = nextDist
        autoDriveDist = nextDist
        val point = Geo.pointAlong(r.coords, r.cum, nextDist)
        surface.setCarPosition(point.lat, point.lon)
        val seg = segmentFor(r, nextDist)
        val b = routeBearing(seg)
        val h = NavCore.smoothHeading(b, heading) ?: b
        if (!detached) followPose(point.lat, point.lon, h, applyZoom = false)
        Log.d(TAG, "auto-drive tick dist=${"%.1f".format(nextDist)}/${"%.1f".format(r.total)} lat=${"%.5f".format(point.lat)} lon=${"%.5f".format(point.lon)}")
        if (NavCore.arrivalReached(point.lat, point.lon, d.lat, d.lon) || nextDist >= r.total) {
            arrive(point.lat, point.lon)
            return
        }
        refreshHud()
        handleCue()
        updateTripAndNotification()
        onChange?.invoke()
        scheduleAutoDriveTick()
    }

    private fun stopAutoDrive() {
        autoDrive = false
        autoDriveRunnable?.let { mainHandler.removeCallbacks(it) }
        autoDriveRunnable = null
    }

    private fun segmentFor(r: Route, dist: Double): Int {
        var seg = 0
        while (seg < r.coords.size - 2 && r.cum[seg + 1] < dist) seg++
        return seg
    }

    private fun notifText(): String {
        val h = hud ?: return ""
        return NavCore.notificationText(h, mode.label)
    }

    private fun updateTripAndNotification() {
        if (!active || destroyed) return
        val h = hud ?: return
        NavigationForegroundService.update(h.nextText, notifText())
        if (managerStarted) {
            try {
                navManager.updateTrip(buildTrip(h))
            } catch (e: Exception) {
                Log.w(TAG, "updateTrip failed: ${e.message}")
            }
        }
    }

    private fun buildTrip(h: HudState): Trip {
        val r = route
        val d = dest
        val now = System.currentTimeMillis()
        val remS = (h.remainingSeconds ?: 0.0).coerceAtLeast(0.0)
        val etaMs = h.etaMs ?: (now + (remS * 1000).toLong())
        val zdt = Instant.ofEpochMilli(etaMs).atZone(ZoneId.systemDefault())
        val destName = d?.label?.takeIf { it.isNotBlank() } ?: "Destination"
        val destEstimate = TravelEstimate.Builder(
            Distance.create(h.remainingM, Distance.UNIT_METERS),
            zdt
        ).setRemainingTimeSeconds(remS.toLong()).build()
        val destination = Destination.Builder()
            .setName(destName)
            .setAddress(destName)
            .build()
        val maneuver = h.maneuver
        val cue = h.nextText.takeIf { it.isNotBlank() } ?: "Continue to your destination"
        val stepBuilder = Step.Builder()
            .setCue(cue)
            .setManeuver(buildCarManeuver(maneuver))
        val road = maneuver?.street?.takeIf { it.isNotBlank() }
            ?: r?.maneuvers?.getOrNull(maneuverIdx)?.street?.takeIf { it.isNotBlank() }
        if (road != null) stepBuilder.setRoad(road)
        val stepEstimate = TravelEstimate.Builder(
            Distance.create(h.distanceToTurnM ?: h.remainingM, Distance.UNIT_METERS),
            zdt
        ).setRemainingTimeSeconds(remS.toLong()).build()
        val builder = Trip.Builder()
            .addDestination(destination, destEstimate)
            .addStep(stepBuilder.build(), stepEstimate)
        if (road != null) builder.setCurrentRoad(road)
        return builder.build()
    }

    private fun buildCarManeuver(m: Maneuver?): CarManeuver {
        val type = m?.type
        val carType = when (type) {
            4, 5, 6, 42 -> CarManeuver.TYPE_DESTINATION
            2, 9 -> CarManeuver.TYPE_TURN_SLIGHT_RIGHT
            3, 16 -> CarManeuver.TYPE_TURN_SLIGHT_LEFT
            10 -> CarManeuver.TYPE_TURN_NORMAL_RIGHT
            15 -> CarManeuver.TYPE_TURN_NORMAL_LEFT
            11 -> CarManeuver.TYPE_TURN_SHARP_RIGHT
            14 -> CarManeuver.TYPE_TURN_SHARP_LEFT
            12 -> CarManeuver.TYPE_U_TURN_RIGHT
            13 -> CarManeuver.TYPE_U_TURN_LEFT
            18 -> CarManeuver.TYPE_ON_RAMP_NORMAL_RIGHT
            19 -> CarManeuver.TYPE_ON_RAMP_NORMAL_LEFT
            20 -> CarManeuver.TYPE_OFF_RAMP_NORMAL_RIGHT
            21 -> CarManeuver.TYPE_OFF_RAMP_NORMAL_LEFT
            23 -> CarManeuver.TYPE_KEEP_RIGHT
            24 -> CarManeuver.TYPE_KEEP_LEFT
            25 -> CarManeuver.TYPE_MERGE_SIDE_UNSPECIFIED
            37 -> CarManeuver.TYPE_MERGE_RIGHT
            38 -> CarManeuver.TYPE_MERGE_LEFT
            26, 27 -> CarManeuver.TYPE_ROUNDABOUT_ENTER_AND_EXIT_CW
            28 -> CarManeuver.TYPE_FERRY_BOAT
            29 -> CarManeuver.TYPE_FERRY_TRAIN
            else -> CarManeuver.TYPE_STRAIGHT
        }
        val builder = CarManeuver.Builder(carType)
        val exit = m?.exit
        if ((type == 26 || type == 27) && exit != null && exit > 0) {
            builder.setRoundaboutExitNumber(exit.coerceAtMost(20))
        }
        return builder.build()
    }

    fun idleInfoText(): String {
        errorText?.let { return it }
        permissionMessage?.let { return it }
        micPermissionMessage?.let { return it }
        statusLine?.let { return it }
        if (routeInFlight) return "Finding route…"
        val p = Prefs.pendingNav(carContext)
        if (p != null && !active) return "Pending destination: ${p.label} (${p.mode.label})"
        return surface.status
    }

    fun activeTitle(): String = hud?.nextText ?: "br3 Maps"

    fun activeText(): String {
        val parts = ArrayList<String>()
        if (active) {
            val sub = hud?.subtitle.orEmpty()
            parts.add(if (sub.isBlank()) mode.label else "${mode.label} · $sub")
        }
        if (rerouting) parts.add("Off route — rerouting…")
        errorText?.let { parts.add(it) }
        micPermissionMessage?.let { parts.add(it) }
        audioNotice?.let { parts.add(it) }
        if (active) parts.add("Audio: ${audio.state.label}")
        if (detached && active) parts.add("Follow paused — Recenter to resume")
        cueFallback?.let { parts.add(it) }
        return parts.joinToString(" · ")
    }

    private fun routeEtaMs(): Long? {
        val r = route ?: return null
        val seconds = r.summaryTime ?: return null
        return System.currentTimeMillis() + Math.round(seconds * 1000)
    }

    fun previewTitle(): String =
        "Route preview · ${NavCore.modeEtaText(route?.costing ?: mode, hud?.etaMs ?: routeEtaMs())}"

    fun previewText(): String {
        val parts = ArrayList<String>()
        route?.let { parts.add(it.summaryText(hud?.etaMs ?: routeEtaMs())) }
        dest?.let { parts.add(it.label) }
        errorText?.let { parts.add(it) }
        permissionMessage?.let { parts.add(it) }
        micPermissionMessage?.let { parts.add(it) }
        return parts.joinToString(" · ")
    }

    fun arrivedText(): String = dest?.label ?: "Arrived"

    fun destroy() {
        if (destroyed) return
        destroyed = true
        Log.i(TAG, "destroy session controller")
        requestSeq++
        ashSeq++
        cancelVoice()
        waitingForStartFix = false
        mainHandler.removeCallbacksAndMessages(null)
        ashClient.close()
        aliasExecutor.shutdownNow()
        voiceExecutor.shutdownNow()
        stopAutoDrive()
        audio.release()
        NavigationForegroundService.stop(carContext)
        if (managerStarted) {
            managerStarted = false
            try { navManager.navigationEnded() } catch (_: Exception) {}
        }
        try { navManager.clearNavigationManagerCallback() } catch (_: Exception) {}
        if (LocationHub.listener != null) LocationHub.listener = null
        surface.onUserGesture = null
        surface.onChange = null
        ioExecutor.shutdownNow()
    }

    companion object {
        const val TAG = "MapsNav"
        const val COVERAGE_ERROR = "Start or destination is outside Greece coverage (19.0–30.0°E, 34.5–42.0°N)."
        const val ASH_TOKEN_REJECTED = "Ash token rejected — update it in SetupActivity on the phone"
        const val ASH_BUSY = "Ash is busy — try again"
        const val ASH_REPLY_LANG = "en-US"
        const val ASH_ENGLISH_REPLY = "Reply in English."
        const val MIC_PERMISSION_MESSAGE = "Tap Grant while parked to allow voice."
        const val SEARCH_EMPTY_MESSAGE = "No recent destinations. Send a search from SetupActivity on the phone."
        private const val EXTRA_PERMS = "perms"
    }
}
