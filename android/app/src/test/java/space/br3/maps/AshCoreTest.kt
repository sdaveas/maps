package space.br3.maps

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AshCoreTest {
    // ---------- alias folding ----------
    @Test fun aliasFoldNormalizesAccentsSigmaCaseAndWhitespace() {
        assertEquals("σπιτι μου", AshCore.aliasFold("  Σπίτι   Μου "))
        assertEquals("σπιτι", AshCore.aliasFold("ΣΠΊΤΙ"))
        assertEquals("cafe", AshCore.aliasFold("Café"))
        assertEquals("οδοσ", AshCore.aliasFold("ΟΔΟΣ"))
        assertEquals("οδοσ", AshCore.aliasFold("Οδός"))
        assertEquals("", AshCore.aliasFold("   "))
    }

    // ---------- context ordering / truncation ----------
    private fun aliasesPayload(json: String): Map<String, Any?>? =
        Json.parse(json).asObj()?.get("aliases").asObj()

    @Test fun contextIncludesOnlyRealFixAndPrioritizesMatchedAliases() {
        val aliases = listOf(
            AliasEntry("Home", 37.98, 23.72, "Home"),
            AliasEntry("Γραφείο", 38.0, 23.8, "Office"),
            AliasEntry("Syntagma", 37.9755, 23.7348, "Syntagma Square"),
        )
        val dest = PendingNav(38.0, 23.8, "Office", TravelMode.AUTO, false)
        val ctx = AshCore.buildContext(
            fix = LatLon(37.9, 23.7),
            aliases = aliases,
            mode = TravelMode.BICYCLE,
            lang = "el-GR",
            dest = dest,
            routeActive = true,
            navigating = false,
            theme = "dark",
            userText = "Πήγαινε στο γραφειο",
        )
        val obj = Json.parse(ctx).asObj()!!
        assertEquals(37.9, obj["lat"].asDouble()!!, 0.0)
        assertEquals(23.7, obj["lon"].asDouble()!!, 0.0)
        assertEquals("bicycle", obj["mode"].asStr())
        assertEquals("el-GR", obj["lang"].asStr())
        assertEquals(true, obj["routeActive"].asBool())
        assertEquals(false, obj["navigating"].asBool())
        assertEquals("dark", obj["theme"].asStr())
        val destObj = obj["dest"].asObj()!!
        assertEquals(38.0, destObj["lat"].asDouble()!!, 0.0)
        assertEquals(23.8, destObj["lon"].asDouble()!!, 0.0)
        assertEquals("Office", destObj["label"].asStr())

        val aliasKeys = aliasesPayload(ctx)!!.keys.toList()
        assertEquals("Γραφείο", aliasKeys.first())
        assertEquals(3, aliasKeys.size)
        assertTrue(aliasKeys.containsAll(listOf("Home", "Syntagma", "Γραφείο")))
    }

    @Test fun contextOmitsLocationAliasesAndNullDestWhenAbsent() {
        val ctx = AshCore.buildContext(
            fix = null,
            aliases = emptyList(),
            mode = TravelMode.AUTO,
            lang = "en-US",
            dest = null,
            routeActive = false,
            navigating = true,
            theme = "light",
            userText = "hello",
            maxChars = AshCore.MAX_CONTEXT_CHARS,
        )
        val obj = Json.parse(ctx).asObj()!!
        assertFalse(obj.containsKey("lat"))
        assertFalse(obj.containsKey("lon"))
        assertFalse(obj.containsKey("aliases"))
        assertTrue(obj.containsKey("dest"))
        assertNull(obj["dest"])
        assertEquals("auto", obj["mode"].asStr())
        assertEquals("en-US", obj["lang"].asStr())
        assertEquals(true, obj["navigating"].asBool())
        assertEquals("light", obj["theme"].asStr())
    }

    @Test fun contextDropsTailToStayUnderLimitButKeepsMatchedAlias() {
        val big = (1..200).map { i ->
            AliasEntry("alias$i", 37.0 + i * 0.01, 23.0, "x".repeat(80))
        }
        val ctx = AshCore.buildContext(
            fix = LatLon(37.98, 23.72),
            aliases = big,
            mode = TravelMode.AUTO,
            lang = "en-US",
            dest = null,
            routeActive = false,
            navigating = false,
            theme = "light",
            userText = "please route to alias150",
            maxChars = 2000,
        )
        assertTrue("context is ${ctx.length} chars", ctx.length <= 2000)
        val map = aliasesPayload(ctx)!!
        assertTrue(map.containsKey("alias150"))
        assertTrue(map.containsKey("alias1"))
        assertFalse(map.containsKey("alias200"))
        assertTrue(map.size < big.size)
        // Also check default 15,000 limit.
        val ctxDefault = AshCore.buildContext(
            fix = LatLon(37.98, 23.72),
            aliases = big,
            mode = TravelMode.AUTO,
            lang = "en-US",
            dest = null,
            routeActive = false,
            navigating = false,
            theme = "light",
            userText = "please route to alias150",
        )
        assertTrue(ctxDefault.length <= AshCore.MAX_CONTEXT_CHARS)
        assertTrue(aliasesPayload(ctxDefault)!!.containsKey("alias150"))
    }

    @Test fun commandAndPingBodiesMatchGatewayContract() {
        val ctx = AshCore.buildContext(
            fix = null,
            aliases = emptyList(),
            mode = TravelMode.AUTO,
            lang = "en-US",
            dest = null,
            routeActive = false,
            navigating = false,
            theme = "light",
            userText = "hi",
        )
        val body = Json.parse(AshCore.buildCommandBody("session-1", "Navigate \"home\"", ctx)).asObj()!!
        assertEquals("maps.br3.space", body["appId"].asStr())
        assertEquals("session-1", body["sessionId"].asStr())
        val input = body["input"].asObj()!!
        assertEquals("text", input["type"].asStr())
        assertEquals("Navigate \"home\"", input["text"].asStr())
        assertEquals("auto", body["context"].asObj()!!["mode"].asStr())
        assertEquals(listOf("text", "audio"), body["output"].asArr()!!.map { it.asStr() })
        assertEquals(true, body["stream"].asBool())

        val ping = Json.parse(AshCore.buildPingBody("session-2")).asObj()!!
        assertEquals("maps.br3.space", ping["appId"].asStr())
        assertEquals("session-2", ping["sessionId"].asStr())
        assertEquals("ping", ping["input"].asObj()!!["text"].asStr())
        assertEquals(false, ping["stream"].asBool())
    }

    // ---------- pending codecs + 1h expiry ----------
    @Test fun retryContextPrependsCancelledRequestAndCapsPrior() {
        assertEquals("Πήγαινε σπίτι", AshCore.withPriorRequest(null, "  Πήγαινε σπίτι  "))
        val combined = AshCore.withPriorRequest("Πήγαινε σπίτι", "Όχι, γραφείο")
        assertTrue(combined.contains("Πήγαινε σπίτι"))
        assertTrue(combined.contains("Όχι, γραφείο"))
        assertTrue(combined.indexOf("Πήγαινε σπίτι") < combined.indexOf("Όχι, γραφείο"))
        val capped = AshCore.withPriorRequest("x".repeat(5000), "next")
        assertTrue(capped.length < 5000)
        assertTrue(capped.contains("next"))
    }

    @Test fun pendingAshRoundTripsAndExpiresAfterOneHour() {
        val text = "Πήγαινε \"σπίτι\"\nτώρα"
        assertEquals(text, PendingCore.decodePendingAsh(PendingCore.encodePendingAsh(text)))
        assertNull(PendingCore.decodePendingAsh(null))
        assertNull(PendingCore.decodePendingAsh("not json"))
        assertNull(PendingCore.decodePendingAsh("{\"text\":\"   \"}"))
        val t0 = 1_000_000L
        assertTrue(PendingCore.isFresh(t0, t0))
        assertTrue(PendingCore.isFresh(t0, t0 + PendingCore.TTL_MS))
        assertFalse(PendingCore.isFresh(t0, t0 + PendingCore.TTL_MS + 1))
        assertFalse(PendingCore.isFresh(0L, t0 + 10))
        assertEquals(60 * 60 * 1000L, PendingCore.TTL_MS)
    }

    @Test fun pendingSearchRoundTripsCapsAtFiveAndValidatesCoverage() {
        val search = PendingSearch(
            "Syntagma",
            listOf(
                Place(37.9755, 23.7348, "Syntagma, Athens"),
                Place(37.98, 23.72, "Home"),
            ),
        )
        assertEquals(search, PendingCore.decodePendingSearch(PendingCore.encodePendingSearch(search)))
        assertNull(PendingCore.decodePendingSearch(null))
        assertNull(PendingCore.decodePendingSearch("not json"))
        val seven = (1..7).map { Place(37.0 + it * 0.01, 23.0, "P$it") }
        val capped = PendingCore.decodePendingSearch(
            PendingCore.encodePendingSearch(PendingSearch("q", seven))
        )!!
        assertEquals(5, capped.places.size)
        assertEquals("P1", capped.places.first().label)
        val mixed = """
            {"query":"x","places":[
              {"lat":10,"lon":10,"label":"outside"},
              {"lat":37.98,"lon":23.72,"label":"ok"}
            ]}
        """.trimIndent()
        assertEquals(listOf(Place(37.98, 23.72, "ok")), PendingCore.decodePendingSearch(mixed)!!.places)
        assertNull(PendingCore.decodePendingSearch("{\"query\":\"x\",\"places\":[]}"))
    }

    // ---------- NDJSON parsing + partial chunks ----------
    @Test fun ndjsonParserHandlesPartialChunksEventsAndFlush() {
        val line1 = "{\"type\":\"status\",\"text\":\"Thinking…\"}\n"
        val line2 = "{\"type\":\"delta\",\"text\":\"Καλη\"}\n"
        val line3 = "not json\n"
        val line4 = "{\"type\":\"delta\",\"text\":\"σπέρα\"}\r\n"
        val line5 = "{\"type\":\"error\",\"message\":\"boom\"}\n"
        val line6 = "{\"type\":\"result\",\"text\":\"Καλησπέρα\",\"actions\":[" +
            "{\"type\":\"navigate\",\"destination\":{\"lat\":37.9755,\"lon\":23.7348,\"label\":\"Syntagma\"}," +
            "\"mode\":\"pedestrian\",\"start\":{\"lat\":37.98,\"lon\":23.72,\"label\":\"Me\"}}," +
            "{\"type\":\"show_places\",\"places\":[{\"lat\":37.98,\"lon\":23.72,\"name\":\"Home\"}]}," +
            "{\"type\":\"set_mode\",\"mode\":\"bicycle\"}]}"
        val line7 = "{\"error\":\"unauthorized\"}"
        val full = line1 + line2 + line3 + line4 + line5 + line6 + "\n" + line7
        val events = ArrayList<AshEvent>()
        val parser = AshNdjsonParser()
        var i = 0
        while (i < full.length) {
            val end = minOf(i + 7, full.length)
            parser.feed(full.substring(i, end)) { events.add(it) }
            i = end
        }
        parser.flush { events.add(it) }
        assertEquals(6, events.size)
        assertEquals(AshEvent.Status("Thinking…"), events[0])
        assertEquals(AshEvent.Delta("Καλη"), events[1])
        assertEquals(AshEvent.Delta("σπέρα"), events[2])
        assertEquals(AshEvent.Error("boom"), events[3])
        val result = events[4] as AshEvent.Result
        assertEquals("Καλησπέρα", result.text)
        assertEquals(3, result.actions.size)
        val nav = result.actions[0] as AshAction.Navigate
        assertEquals(Place(37.9755, 23.7348, "Syntagma"), nav.destination)
        assertEquals(TravelMode.PEDESTRIAN, nav.mode)
        assertEquals(Place(37.98, 23.72, "Me"), nav.start)
        assertEquals(listOf(Place(37.98, 23.72, "Home")), (result.actions[1] as AshAction.ShowPlaces).places)
        assertEquals(TravelMode.BICYCLE, (result.actions[2] as AshAction.SetMode).mode)
        assertEquals(AshEvent.Error("unauthorized"), events[5])
    }

    // ---------- actions parsing + validation ----------
    @Test fun actionsValidateCoverageModesAndPlaces() {
        val raw = Json.parse(
            """
            [
              {"type":"navigate","destination":{"lat":37.98,"lon":23.72,"label":"Home"},"mode":"auto"},
              {"type":"navigate","destination":{"lat":10.0,"lon":10.0,"label":"Outside"}},
              {"type":"navigate","destination":{"lat":37.98,"lon":23.72},"mode":"rocket","start":{"lat":10.0,"lon":10.0,"label":"Bad"}},
              {"type":"navigate","destination":{"lat":37.98,"lon":23.72,"label":"Home"},"mode":"bicycle","start":{"lat":37.9,"lon":23.7,"label":"Start"}},
              {"type":"show_places","places":[
                {"lat":37.98,"lon":23.72,"name":"A"},
                {"lat":5.0,"lon":5.0,"name":"Bad"},
                {"latitude":38.0,"longitude":23.8,"display_name":"B"}
              ]},
              {"type":"show_places","places":[{"lat":5.0,"lon":5.0}]},
              {"type":"set_mode","mode":"pedestrian"},
              {"type":"set_mode","mode":"plane"},
              {"type":"unknown"}
            ]
            """.trimIndent()
        ).asArr()
        val actions = AshActions.parse(raw)
        assertEquals(5, actions.size)

        val home = actions[0] as AshAction.Navigate
        assertEquals(Place(37.98, 23.72, "Home"), home.destination)
        assertEquals(TravelMode.AUTO, home.mode)
        assertNull(home.start)

        val fallback = actions[1] as AshAction.Navigate
        assertEquals(Geo.coordLabel(37.98, 23.72), fallback.destination.label)
        assertNull(fallback.mode)
        assertNull(fallback.start)

        val withStart = actions[2] as AshAction.Navigate
        assertEquals(TravelMode.BICYCLE, withStart.mode)
        assertEquals(Place(37.9, 23.7, "Start"), withStart.start)

        val places = (actions[3] as AshAction.ShowPlaces).places
        assertEquals(listOf("A", "B"), places.map { it.label })
        assertEquals(TravelMode.PEDESTRIAN, (actions[4] as AshAction.SetMode).mode)
        assertTrue(AshActions.parse(null).isEmpty())
    }

    // ---------- recents + aliases codecs ----------
    @Test fun recentsCapAtTenMoveDuplicatesToFrontAndRoundTrip() {
        var list = emptyList<Place>()
        for (i in 0 until 12) {
            list = RecentsCore.add(list, Place(37.0 + i * 0.001, 23.0, "P$i"))
        }
        assertEquals(10, list.size)
        assertEquals("P11", list.first().label)
        assertEquals("P2", list.last().label)
        val p3 = list.first { it.label == "P3" }
        val moved = RecentsCore.add(list, p3)
        assertEquals(10, moved.size)
        assertEquals("P3", moved.first().label)
        assertEquals(1, moved.count { it.label == "P3" })
        assertEquals(list, RecentsCore.decode(RecentsCore.encode(list)))
        assertTrue(RecentsCore.decode(null).isEmpty())
    }

    @Test fun aliasesCodecRoundTripsAndFiltersBadEntries() {
        val entries = listOf(
            AliasEntry("Home", 37.98, 23.72, "Home"),
            AliasEntry("Σπίτι", 37.98, 23.72, "Home"),
        )
        assertEquals(entries, AshCore.decodeAliases(AshCore.encodeAliases(entries)))
        assertNull(AshCore.decodeAliases("not json"))
        val bad = """
            {"aliases":{
              "ok":{"lat":"37.98","lon":"23.72","label":"Greek string coords"},
              "bad":{"lat":"nope","lon":23.72},
              "blank":{"lat":37.98,"lon":23.72}
            }}
        """.trimIndent()
        val decoded = AshCore.decodeAliases(bad)!!
        assertEquals(2, decoded.size)
        assertEquals("Greek string coords", decoded.first().label)
        assertEquals("blank", decoded[1].label)
    }

    @Test fun aaPromptAddsEnglishAndBriefInstructions() {
        assertEquals(
            "What is the temperature?\n\nReply in English.\nAnswer in one short sentence.",
            AshCore.buildAaPrompt("  What is the temperature?  ")
        )
    }

    @Test fun errorTextExtractionAndAudioAssistantRule() {
        assertEquals("unauthorized", Net.errorText("{\"error\":\"unauthorized\"}", "HTTP 401"))
        assertEquals("HTTP 500", Net.errorText("not json", "HTTP 500"))
        assertEquals("HTTP 500", Net.errorText(null, "HTTP 500"))
        // Ash replies are spoken in every audio state, no ping, and never trigger cue speech in Muted/Ping.
        assertTrue(AudioRules.shouldSpeak(AudioState.VOICE, assistant = true))
        assertTrue(AudioRules.shouldSpeak(AudioState.MUTED, assistant = true))
        assertTrue(AudioRules.shouldSpeak(AudioState.PING, assistant = true))
        assertFalse(AudioRules.shouldSpeakCue(AudioState.MUTED))
        assertFalse(AudioRules.shouldSpeakCue(AudioState.PING))
        assertFalse(AudioRules.shouldPing(AudioState.VOICE))
    }
}
