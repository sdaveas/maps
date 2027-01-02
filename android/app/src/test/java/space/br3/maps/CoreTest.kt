package space.br3.maps

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.time.ZoneId
import kotlin.math.abs

class CoreTest {
    // ---------- polyline6 (same cases as web/check.mjs) ----------
    private fun encodeValue(v: Long): String {
        var x = if (v < 0) (v shl 1).inv() else (v shl 1)
        val sb = StringBuilder()
        while (x >= 0x20) {
            sb.append(((0x20 or (x and 0x1f).toInt()) + 63).toChar())
            x = x shr 5
        }
        sb.append((x.toInt() + 63).toChar())
        return sb.toString()
    }

    private fun encode6(coords: List<LatLon>): String {
        var plat = 0L
        var plon = 0L
        val sb = StringBuilder()
        for (c in coords) {
            val ilat = Math.round(c.lat * 1e6)
            val ilon = Math.round(c.lon * 1e6)
            sb.append(encodeValue(ilat - plat)).append(encodeValue(ilon - plon))
            plat = ilat
            plon = ilon
        }
        return sb.toString()
    }

    @Test fun polyline6RoundTripsLikeWebCheck() {
        val cases = listOf(
            listOf(LatLon(37.9838, 23.7275)),
            listOf(LatLon(37.9838, 23.7275), LatLon(37.942, 23.646)),
            listOf(LatLon(-33.8688, 151.2093), LatLon(-34.9285, 138.6007), LatLon(0.0, 0.0)),
            listOf(LatLon(38.0, 24.0), LatLon(38.000001, 24.000001), LatLon(34.5, 19.0)),
        )
        for (arr in cases) {
            val enc = encode6(arr)
            val dec = Geo.decodePolyline6(enc)
            assertEquals(arr.size, dec.size)
            for (i in arr.indices) {
                assertTrue(abs(dec[i].lat - arr[i].lat) < 1e-6)
                assertTrue(abs(dec[i].lon - arr[i].lon) < 1e-6)
            }
        }
        assertEquals(emptyList<LatLon>(), Geo.decodePolyline6(""))
        assertEquals(emptyList<LatLon>(), Geo.decodePolyline6(null))
        try {
            Geo.decodePolyline6("~")
            fail("expected truncated polyline to throw")
        } catch (e: IllegalArgumentException) {
            assertTrue(e.message!!.contains("Truncated"))
        }
    }

    // ---------- route request / validation / construction ----------
    private fun tripBody(
        shape: String,
        maneuversJson: String,
        extraLeg: String = "",
        summary: String = "\"summary\":{\"length\":1.5,\"time\":120},",
    ): String =
        "{\"trip\":{$summary\"legs\":[{\"shape\":\"$shape\",\"maneuvers\":[$maneuversJson]}$extraLeg]}}"

    @Test fun routeRequestJsonMatchesPwaContract() {
        val json = RouteRequest.json(LatLon(37.98, 23.72), LatLon(38.01, 23.8), TravelMode.BICYCLE)
        assertTrue(json.contains("\"locations\":[{\"lat\":37.98,\"lon\":23.72},{\"lat\":38.01,\"lon\":23.8}]"))
        assertTrue(json.contains("\"costing\":\"bicycle\""))
        assertTrue(json.contains("\"directions_options\":{\"units\":\"kilometers\",\"language\":\"en-US\"}"))
    }

    @Test fun routeValidationRejectsEmptyTripCases() {
        val noRoute = RouteParser.NO_ROUTE
        for (body in listOf(
            "{\"trip\":{}}",
            "{\"trip\":{\"legs\":[]}}",
            "{\"trip\":{\"legs\":[{\"shape\":\"abc\",\"maneuvers\":[]}]}}",
            "{\"trip\":{\"legs\":[{\"shape\":\"\",\"maneuvers\":[{\"instruction\":\"Go\"}]}]}}",
            "{\"trip\":{\"legs\":[{\"maneuvers\":[{\"instruction\":\"Go\"}]}]}}",
        )) {
            try {
                RouteParser.parseBody(body, TravelMode.AUTO)
                fail("expected no-route error for $body")
            } catch (e: RouteException) {
                assertEquals(noRoute, e.message)
            }
        }
        try {
            RouteParser.parseBody("not json", TravelMode.AUTO)
            fail("expected parse error")
        } catch (e: RouteException) {
            assertTrue(e.message!!.contains("Routing failed"))
        }
        val http = RouteParser.httpError(400, "{\"error\":\"Bad place\"}")
        assertEquals("Bad place", http)
        assertTrue(RouteParser.httpError(500, null).contains("HTTP 500"))
        assertEquals("Routing error (171)", RouteParser.httpError(400, "{\"error_code\":171}"))
    }

    @Test fun routeBuildsManeuversCumulativeDistanceAndValidation() {
        val shapeCoords = listOf(LatLon(38.0, 24.0), LatLon(38.0, 24.01), LatLon(38.01, 24.01))
        val enc = encode6(shapeCoords)
        val maneuvers = """
            {"instruction":"","type":1,"begin_shape_index":0},
            {"instruction":"Turn left onto Elm St.","type":15,"begin_shape_index":999,"verbal_succinct_transition_instruction":"Turn left","street_names":["Main St","Side Rd"],"roundabout_exit_count":2},
            {"instruction":"Head north","type":1,"begin_shape_index":0,"verbal_pre_transition_instruction":"Go north","street_names":["North Ave"],"length":0.4,"time":30}
        """.trimIndent()
        val route = RouteParser.parseBody(tripBody(enc, maneuvers), TravelMode.AUTO)
        assertEquals(2, route.maneuvers.size)
        // Sorted by along: Head north first, then Turn left.
        assertEquals("Head north", route.maneuvers[0].instruction)
        assertEquals("Go north", route.maneuvers[0].verbal)
        assertEquals("North Ave", route.maneuvers[0].street)
        assertEquals("Turn left onto Elm St.", route.maneuvers[1].instruction)
        assertEquals("Turn left", route.maneuvers[1].verbal)
        assertEquals("Main St, Side Rd", route.maneuvers[1].street)
        assertEquals(15, route.maneuvers[1].type)
        assertEquals(2, route.maneuvers[1].exit)
        assertTrue(route.maneuvers[1].along > 1000.0)
        assertEquals(3, route.coords.size)
        assertEquals(0.0, route.cum[0], 0.0001)
        assertTrue(route.total > 1900.0)
        assertEquals(route.total, route.cum.last(), 0.0001)
        assertEquals(1.5, route.summaryKm!!, 0.001)
        assertEquals(120.0, route.summaryTime!!, 0.001)
        assertEquals("Car · 1.5 km · 2 min", route.summaryText())
        val eta = 1_700_000_000_000L
        assertTrue(route.summaryText(eta).startsWith("Car · 1.5 km · 2 min · ETA "))

        // Multi-leg duplicate joint point is skipped and second-leg maneuver distance offsets.
        val second = listOf(LatLon(38.01, 24.01), LatLon(38.02, 24.01))
        val secondEnc = encode6(second)
        val body = tripBody(
            enc,
            """{"instruction":"Head north","type":1,"begin_shape_index":0}""",
            extraLeg = """,{"shape":"$secondEnc","maneuvers":[{"instruction":"Continue","type":1,"begin_shape_index":0}]}"""
        )
        val multi = RouteParser.parseBody(body, TravelMode.PEDESTRIAN)
        assertEquals(4, multi.coords.size)
        assertEquals(2, multi.maneuvers.size)
        assertTrue(multi.maneuvers[1].along >= route.total - 1.0)
    }

    // ---------- modes / camera ----------
    @Test fun modeAndCameraPosesMatchContract() {
        assertEquals("auto", TravelMode.AUTO.costing)
        assertEquals("Car", TravelMode.AUTO.label)
        assertEquals(45.0, TravelMode.AUTO.pitch, 0.0)
        assertEquals(16.5, TravelMode.AUTO.zoom, 0.0)
        assertEquals("bicycle", TravelMode.BICYCLE.costing)
        assertEquals("Bike", TravelMode.BICYCLE.label)
        assertEquals(38.0, TravelMode.BICYCLE.pitch, 0.0)
        assertEquals(17.0, TravelMode.BICYCLE.zoom, 0.0)
        assertEquals("pedestrian", TravelMode.PEDESTRIAN.costing)
        assertEquals("Walk", TravelMode.PEDESTRIAN.label)
        assertEquals(28.0, TravelMode.PEDESTRIAN.pitch, 0.0)
        assertEquals(17.5, TravelMode.PEDESTRIAN.zoom, 0.0)
        assertEquals(TravelMode.BICYCLE, TravelMode.fromCosting("bicycle"))
        assertEquals(TravelMode.PEDESTRIAN, TravelMode.fromModeChar("w"))
        assertEquals(TravelMode.AUTO, TravelMode.fromModeChar("d"))
        assertEquals(TravelMode.BICYCLE, TravelMode.fromModeChar("b"))
        assertNull(TravelMode.fromModeChar("x"))

        val lat = 38.0
        val lon = 24.0
        val height = 400
        val south = NavCore.followTarget(lat, lon, 0.0, 16.5, height)
        assertTrue(south.lat > lat)
        val expectedMeters = 0.22 * height * Geo.metersPerPixel(lat, 16.5)
        assertEquals(expectedMeters, Geo.haversineMeters(LatLon(lat, lon), south), 2.0)
        val east = NavCore.followTarget(lat, lon, 90.0, 16.5, height)
        assertTrue(east.lon > lon)
        assertEquals(lat, NavCore.followTarget(lat, lon, 0.0, 16.5, 0).lat, 0.0)
    }

    // ---------- projection / off-route / arrival / throttle ----------
    private fun lineRoute(): Route {
        val coords = listOf(LatLon(38.0, 24.0), LatLon(38.0, 24.01), LatLon(38.01, 24.01))
        val cum = mutableListOf(0.0)
        var total = 0.0
        for (i in 1 until coords.size) {
            total += Geo.haversineMeters(coords[i - 1], coords[i])
            cum.add(total)
        }
        return Route(
            coords = coords,
            cum = cum,
            total = total,
            maneuvers = listOf(
                Maneuver("Start", 1, "", "Start", null, null, 0.0, null, null),
                Maneuver("Turn left", 15, "Main", "Turn left", null, null, total * 0.5, null, null),
                Maneuver("Arrive", 4, "", "Arrive", null, null, total, null, null),
            ),
            summaryKm = total / 1000.0,
            summaryTime = 100.0,
            costing = TravelMode.AUTO,
        )
    }

    @Test fun projectionForwardWindowAndFallback() {
        val r = lineRoute()
        val mid = r.total * 0.5
        // Point just north of midpoint of first segment.
        val lat = 38.0 + 0.0005
        val lon = 24.005
        val proj = NavCore.projectToRoute(r, lat, lon, 0.0, active = true)
        assertEquals(0, proj.seg)
        assertEquals(r.cum[1] / 2, proj.along, 2.0)
        assertTrue(proj.dist > 40.0)
        // Window ahead of current route should ignore the old segment and find later one.
        val later = NavCore.projectToRoute(r, 38.005, 24.01, mid, active = true)
        assertEquals(1, later.seg)
        assertTrue(later.along > mid)
        // Fallback full route when window has no segments.
        val fallback = NavCore.projectToRoute(r, lat, lon, r.total + 5000, active = true)
        assertTrue(fallback.dist < 100.0)
    }

    @Test fun offRouteCountArrivalAndRerouteThrottle() {
        assertEquals(0, NavCore.updateOffRouteCount(0, 100.1, 100.0))
        assertEquals(2, NavCore.updateOffRouteCount(2, 100.1, 1000.0))
        assertEquals(1, NavCore.updateOffRouteCount(0, 50.0, 50.1))
        assertEquals(0, NavCore.updateOffRouteCount(2, 50.0, 50.0))
        assertEquals(2, NavCore.updateOffRouteCount(2, 51.0, 50.1))
        assertEquals(3, NavCore.updateOffRouteCount(2, 10.0, 60.0))
        assertFalse(NavCore.shouldReroute(2))
        assertTrue(NavCore.shouldReroute(3))
        assertTrue(NavCore.rerouteThrottleAllows(15_000, 0))
        assertFalse(NavCore.rerouteThrottleAllows(14_999, 0))
        assertFalse(NavCore.rerouteThrottleAllows(24_999, 10_000))
        assertTrue(NavCore.rerouteThrottleAllows(25_000, 10_000))

        assertTrue(NavCore.arrivalReached(38.0, 24.0, 38.0, 24.0002))
        assertFalse(NavCore.arrivalReached(38.0, 24.0, 38.0, 24.0004))
        assertTrue(NavCore.arrivalReached(38.0, 24.0, 38.0002, 24.0))
    }

    @Test fun maneuverSelectionAndCueThresholds() {
        val r = lineRoute()
        // At the start, nextManeuver skips the along=0 start maneuver to the next turn.
        val sel0 = NavCore.selectManeuver(r, 0.0, 0)
        assertEquals(1, sel0.index)
        val selLate = NavCore.selectManeuver(r, r.total + 1, 0)
        assertEquals(2, selLate.index)

        val m = r.maneuvers[1]
        val prefetched = HashSet<Int>()
        val spoken = HashSet<Int>()
        // 200 m ahead: prefetch only, no speech.
        val p1 = NavCore.evaluateCue(r, 1, m.along - 200, prefetched, spoken)
        assertNotNull(p1.prefetchText)
        assertNull(p1.speakText)
        assertTrue(1 in prefetched)
        assertFalse(1 in spoken)
        // Second call in the same range doesn't prefetch again.
        val p2 = NavCore.evaluateCue(r, 1, m.along - 150, prefetched, spoken)
        assertNull(p2.prefetchText)
        assertNull(p2.speakText)
        // 100 m ahead: speak once.
        val p3 = NavCore.evaluateCue(r, 1, m.along - 100, prefetched, spoken)
        assertEquals("Turn left", p3.speakText)
        assertTrue(1 in spoken)
        // Once only.
        val p4 = NavCore.evaluateCue(r, 1, m.along - 20, prefetched, spoken)
        assertNull(p4.speakText)
        // Exactly 400 m ahead is included in prefetch range; 400.1 is not.
        val pre2 = HashSet<Int>()
        assertNotNull(NavCore.evaluateCue(r, 1, m.along - 400, pre2, HashSet()).prefetchText)
        val pre3 = HashSet<Int>()
        assertNull(NavCore.evaluateCue(r, 1, m.along - 400.1, pre3, HashSet()).prefetchText)
        assertTrue(pre3.isEmpty())
    }

    // ---------- audio state / TTS chunking / WAV / ping ----------
    @Test fun audioStatesCycleAndRules() {
        var s = AudioState.VOICE
        assertEquals("Voice", s.label)
        s = s.next(); assertEquals(AudioState.MUTED, s); assertEquals("Muted", s.label)
        s = s.next(); assertEquals(AudioState.PING, s); assertEquals("Ping", s.label)
        s = s.next(); assertEquals(AudioState.VOICE, s)
        assertEquals(AudioState.VOICE, AudioState.parse(null))
        assertEquals(AudioState.MUTED, AudioState.parse("muted"))
        assertTrue(AudioRules.shouldSpeakCue(AudioState.VOICE))
        assertFalse(AudioRules.shouldSpeakCue(AudioState.MUTED))
        assertFalse(AudioRules.shouldSpeakCue(AudioState.PING))
        assertTrue(AudioRules.shouldPing(AudioState.PING))
        assertFalse(AudioRules.shouldPing(AudioState.VOICE))
        assertFalse(AudioRules.shouldPing(AudioState.MUTED))
        assertTrue(AudioRules.shouldSpeak(AudioState.MUTED, assistant = true))
        assertTrue(AudioRules.shouldSpeak(AudioState.PING, assistant = true))
        assertTrue(AudioRules.shouldSpeak(AudioState.VOICE, assistant = true))
    }

    @Test fun ttsChunkerRespectsLimitsAndBoundaries() {
        val sentences = (1..5).joinToString(" ") { "Sentence $it " + "a".repeat(150) + "." }
        val chunks = TtsChunker.chunk(sentences)
        assertTrue(chunks.isNotEmpty())
        for (c in chunks) assertTrue(TtsChunker.fits(c))
        assertTrue(chunks.any { it.contains("Sentence 1") })

        val longSentence = (1..150).joinToString(" ") { "word$it" } + "."
        val longChunks = TtsChunker.chunk(longSentence)
        assertTrue(longChunks.size > 1)
        for (c in longChunks) assertTrue(TtsChunker.fits(c))
        assertTrue(longChunks.all { !it.startsWith(" ") && !it.endsWith(" ") })

        val noSpaces = "x".repeat(1300)
        val hard = TtsChunker.chunk(noSpaces)
        assertTrue(hard.size >= 3)
        for (c in hard) assertTrue(c.length <= TtsChunker.MAX_CHARS && c.toByteArray(Charsets.UTF_8).size <= TtsChunker.MAX_BYTES)
        assertEquals(noSpaces, hard.joinToString(""))

        val greek = "Καλησπέρα ".repeat(120)
        val greekChunks = TtsChunker.chunk(greek)
        assertTrue(greekChunks.size > 1)
        for (c in greekChunks) assertTrue(c.length <= 600 && c.toByteArray(Charsets.UTF_8).size <= 4096)

        val emoji = "😀".repeat(1000)
        val emojiChunks = TtsChunker.chunk(emoji)
        assertTrue(emojiChunks.size >= 2)
        for (c in emojiChunks) {
            assertTrue(c.codePointCount(0, c.length) <= 600)
            assertTrue(c.toByteArray(Charsets.UTF_8).size <= 4096)
        }
        assertEquals(1000, emojiChunks.sumOf { it.codePointCount(0, it.length) })
    }

    @Test fun wavParserAndPing() {
        val pcm = ByteArray(480) { it.toByte() }
        val wav = TtsWav.buildWav(24000, 1, 16, pcm)
        val parsed = TtsWav.parse(wav)
        assertNotNull(parsed)
        assertEquals(24000, parsed!!.sampleRate)
        assertEquals(1, parsed.channels)
        assertEquals(16, parsed.bitsPerSample)
        assertTrue(parsed.pcm.contentEquals(pcm))
        assertNull(TtsWav.parse("not a wav".toByteArray()))
        assertNull(TtsWav.parse(wav.copyOf(20)))
        val ping = AudioCore.pingPcm(24000)
        // 0.24 s at 24 kHz, mono 16-bit.
        assertEquals(5760 * 2, ping.size)
    }

    // ---------- geo / intent parsing / pending ----------
    @Test fun geoAndGoogleNavigationParsing() {
        val nav = IntentCore.parse("android.intent.action.NAVIGATE", "geo:37.98,23.72?mode=w&intent=directions")!!
        assertEquals(37.98, nav.query!!.lat!!, 0.0)
        assertEquals(23.72, nav.query!!.lon!!, 0.0)
        assertEquals(TravelMode.PEDESTRIAN, nav.query!!.mode)
        assertFalse(nav.query!!.autoStart)
        assertFalse(nav.addStop)

        val car = IntentCore.parse("androidx.car.app.action.NAVIGATE", "geo:37.98,23.72?mode=b&intent=navigation")!!
        assertEquals(TravelMode.BICYCLE, car.query!!.mode)
        assertTrue(car.query!!.autoStart)
        assertTrue(IntentCore.isNavigationAction("androidx.car.app.action.NAVIGATE", "geo:37.98,23.72"))
        assertTrue(IntentCore.isNavigationAction("android.intent.action.VIEW", "google.navigation:q=Athens"))

        val search = IntentCore.parse("android.intent.action.VIEW", "geo:0,0?q=Athens")!!
        assertNull(search.query!!.lat)
        assertNull(search.query!!.lon)
        assertEquals("Athens", search.query!!.query)
        assertEquals(TravelMode.AUTO, search.query!!.mode)
        assertTrue(search.query!!.autoStart)

        val labelled = IntentCore.parse("android.intent.action.VIEW", "geo:0,0?q=37.98,23.72(My%20Place)&mode=d")!!
        assertEquals(37.98, labelled.query!!.lat!!, 0.0)
        assertEquals(23.72, labelled.query!!.lon!!, 0.0)
        assertNull(labelled.query!!.query)
        assertEquals(TravelMode.AUTO, labelled.query!!.mode)

        val pathCoords = IntentCore.parse("android.intent.action.NAVIGATE", "geo:37.98,23.72?q=Label%20Here")!!
        assertEquals(37.98, pathCoords.query!!.lat!!, 0.0)
        assertEquals("Label Here", pathCoords.query!!.label)

        val zero = IntentCore.parse("android.intent.action.NAVIGATE", "geo:0,0")!!
        assertNull(zero.query!!.lat)
        assertNull(zero.query!!.lon)
        assertNull(zero.query!!.query)

        val stop = IntentCore.parse("android.intent.action.NAVIGATE", "geo:37.98,23.72?add_a_stop=1")!!
        assertTrue(stop.addStop)

        val legacyQ = IntentCore.parse("android.intent.action.VIEW", "google.navigation:q=37.98,23.72&mode=d")!!
        assertEquals(37.98, legacyQ.query!!.lat!!, 0.0)
        assertEquals(23.72, legacyQ.query!!.lon!!, 0.0)
        assertEquals(TravelMode.AUTO, legacyQ.query!!.mode)
        assertTrue(legacyQ.query!!.autoStart)

        val legacyText = IntentCore.parse("android.intent.action.VIEW", "google.navigation:q=Syntagma%20Athens")!!
        assertEquals("Syntagma Athens", legacyText.query!!.query)
        assertNull(legacyText.query!!.lat)

        val legacyD = IntentCore.parse("android.intent.action.VIEW", "google.navigation:d=37.98,23.72&mode=w")!!
        assertEquals(37.98, legacyD.query!!.lat!!, 0.0)
        assertEquals(TravelMode.PEDESTRIAN, legacyD.query!!.mode)

        assertNull(IntentCore.parse("android.intent.action.VIEW", "https://example.com"))
        assertNull(IntentCore.parse("android.intent.action.MAIN", null))
    }

    @Test fun pendingNavRoundTripsAndCoverage() {
        val p = PendingNav(37.9838, 23.7275, "Syntagma \"Square\"", TravelMode.PEDESTRIAN, false)
        val encoded = IntentCore.encodePending(p)
        val decoded = IntentCore.decodePending(encoded)
        assertNotNull(decoded)
        assertEquals(p, decoded)
        assertNull(IntentCore.decodePending(null))
        assertNull(IntentCore.decodePending("not json"))
        assertTrue(Geo.inCoverage(34.5, 19.0))
        assertTrue(Geo.inCoverage(42.0, 30.0))
        assertFalse(Geo.inCoverage(34.49, 23.7))
        assertFalse(Geo.inCoverage(37.9, 30.01))
        assertFalse(Geo.inCoverage(Double.NaN, 23.7))
    }

    // ---------- AA notes: ETA/mode, recenter fix selection, TTS query, AA log ----------
    @Test fun hudAndNotificationIncludeModeAndArrivalClock() {
        val r = lineRoute()
        val now = 1_700_000_000_000L
        val hud = NavCore.hudState(r, r.total * 0.5, "Dest", now, r.maneuvers[1])
        assertNotNull(hud.etaMs)
        val etaText = "ETA ${Geo.fmtClockTime(hud.etaMs!!)}"
        assertTrue(hud.subtitle.startsWith(etaText))
        val notif = NavCore.notificationText(hud, TravelMode.PEDESTRIAN.label)
        assertTrue(notif.startsWith("Walk · $etaText"))
        assertEquals("Walk · $etaText", NavCore.modeEtaText(TravelMode.PEDESTRIAN, hud.etaMs))
        assertEquals("Walk", NavCore.modeEtaText(TravelMode.PEDESTRIAN, null))
    }

    @Test fun recenterPrefersLastThenRecentCoverageFix() {
        val last = Fix(37.98, 23.72, 5.0)
        val recent = Fix(38.0, 24.0, 10.0)
        val outside = Fix(0.0, 0.0, 5.0)
        assertEquals(last, NavCore.pickRecenterFix(last, recent))
        assertEquals(recent, NavCore.pickRecenterFix(outside, recent))
        assertNull(NavCore.pickRecenterFix(outside, null))
        assertNull(NavCore.pickRecenterFix(null, null))
    }

    @Test fun ttsUrlAddsWarmAndEnglishLanguageModes() {
        assertEquals("https://x/tts/speak", Net.ttsUrl("https://x/", warm = false))
        assertEquals("https://x/tts/speak?warm=1", Net.ttsUrl("https://x", warm = true))
        assertEquals("https://x/tts/speak?lang=en", Net.ttsUrl("https://x", warm = false, lang = "en"))
        assertEquals("https://x/tts/speak?warm=1&lang=en", Net.ttsUrl("https://x", warm = true, lang = "en"))
    }

    @Test fun aaLogRingBufferRedactsSecretAndFormatsTimestamps() {
        val zone = ZoneId.of("UTC")
        assertEquals("00:00:00  hello world", AaLogCore.format(0L, "  hello\nworld  ", zone))
        assertEquals("token <redacted> ok", AaLogCore.redact("token secret-123 ok", "secret-123"))
        assertEquals("no token here", AaLogCore.redact("no token here", "secret-123"))
        var lines = emptyList<String>()
        for (i in 0 until 205) lines = AaLogCore.append(lines, "e$i")
        assertEquals(200, lines.size)
        assertEquals("e5", lines.first())
        assertEquals("e204", lines.last())
        val text = AaLogCore.encode(lines)
        assertEquals(200, AaLogCore.parse(text).size)
        val tail = AaLogCore.tail(text, 3)
        assertEquals("e202\ne203\ne204", tail)
        assertTrue(AaLogCore.tail("", 3).isEmpty())
    }
}
