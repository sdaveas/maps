package space.br3.maps

enum class TravelMode(val costing: String, val label: String, val pitch: Double, val zoom: Double) {
    AUTO("auto", "Car", 45.0, 16.5),
    BICYCLE("bicycle", "Bike", 38.0, 17.0),
    PEDESTRIAN("pedestrian", "Walk", 28.0, 17.5);

    companion object {
        fun fromCosting(value: String?): TravelMode? =
            entries.firstOrNull { it.costing.equals(value?.trim(), ignoreCase = true) }

        fun fromModeChar(value: String?): TravelMode? = when (value?.trim()?.lowercase()?.firstOrNull()) {
            'd' -> AUTO
            'b' -> BICYCLE
            'w' -> PEDESTRIAN
            else -> null
        }
    }
}

data class Maneuver(
    val instruction: String,
    val type: Int?,
    val street: String,
    val verbal: String,
    val exit: Int?,
    val bearingAfter: Double?,
    val along: Double,
    val lengthKm: Double?,
    val time: Double?,
)

data class Route(
    val coords: List<LatLon>,
    val cum: List<Double>,
    val total: Double,
    val maneuvers: List<Maneuver>,
    val summaryKm: Double?,
    val summaryTime: Double?,
    val costing: TravelMode,
) {
    fun summaryText(etaMs: Long? = null): String {
        val d = Geo.fmtDistKm(summaryKm ?: total / 1000.0)
        val t = Geo.fmtTime(summaryTime)
        val base = "${costing.label} · $d" + if (t.isNotEmpty()) " · $t" else ""
        return if (etaMs != null) "$base · ETA ${Geo.fmtClockTime(etaMs)}" else base
    }
}

class RouteException(message: String) : Exception(message)

object RouteRequest {
    fun json(from: LatLon, to: LatLon, mode: TravelMode): String =
        "{\"locations\":[{\"lat\":${from.lat},\"lon\":${from.lon}},{\"lat\":${to.lat},\"lon\":${to.lon}}]," +
            "\"costing\":\"${mode.costing}\",\"directions_options\":{\"units\":\"kilometers\",\"language\":\"en-US\"}}"
}

object RouteParser {
    const val NO_ROUTE = "No route found between these points. Try different start or destination."

    fun errorText(root: Map<String, Any?>): String? {
        val error = root["error"].asStr()?.takeIf { it.isNotBlank() }
        if (error != null) return error
        val errorCode = root["error_code"]
        if (errorCode != null) return "Routing error (${(errorCode as? Number)?.toInt() ?: errorCode})"
        val statusCode = root["status_code"]
        if (statusCode != null) return "Routing error (${(statusCode as? Number)?.toInt() ?: statusCode})"
        return null
    }

    fun httpError(status: Int, body: String?): String {
        if (!body.isNullOrBlank()) {
            try {
                val root = Json.parse(body).asObj()
                if (root != null) errorText(root)?.let { return it }
            } catch (_: Exception) {
            }
        }
        return "Routing failed (HTTP $status)."
    }

    @Throws(RouteException::class)
    fun parseBody(body: String, mode: TravelMode): Route {
        val root = try {
            Json.parse(body).asObj()
        } catch (_: Exception) {
            null
        } ?: throw RouteException("Routing failed. Try again.")
        errorText(root)?.let { throw RouteException(it) }
        try {
            return buildRouteFromTrip(root["trip"], mode)
        } catch (e: RouteException) {
            throw e
        } catch (_: Exception) {
            throw RouteException("Routing failed. Try again.")
        }
    }

    @Throws(RouteException::class)
    fun validateTrip(trip: Any?) {
        val t = trip.asObj()
        val legs = t?.get("legs").asArr()
        if (legs.isNullOrEmpty()) throw RouteException(NO_ROUTE)
        val hasManeuvers = legs.any { leg ->
            (leg.asObj()?.get("maneuvers").asArr()?.isNotEmpty() == true)
        }
        if (!hasManeuvers) throw RouteException(NO_ROUTE)
        val hasShape = legs.any { leg -> !leg.asObj()?.get("shape").asStr().isNullOrEmpty() }
        if (!hasShape) throw RouteException(NO_ROUTE)
    }

    @Throws(RouteException::class)
    fun buildRouteFromTrip(tripAny: Any?, mode: TravelMode): Route {
        validateTrip(tripAny)
        val trip = tripAny.asObj()!!
        val legs = trip["legs"].asArr()!!
        val coords = ArrayList<LatLon>()
        val cum = ArrayList<Double>()
        val maneuvers = ArrayList<Maneuver>()
        var total = 0.0
        var prev: LatLon? = null

        for (legAny in legs) {
            val leg = legAny.asObj() ?: continue
            val legCoords = Geo.decodePolyline6(leg["shape"].asStr())
            val legStartCumCount = if (cum.isNotEmpty()) cum.size - 1 else 0
            val legStartDist = if (cum.isNotEmpty()) cum.last() else 0.0
            legCoords.forEachIndexed { i, c ->
                if (i == 0 && prev != null && Geo.haversineMeters(prev!!, c) < 0.01) return@forEachIndexed
                if (prev != null) total += Geo.haversineMeters(prev!!, c)
                coords.add(c)
                cum.add(total)
                prev = c
            }
            val legManeuvers = leg["maneuvers"].asArr() ?: emptyList()
            for (mAny in legManeuvers) {
                val m = mAny.asObj() ?: continue
                val instruction = m["instruction"].asStr()
                if (instruction.isNullOrEmpty()) continue
                val idx = m["begin_shape_index"].asInt() ?: 0
                val clamped = maxOf(0, minOf(idx, maxOf(0, legCoords.size - 1)))
                var legDist = 0.0
                for (i in 1..clamped) {
                    if (i < legCoords.size) legDist += Geo.haversineMeters(legCoords[i - 1], legCoords[i])
                }
                val streetNames = m["street_names"].asArr()
                    ?.mapNotNull { it.asStr()?.takeIf { s -> s.isNotBlank() } }
                    .orEmpty()
                val onto = Regex("onto\\s+(.+?)\\.?$").find(instruction)?.groupValues?.get(1)?.trim()
                val verbal = nonEmpty(m["verbal_pre_transition_instruction"].asStr())
                    ?: nonEmpty(m["verbal_succinct_transition_instruction"].asStr())
                    ?: instruction
                maneuvers.add(
                    Maneuver(
                        instruction = instruction,
                        type = numberInt(m["type"]),
                        street = streetNames.joinToString(", ").ifEmpty { onto.orEmpty() },
                        verbal = verbal,
                        exit = numberInt(m["roundabout_exit_count"]),
                        bearingAfter = (m["bearing_after"] as? Number)?.toDouble(),
                        along = (if (legStartCumCount != 0) legStartDist else 0.0) + legDist,
                        lengthKm = (m["length"] as? Number)?.toDouble(),
                        time = (m["time"] as? Number)?.toDouble(),
                    )
                )
            }
        }
        if (coords.size < 2) throw RouteException(NO_ROUTE)
        maneuvers.sortBy { it.along }
        val summary = trip["summary"].asObj()
        return Route(
            coords = coords,
            cum = cum,
            total = total,
            maneuvers = maneuvers,
            summaryKm = (summary?.get("length") as? Number)?.toDouble(),
            summaryTime = (summary?.get("time") as? Number)?.toDouble(),
            costing = mode,
        )
    }

    private fun nonEmpty(value: String?): String? = value?.takeIf { it.isNotEmpty() }

    private fun numberInt(value: Any?): Int? = if (value is Number) value.toInt() else null
}
