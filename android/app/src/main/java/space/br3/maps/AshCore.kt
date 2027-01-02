package space.br3.maps

import java.math.BigDecimal
import java.math.RoundingMode
import java.text.Normalizer
import java.util.Locale

data class Place(val lat: Double, val lon: Double, val label: String)

data class AliasEntry(val alias: String, val lat: Double, val lon: Double, val label: String)

data class PendingSearch(val query: String, val places: List<Place>)

data class AskAshUi(
    val busy: Boolean = false,
    val status: String? = null,
    val reply: String = "",
    val error: String? = null,
    val finalText: String? = null,
)

object PendingCore {
    const val TTL_MS = 60 * 60 * 1000L

    fun isFresh(savedAtMs: Long, nowMs: Long, ttlMs: Long = TTL_MS): Boolean =
        savedAtMs > 0L && nowMs - savedAtMs <= ttlMs

    fun encodePendingAsh(text: String): String = "{\"text\":${Json.quote(text)}}"

    fun decodePendingAsh(json: String?): String? {
        if (json.isNullOrBlank()) return null
        val obj = try {
            Json.parse(json).asObj()
        } catch (_: Exception) {
            null
        } ?: return null
        return obj["text"].asStr()?.takeIf { it.isNotBlank() }
    }

    fun encodePendingSearch(search: PendingSearch): String = buildString {
        append("{\"query\":").append(Json.quote(search.query)).append(",\"places\":[")
        search.places.take(5).forEachIndexed { i, p ->
            if (i > 0) append(',')
            append("{\"lat\":").append(jsonNum(p.lat))
            append(",\"lon\":").append(jsonNum(p.lon))
            append(",\"label\":").append(Json.quote(p.label)).append('}')
        }
        append("]}")
    }

    fun decodePendingSearch(json: String?): PendingSearch? {
        if (json.isNullOrBlank()) return null
        val obj = try {
            Json.parse(json).asObj()
        } catch (_: Exception) {
            null
        } ?: return null
        val query = obj["query"].asStr()?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val arr = obj["places"].asArr() ?: return null
        val places = ArrayList<Place>()
        for (item in arr) {
            val p = placeFromObj(item.asObj()) ?: continue
            places.add(p)
            if (places.size >= 5) break
        }
        if (places.isEmpty()) return null
        return PendingSearch(query, places)
    }

    fun placeFromObj(obj: Map<String, Any?>?): Place? {
        if (obj == null) return null
        val lat = (obj["lat"] ?: obj["latitude"]).asDouble() ?: return null
        val lon = (obj["lon"] ?: obj["longitude"] ?: obj["lng"]).asDouble() ?: return null
        if (!lat.isFinite() || !lon.isFinite() || !Geo.inCoverage(lat, lon)) return null
        val label = (obj["label"].asStr() ?: obj["display_name"].asStr() ?: obj["name"].asStr())
            ?.trim()?.takeIf { it.isNotEmpty() } ?: Geo.coordLabel(lat, lon)
        return Place(lat, lon, label)
    }

    fun encodePlaceObj(p: Place): String =
        "{\"lat\":${jsonNum(p.lat)},\"lon\":${jsonNum(p.lon)},\"label\":${Json.quote(p.label)}}"

    internal fun jsonNum(v: Double): String {
        if (!v.isFinite()) return "0"
        val s = BigDecimal(v).setScale(6, RoundingMode.HALF_UP).stripTrailingZeros().toPlainString()
        return if (s == "-0") "0" else s
    }
}

object AshCore {
    const val APP_ID = "maps.br3.space"
    const val MAX_CONTEXT_CHARS = 15_000

    /** Same folding as PWA aliasFold, plus whitespace collapsing: NFD, strip accents, lowercase, final sigma -> sigma, collapse spaces. */
    fun aliasFold(value: String): String {
        val decomposed = Normalizer.normalize(value, Normalizer.Form.NFD)
        val stripped = StringBuilder(decomposed.length)
        for (ch in decomposed) {
            if (ch.code !in 0x0300..0x036F) stripped.append(ch)
        }
        return stripped.toString()
            .lowercase(Locale.ROOT)
            .replace('ς', 'σ')
            .trim()
            .replace(Regex("\\s+"), " ")
    }

    fun decodeAliases(json: String?): List<AliasEntry>? {
        if (json.isNullOrBlank()) return null
        val root = try {
            Json.parse(json).asObj()
        } catch (_: Exception) {
            null
        } ?: return null
        val map = root["aliases"].asObj() ?: return null
        val out = ArrayList<AliasEntry>()
        for ((alias, raw) in map) {
            val key = alias.trim()
            if (key.isEmpty()) continue
            val obj = raw.asObj() ?: continue
            val lat = obj["lat"].asDouble() ?: continue
            val lon = obj["lon"].asDouble() ?: continue
            if (!lat.isFinite() || !lon.isFinite()) continue
            val label = obj["label"].asStr()?.trim()?.takeIf { it.isNotEmpty() } ?: key
            out.add(AliasEntry(key, lat, lon, label))
        }
        return out
    }

    fun encodeAliases(entries: List<AliasEntry>): String = buildString {
        append("{\"aliases\":{")
        var first = true
        val seen = HashSet<String>()
        for (e in entries) {
            if (e.alias.isBlank() || !seen.add(e.alias)) continue
            if (!first) append(',')
            first = false
            append(Json.quote(e.alias)).append(":{\"lat\":")
                .append(PendingCore.jsonNum(e.lat))
                .append(",\"lon\":").append(PendingCore.jsonNum(e.lon))
                .append(",\"label\":").append(Json.quote(e.label)).append('}')
        }
        append("}}")
    }

    fun buildContext(
        fix: LatLon?,
        aliases: List<AliasEntry>,
        mode: TravelMode,
        lang: String,
        dest: PendingNav?,
        routeActive: Boolean,
        navigating: Boolean,
        theme: String,
        userText: String,
        maxChars: Int = MAX_CONTEXT_CHARS,
    ): String {
        val foldedText = aliasFold(userText)
        val priority = ArrayList<AliasEntry>()
        val rest = ArrayList<AliasEntry>()
        for (a in aliases) {
            val folded = aliasFold(a.alias)
            if (folded.isNotEmpty() && foldedText.contains(folded)) priority.add(a) else rest.add(a)
        }
        val ordered = priority + rest
        val selected = ArrayList<AliasEntry>()
        for (a in ordered) {
            val candidate = serializeContext(fix, selected + a, mode, lang, dest, routeActive, navigating, theme)
            if (candidate.length <= maxChars) selected.add(a) else break
        }
        return serializeContext(fix, selected, mode, lang, dest, routeActive, navigating, theme)
    }

    private fun serializeContext(
        fix: LatLon?,
        aliases: List<AliasEntry>,
        mode: TravelMode,
        lang: String,
        dest: PendingNav?,
        routeActive: Boolean,
        navigating: Boolean,
        theme: String,
    ): String = buildString {
        append('{')
        var first = true
        fun field(name: String, value: String) {
            if (!first) append(',')
            first = false
            append(Json.quote(name)).append(':').append(value)
        }
        if (fix != null && fix.lat.isFinite() && fix.lon.isFinite()) {
            field("lat", PendingCore.jsonNum(fix.lat))
            field("lon", PendingCore.jsonNum(fix.lon))
        }
        if (aliases.isNotEmpty()) {
            field("aliases", encodeAliases(aliases).removePrefix("{\"aliases\":").removeSuffix("}"))
        }
        field("mode", Json.quote(mode.costing))
        field("lang", Json.quote(lang))
        if (dest != null) {
            field(
                "dest",
                "{\"lat\":${PendingCore.jsonNum(dest.lat)},\"lon\":${PendingCore.jsonNum(dest.lon)},\"label\":${Json.quote(dest.label)}}"
            )
        } else {
            field("dest", "null")
        }
        field("routeActive", routeActive.toString())
        field("navigating", navigating.toString())
        field("theme", Json.quote(theme))
        append('}')
    }

    const val MAX_RETRY_PRIOR_CHARS = 4000
    const val ENGLISH_REPLY = "Reply in English."
    const val BRIEF_REPLY = "Answer in one short sentence."

    /** Prompt wrapper for Android Auto Ask Ash requests (PWA is unchanged). */
    fun buildAaPrompt(text: String): String =
        "${text.trim()}\n\n$ENGLISH_REPLY\n$BRIEF_REPLY"

    /** Prepend a cancelled in-flight request so a corrected command keeps its context. */
    fun withPriorRequest(prior: String?, next: String): String {
        val cleanNext = next.trim()
        val cleanPrior = prior?.trim().orEmpty()
        if (cleanPrior.isEmpty()) return cleanNext
        val kept = if (cleanPrior.length > MAX_RETRY_PRIOR_CHARS) {
            cleanPrior.take(MAX_RETRY_PRIOR_CHARS)
        } else {
            cleanPrior
        }
        return "Previous request (cancelled):\n$kept\n\nNew request (may correct or add to it):\n$cleanNext"
    }

    fun buildCommandBody(sessionId: String, text: String, contextJson: String): String = buildString {
        append("{\"appId\":").append(Json.quote(APP_ID))
        append(",\"sessionId\":").append(Json.quote(sessionId))
        append(",\"input\":{\"type\":\"text\",\"text\":").append(Json.quote(text)).append('}')
        append(",\"context\":").append(contextJson)
        append(",\"output\":[\"text\",\"audio\"],\"stream\":true}")
    }

    fun buildPingBody(sessionId: String): String = buildString {
        append("{\"appId\":").append(Json.quote(APP_ID))
        append(",\"sessionId\":").append(Json.quote(sessionId))
        append(",\"input\":{\"type\":\"text\",\"text\":\"ping\"}")
        append(",\"context\":{},\"output\":[\"text\",\"audio\"],\"stream\":false}")
    }
}

sealed class AshEvent {
    data class Status(val text: String) : AshEvent()
    data class Delta(val text: String) : AshEvent()
    data class Result(val text: String, val actions: List<AshAction>) : AshEvent()
    data class Error(val message: String) : AshEvent()
}

sealed class AshAction {
    data class Navigate(val destination: Place, val mode: TravelMode?, val start: Place?) : AshAction()
    data class ShowPlaces(val places: List<Place>) : AshAction()
    data class SetMode(val mode: TravelMode) : AshAction()
}

object AshActions {
    fun parse(raw: Any?): List<AshAction> {
        val arr = raw.asArr() ?: return emptyList()
        val out = ArrayList<AshAction>()
        for (item in arr) {
            val obj = item.asObj() ?: continue
            when (obj["type"].asStr()?.trim()?.lowercase(Locale.ROOT)) {
                "navigate" -> {
                    val dest = parsePlace(obj["destination"]) ?: continue
                    val mode = TravelMode.fromCosting(obj["mode"].asStr())
                    val start = parsePlace(obj["start"])
                    out.add(AshAction.Navigate(dest, mode, start))
                }
                "show_places" -> {
                    val rawPlaces = obj["places"].asArr() ?: continue
                    val places = rawPlaces.mapNotNull { parsePlace(it) }
                    if (places.isNotEmpty()) out.add(AshAction.ShowPlaces(places))
                }
                "set_mode" -> {
                    val mode = TravelMode.fromCosting(obj["mode"].asStr()) ?: continue
                    out.add(AshAction.SetMode(mode))
                }
            }
        }
        return out
    }

    fun parsePlace(raw: Any?): Place? = PendingCore.placeFromObj(raw.asObj())
}

class AshNdjsonParser {
    private val buf = StringBuilder()

    fun feed(chunk: String, onEvent: (AshEvent) -> Unit) {
        if (chunk.isEmpty()) return
        buf.append(chunk)
        var idx = buf.indexOf("\n")
        while (idx >= 0) {
            val line = buf.substring(0, idx)
            buf.delete(0, idx + 1)
            handleLine(line, onEvent)
            idx = buf.indexOf("\n")
        }
    }

    fun flush(onEvent: (AshEvent) -> Unit) {
        if (buf.isEmpty()) return
        val line = buf.toString()
        buf.setLength(0)
        handleLine(line, onEvent)
    }

    private fun handleLine(line: String, onEvent: (AshEvent) -> Unit) {
        val trimmed = line.trim()
        if (trimmed.isEmpty()) return
        val obj = try {
            Json.parse(trimmed).asObj()
        } catch (_: Exception) {
            null
        } ?: return
        when (obj["type"].asStr()) {
            "status" -> onEvent(AshEvent.Status(obj["text"].asStr() ?: ""))
            "delta" -> {
                val text = obj["text"].asStr() ?: return
                if (text.isNotEmpty()) onEvent(AshEvent.Delta(text))
            }
            "result" -> onEvent(
                AshEvent.Result(
                    text = obj["text"].asStr() ?: "",
                    actions = AshActions.parse(obj["actions"])
                )
            )
            "error" -> onEvent(
                AshEvent.Error(
                    obj["message"].asStr() ?: obj["text"].asStr() ?: obj["error"].asStr() ?: "failed"
                )
            )
            null -> {
                // Non-NDJSON error body such as {"error":"unauthorized"}.
                val err = obj["error"].asStr()?.takeIf { it.isNotBlank() }
                    ?: obj["message"].asStr()?.takeIf { it.isNotBlank() }
                if (err != null) onEvent(AshEvent.Error(err))
            }
        }
    }
}

object RecentsCore {
    const val MAX = 10

    private fun coordKey(p: Place): String =
        String.format(Locale.US, "%.5f,%.5f", p.lat, p.lon)

    fun add(existing: List<Place>, place: Place, max: Int = MAX): List<Place> {
        if (!place.lat.isFinite() || !place.lon.isFinite()) return existing
        val key = coordKey(place)
        val out = ArrayList<Place>(minOf(max, existing.size + 1))
        out.add(place)
        for (p in existing) {
            if (out.size >= max) break
            if (coordKey(p) == key) continue
            out.add(p)
        }
        return out
    }

    fun encode(list: List<Place>): String = buildString {
        append('[')
        list.take(MAX).forEachIndexed { i, p ->
            if (i > 0) append(',')
            append(PendingCore.encodePlaceObj(p))
        }
        append(']')
    }

    fun decode(json: String?): List<Place> {
        if (json.isNullOrBlank()) return emptyList()
        val arr = try {
            Json.parse(json).asArr()
        } catch (_: Exception) {
            null
        } ?: return emptyList()
        val out = ArrayList<Place>()
        for (item in arr) {
            val p = PendingCore.placeFromObj(item.asObj()) ?: continue
            out.add(p)
            if (out.size >= MAX) break
        }
        return out
    }
}
