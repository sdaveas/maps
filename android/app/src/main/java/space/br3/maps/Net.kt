package space.br3.maps

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

data class HttpText(val code: Int, val body: String?)

object Net {
    private const val TAG = "MapsNav"
    private const val ROUTE_TIMEOUT_MS = 25_000
    private const val TTS_TIMEOUT_MS = 30_000
    const val ASH_TIMEOUT_MS = 120_000

    @Throws(RouteException::class)
    fun fetchRoute(baseUrl: String, from: LatLon, to: LatLon, mode: TravelMode): Route {
        val body = RouteRequest.json(from, to, mode)
        val conn = open("${baseUrl.trimEnd('/')}/valhalla/route", "POST")
        try {
            conn.connectTimeout = ROUTE_TIMEOUT_MS
            conn.readTimeout = ROUTE_TIMEOUT_MS
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val text = readBody(conn, code)
            if (code !in 200..299) throw RouteException(RouteParser.httpError(code, text))
            return RouteParser.parseBody(text.orEmpty(), mode)
        } catch (e: RouteException) {
            throw e
        } catch (e: java.net.SocketTimeoutException) {
            throw RouteException("Route request timed out. Try again.")
        } catch (e: Exception) {
            throw RouteException("Routing failed. Try again.")
        } finally {
            conn.disconnect()
        }
    }

    /** Returns the best Nominatim result or throws RouteException("Could not find destination"). */
    @Throws(RouteException::class)
    fun geocode(baseUrl: String, query: String): PendingNav {
        val q = query.trim()
        if (q.isEmpty()) throw RouteException("Could not find destination")
        val url = "${baseUrl.trimEnd('/')}/nominatim/search?q=${IntentCore.urlEncode(q)}&format=jsonv2&limit=1&accept-language=en"
        val conn = try {
            open(url, "GET")
        } catch (e: Exception) {
            throw RouteException("Could not find destination")
        }
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 15_000
            val code = conn.responseCode
            if (code !in 200..299) throw RouteException("Could not find destination")
            val text = conn.inputStream.bufferedReader().use { it.readText() }
            val arr = try {
                Json.parse(text).asArr()
            } catch (_: Exception) {
                null
            } ?: throw RouteException("Could not find destination")
            val first = arr.firstOrNull()?.asObj() ?: throw RouteException("Could not find destination")
            val lat = first["lat"].asDouble()
            val lon = first["lon"].asDouble()
            if (lat == null || lon == null || !lat.isFinite() || !lon.isFinite() ||
                (lat == 0.0 && lon == 0.0) || !Geo.inCoverage(lat, lon)
            ) {
                throw RouteException("Could not find destination")
            }
            val label = first["display_name"].asStr()?.trim()?.takeIf { it.isNotEmpty() }
                ?: first["name"].asStr()?.trim()?.takeIf { it.isNotEmpty() }
                ?: q
            return PendingNav(lat, lon, label, TravelMode.AUTO, true)
        } catch (e: RouteException) {
            throw e
        } catch (_: Exception) {
            throw RouteException("Could not find destination")
        } finally {
            conn.disconnect()
        }
    }

    fun ttsUrl(baseUrl: String, warm: Boolean, lang: String? = null): String {
        val params = ArrayList<String>()
        if (warm) params.add("warm=1")
        if (!lang.isNullOrBlank()) params.add("lang=${IntentCore.urlEncode(lang)}")
        val suffix = if (params.isEmpty()) "" else "?" + params.joinToString("&")
        return "${baseUrl.trimEnd('/')}/tts/speak$suffix"
    }

    /** POST raw UTF-8 text to /tts/speak. Returns WAV bytes, or null for a 204 warm response. */
    @Throws(IOException::class)
    fun tts(baseUrl: String, text: String, warm: Boolean, lang: String? = null): ByteArray? {
        val conn = open(ttsUrl(baseUrl, warm, lang), "POST")
        try {
            conn.connectTimeout = 10_000
            conn.readTimeout = TTS_TIMEOUT_MS
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "text/plain; charset=utf-8")
            val bytes = text.toByteArray(Charsets.UTF_8)
            conn.setFixedLengthStreamingMode(bytes.size)
            conn.outputStream.use { it.write(bytes) }
            val code = conn.responseCode
            if (code == 204) return null
            if (code !in 200..299) throw IOException("tts HTTP $code")
            return conn.inputStream.use { it.readBytes() }
        } finally {
            conn.disconnect()
        }
    }

    /** Searches Nominatim (limit places) and returns only results inside Greece coverage. */
    @Throws(IOException::class)
    fun searchPlaces(baseUrl: String, query: String, limit: Int = 5): List<Place> {
        val q = query.trim()
        if (q.isEmpty()) return emptyList()
        val url = "${baseUrl.trimEnd('/')}/nominatim/search?q=${IntentCore.urlEncode(q)}" +
            "&format=jsonv2&limit=${limit.coerceIn(1, 5)}&accept-language=en"
        val conn = open(url, "GET")
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 15_000
            val code = conn.responseCode
            val text = readBody(conn, code)
            if (code !in 200..299) throw IOException("HTTP $code")
            val arr = try {
                Json.parse(text.orEmpty()).asArr()
            } catch (_: Exception) {
                null
            } ?: throw IOException("Invalid search response")
            val out = ArrayList<Place>()
            for (item in arr) {
                val obj = item.asObj() ?: continue
                val lat = obj["lat"].asDouble() ?: continue
                val lon = obj["lon"].asDouble() ?: continue
                if (!lat.isFinite() || !lon.isFinite() || (lat == 0.0 && lon == 0.0) || !Geo.inCoverage(lat, lon)) continue
                val label = obj["display_name"].asStr()?.trim()?.takeIf { it.isNotEmpty() }
                    ?: obj["name"].asStr()?.trim()?.takeIf { it.isNotEmpty() }
                    ?: q
                out.add(Place(lat, lon, label))
                if (out.size >= limit) break
            }
            return out
        } finally {
            conn.disconnect()
        }
    }

    /** GET /ash/aliases (read-only in M2). Returns validated entries in payload order. */
    @Throws(IOException::class)
    fun fetchAliases(baseUrl: String, token: String): List<AliasEntry> {
        val conn = open("${baseUrl.trimEnd('/')}/ash/aliases", "GET")
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 15_000
            if (token.isNotBlank()) conn.setRequestProperty("Authorization", "Bearer $token")
            val code = conn.responseCode
            val text = readBody(conn, code)
            if (code !in 200..299) throw IOException("HTTP $code")
            return AshCore.decodeAliases(text) ?: throw IOException("Invalid aliases response")
        } finally {
            conn.disconnect()
        }
    }

    /** POST WAV audio to /stt/transcribe (raw audio/wav, optional X-Lang el|en, Bearer token). */
    fun transcribe(baseUrl: String, token: String, wav: ByteArray, lang: String): TranscribeOutcome {
        val conn = try {
            open("${baseUrl.trimEnd('/')}/stt/transcribe", "POST")
        } catch (_: Exception) {
            return TranscribeOutcome.NetworkError("Could not reach speech recognition. Try again.")
        }
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 90_000
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "audio/wav")
            conn.setRequestProperty("X-Lang", lang)
            if (token.isNotBlank()) conn.setRequestProperty("Authorization", "Bearer $token")
            conn.setFixedLengthStreamingMode(wav.size)
            conn.outputStream.use { it.write(wav) }
            val code = conn.responseCode
            val body = readBody(conn, code)
            if (code in 200..299) {
                val parsed = VoiceCore.parseSttResponse(body)
                    ?: return TranscribeOutcome.NetworkError("Invalid speech recognition response.")
                return TranscribeOutcome.Ok(parsed)
            }
            return TranscribeOutcome.HttpError(code, errorText(body, "").takeIf { it.isNotBlank() })
        } catch (_: Exception) {
            return TranscribeOutcome.NetworkError("Could not reach speech recognition. Try again.")
        } finally {
            conn.disconnect()
        }
    }

    /** Small JSON POST helper (SetupActivity Test ping). Returns HTTP code and body text. */
    fun postJson(
        baseUrl: String,
        path: String,
        token: String,
        body: String,
        readTimeoutMs: Int = ASH_TIMEOUT_MS,
    ): HttpText {
        val conn = open("${baseUrl.trimEnd('/')}$path", "POST")
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = readTimeoutMs
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            if (token.isNotBlank()) conn.setRequestProperty("Authorization", "Bearer $token")
            val bytes = body.toByteArray(Charsets.UTF_8)
            conn.setFixedLengthStreamingMode(bytes.size)
            conn.outputStream.use { it.write(bytes) }
            val code = conn.responseCode
            return HttpText(code, readBody(conn, code))
        } finally {
            conn.disconnect()
        }
    }

    /** Extract the server's error text from a JSON error body, if any. */
    fun errorText(body: String?, fallback: String): String {
        if (body.isNullOrBlank()) return fallback
        return try {
            val obj = Json.parse(body).asObj()
            obj?.get("error")?.asStr()?.takeIf { it.isNotBlank() }
                ?: obj?.get("message")?.asStr()?.takeIf { it.isNotBlank() }
                ?: fallback
        } catch (_: Exception) {
            fallback
        }
    }

    private fun open(url: String, method: String): HttpURLConnection {
        val c = URL(url).openConnection() as HttpURLConnection
        c.requestMethod = method
        c.useCaches = false
        c.instanceFollowRedirects = true
        return c
    }

    private fun readBody(conn: HttpURLConnection, code: Int): String? {
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        return try {
            stream?.bufferedReader()?.use { it.readText() }
        } catch (_: Exception) {
            null
        }
    }
}
