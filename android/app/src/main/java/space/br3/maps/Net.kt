package space.br3.maps

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

object Net {
    private const val ROUTE_TIMEOUT_MS = 25_000
    private const val TTS_TIMEOUT_MS = 30_000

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

    /** POST raw UTF-8 text to /tts/speak. Returns WAV bytes, or null for a 204 warm response. */
    @Throws(IOException::class)
    fun tts(baseUrl: String, text: String, warm: Boolean): ByteArray? {
        val suffix = if (warm) "?warm=1" else ""
        val conn = open("${baseUrl.trimEnd('/')}/tts/speak$suffix", "POST")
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
