package space.br3.maps

import java.net.URLDecoder
import java.net.URLEncoder
import java.util.Locale

data class GeoQuery(
    val lat: Double?,
    val lon: Double?,
    val label: String?,
    val query: String?,
    val mode: TravelMode,
    val autoStart: Boolean,
    val addStop: Boolean = false,
)

data class PendingNav(
    val lat: Double,
    val lon: Double,
    val label: String,
    val mode: TravelMode,
    val autoStart: Boolean,
)

data class ParsedIntent(val query: GeoQuery?, val addStop: Boolean)

object IntentCore {
    const val ACTION_NAVIGATE = "android.intent.action.NAVIGATE"
    const val ACTION_VIEW = "android.intent.action.VIEW"
    const val ACTION_GOOGLE_NAVIGATION = "google.navigation"
    const val ACTION_CAR_NAVIGATE = "androidx.car.app.action.NAVIGATE"

    private val COORD_Q = Regex(
        "^\\s*(-?\\d+(?:\\.\\d+)?)\\s*,\\s*(-?\\d+(?:\\.\\d+)?)\\s*(?:\\((.*)\\))?\\s*$",
        RegexOption.DOT_MATCHES_ALL
    )
    private val COORD_PAIR = Regex("^\\s*(-?\\d+(?:\\.\\d+)?)\\s*,\\s*(-?\\d+(?:\\.\\d+)?)\\s*$")

    fun parse(action: String?, data: String?): ParsedIntent? {
        if (data.isNullOrBlank()) return null
        val scheme = data.substringBefore(':', "").lowercase(Locale.US)
        if (scheme != "geo" && scheme != "google.navigation") return null
        val q = parseUri(data) ?: return null
        return ParsedIntent(q, q.addStop)
    }

    fun isNavigationAction(action: String?, data: String?): Boolean {
        if (data.isNullOrBlank()) return false
        val scheme = data.substringBefore(':', "").lowercase(Locale.US)
        if (scheme != "geo" && scheme != "google.navigation") return false
        return action == ACTION_NAVIGATE || action == ACTION_VIEW ||
            action == ACTION_GOOGLE_NAVIGATION || action == ACTION_CAR_NAVIGATE
    }

    fun parseUri(data: String): GeoQuery? {
        val colon = data.indexOf(':')
        if (colon <= 0) return null
        val scheme = data.substring(0, colon).lowercase(Locale.US)
        val rest = data.substring(colon + 1)
        return when (scheme) {
            "geo" -> parseGeo(rest)
            "google.navigation" -> parseGoogleNavigation(rest)
            else -> null
        }
    }

    private fun parseGeo(rest: String): GeoQuery? {
        val qIndex = rest.indexOf('?')
        val path = if (qIndex >= 0) rest.substring(0, qIndex) else rest
        val params = if (qIndex >= 0) parseParams(rest.substring(qIndex + 1)) else emptyMap()
        val pathCoords = parseCoords(path)
        val qParam = params["q"]?.trim().orEmpty()
        val mode = parseMode(params["mode"])
        val autoStart = parseAutoStart(params["intent"])
        val addStop = isAddStop(params)
        if (addStop) {
            return GeoQuery(null, null, null, null, mode, autoStart, addStop = true)
        }
        if (pathCoords != null) {
            val label = labelFromQ(qParam) ?: qParam.takeIf { it.isNotBlank() }
                ?: Geo.coordLabel(pathCoords.lat, pathCoords.lon)
            return GeoQuery(pathCoords.lat, pathCoords.lon, label, null, mode, autoStart)
        }
        if (qParam.isBlank()) return GeoQuery(null, null, null, null, mode, autoStart)
        val qCoords = parseQCoordinates(qParam)
        if (qCoords != null) {
            val label = qCoords.second ?: Geo.coordLabel(qCoords.first.lat, qCoords.first.lon)
            return GeoQuery(qCoords.first.lat, qCoords.first.lon, label, null, mode, autoStart)
        }
        return GeoQuery(null, null, qParam, qParam, mode, autoStart)
    }

    private fun parseGoogleNavigation(rest: String): GeoQuery? {
        var raw = rest
        if (raw.startsWith("//")) raw = raw.substring(2)
        if (raw.startsWith("?")) raw = raw.substring(1)
        val params = parseParams(raw)
        val mode = parseMode(params["mode"]) ?: TravelMode.AUTO
        val autoStart = parseAutoStart(params["intent"] ?: params["navigate"])
        val addStop = isAddStop(params)
        if (addStop) {
            return GeoQuery(null, null, null, null, mode, autoStart, addStop = true)
        }
        val d = params["d"]?.let { parseCoords(it) }
        val qParam = params["q"]?.trim().orEmpty()
        if (d != null) {
            val label = labelFromQ(qParam) ?: qParam.takeIf { it.isNotBlank() }
                ?: Geo.coordLabel(d.lat, d.lon)
            return GeoQuery(d.lat, d.lon, label, null, mode, autoStart)
        }
        if (qParam.isBlank()) return null
        val qCoords = parseQCoordinates(qParam)
        if (qCoords != null) {
            val label = qCoords.second ?: Geo.coordLabel(qCoords.first.lat, qCoords.first.lon)
            return GeoQuery(qCoords.first.lat, qCoords.first.lon, label, null, mode, autoStart)
        }
        return GeoQuery(null, null, qParam, qParam, mode, autoStart)
    }

    fun parseParams(raw: String): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        if (raw.isBlank()) return out
        for (part in raw.split('&')) {
            if (part.isEmpty()) continue
            val eq = part.indexOf('=')
            val keyRaw = if (eq >= 0) part.substring(0, eq) else part
            val valueRaw = if (eq >= 0) part.substring(eq + 1) else ""
            val key = decode(keyRaw).lowercase(Locale.US)
            val value = decode(valueRaw)
            if (key.isNotEmpty() && key !in out) out[key] = value
        }
        return out
    }

    private fun decode(value: String): String = try {
        URLDecoder.decode(value, "UTF-8")
    } catch (_: Exception) {
        value
    }

    private fun parseCoords(value: String?): LatLon? {
        if (value.isNullOrBlank()) return null
        val m = COORD_PAIR.matchEntire(value.trim()) ?: return null
        val lat = m.groupValues[1].toDoubleOrNull() ?: return null
        val lon = m.groupValues[2].toDoubleOrNull() ?: return null
        if (!lat.isFinite() || !lon.isFinite()) return null
        if (lat == 0.0 && lon == 0.0) return null
        return LatLon(lat, lon)
    }

    /** Parses q=lat,lon or q=lat,lon(label). Returns coordinates and optional label. */
    private fun parseQCoordinates(q: String): Pair<LatLon, String?>? {
        val m = COORD_Q.matchEntire(q.trim()) ?: return null
        val lat = m.groupValues[1].toDoubleOrNull() ?: return null
        val lon = m.groupValues[2].toDoubleOrNull() ?: return null
        if (!lat.isFinite() || !lon.isFinite()) return null
        if (lat == 0.0 && lon == 0.0) return null
        val label = m.groupValues.getOrNull(3)?.trim()?.takeIf { it.isNotEmpty() }
        return LatLon(lat, lon) to label
    }

    private fun labelFromQ(q: String): String? {
        if (q.isBlank()) return null
        val m = COORD_Q.matchEntire(q.trim()) ?: return null
        return m.groupValues.getOrNull(3)?.trim()?.takeIf { it.isNotEmpty() }
    }

    private fun parseMode(value: String?): TravelMode =
        TravelMode.fromModeChar(value) ?: TravelMode.AUTO

    private fun parseAutoStart(intent: String?): Boolean =
        !intent.equals("directions", ignoreCase = true)

    private fun isAddStop(params: Map<String, String>): Boolean {
        val add = params["add_a_stop"]
        if (add != null && add.lowercase(Locale.US) !in setOf("0", "false", "no")) return true
        val intent = params["intent"]?.lowercase(Locale.US)
        return intent == "add_a_stop" || intent == "add_stop"
    }

    fun encodePending(p: PendingNav): String = buildString {
        append('{')
        append("\"lat\":").append(p.lat).append(',')
        append("\"lon\":").append(p.lon).append(',')
        append("\"label\":").append(Json.quote(p.label)).append(',')
        append("\"mode\":").append(Json.quote(p.mode.costing)).append(',')
        append("\"autoStart\":").append(p.autoStart)
        append('}')
    }

    fun decodePending(json: String?): PendingNav? {
        if (json.isNullOrBlank()) return null
        val obj = try {
            Json.parse(json).asObj()
        } catch (_: Exception) {
            null
        } ?: return null
        val lat = obj["lat"].asDouble() ?: return null
        val lon = obj["lon"].asDouble() ?: return null
        if (!lat.isFinite() || !lon.isFinite()) return null
        val label = obj["label"].asStr()?.takeIf { it.isNotBlank() } ?: Geo.coordLabel(lat, lon)
        val mode = TravelMode.fromCosting(obj["mode"].asStr()) ?: TravelMode.AUTO
        val autoStart = obj["autoStart"] as? Boolean ?: true
        return PendingNav(lat, lon, label, mode, autoStart)
    }

    fun urlEncode(value: String): String =
        URLEncoder.encode(value, "UTF-8").replace("+", "%20")
}
