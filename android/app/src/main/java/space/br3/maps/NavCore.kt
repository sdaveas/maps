package space.br3.maps

data class Projection(val dist: Double, val along: Double, val seg: Int, val t: Double)

data class ManeuverSelection(val index: Int, val maneuver: Maneuver?)

data class CueAction(val prefetchText: String?, val speakText: String?)

data class HudState(
    val maneuver: Maneuver?,
    val distanceToTurnM: Double?,
    val remainingM: Double,
    val remainingSeconds: Double?,
    val etaMs: Long?,
    val nextText: String,
    val subtitle: String,
)

object NavCore {
    const val ARRIVAL_METERS = 25.0
    const val OFF_ROUTE_METERS = 50.0
    const val OFF_ROUTE_FIXES = 3
    const val ACCURACY_IGNORE_METERS = 100.0
    const val ACCURACY_OFF_ROUTE_METERS = 50.0
    const val REROUTE_THROTTLE_MS = 15_000L
    const val CUE_DISTANCE_METERS = 100.0
    const val PREFETCH_MIN_METERS = 100.0
    const val PREFETCH_MAX_METERS = 400.0
    const val NAV_OFFSET_RATIO = 0.22
    const val PROGRESS_BACK_METERS = 150.0
    const val PROGRESS_FORWARD_METERS = 1000.0
    const val AUTO_DRIVE_SPEED_MPS = 13.9
    const val AUTO_DRIVE_INTERVAL_MS = 1000L

    fun projectToRoute(
        route: Route,
        lat: Double,
        lon: Double,
        currentDist: Double = 0.0,
        active: Boolean = true,
    ): Projection {
        val coords = route.coords
        if (coords.size < 2) return Projection(Double.POSITIVE_INFINITY, 0.0, 0, 0.0)
        val mLat = 111320.0
        val mLon = mLat * kotlin.math.cos(lat * Math.PI / 180.0)
        val px = lon * mLon
        val py = lat * mLat
        var best: Projection? = null

        fun consider(i: Int) {
            val a = coords[i]
            val b = coords[i + 1]
            val ax = a.lon * mLon
            val ay = a.lat * mLat
            val bx = b.lon * mLon
            val by = b.lat * mLat
            val dx = bx - ax
            val dy = by - ay
            val len2 = dx * dx + dy * dy
            var t = if (len2 != 0.0) ((px - ax) * dx + (py - ay) * dy) / len2 else 0.0
            t = t.coerceIn(0.0, 1.0)
            val cx = ax + t * dx
            val cy = ay + t * dy
            val dist = kotlin.math.hypot(px - cx, py - cy)
            val along = route.cum[i] + t * (route.cum[i + 1] - route.cum[i])
            if (best == null || dist < best!!.dist) best = Projection(dist, along, i, t)
        }

        val windowed = active && currentDist > 0
        if (windowed) {
            val lo = maxOf(0.0, currentDist - PROGRESS_BACK_METERS)
            val hi = currentDist + PROGRESS_FORWARD_METERS
            for (i in 0 until coords.size - 1) {
                if (route.cum[i + 1] < lo || route.cum[i] > hi) continue
                consider(i)
            }
        }
        if (best == null) {
            for (i in 0 until coords.size - 1) consider(i)
        }
        return best ?: Projection(Double.POSITIVE_INFINITY, 0.0, 0, 0.0)
    }

    fun selectManeuver(route: Route, currentDist: Double, previousIndex: Int): ManeuverSelection {
        val maneuvers = route.maneuvers
        if (maneuvers.isEmpty()) return ManeuverSelection(0, null)
        var idx = previousIndex.coerceIn(0, maneuvers.size - 1)
        while (idx + 1 < maneuvers.size && maneuvers[idx + 1].along <= currentDist) idx++
        while (idx < maneuvers.size && maneuvers[idx].along <= currentDist && idx < maneuvers.size - 1) idx++
        return ManeuverSelection(idx, maneuvers[idx])
    }

    fun routeBearingAt(route: Route, seg: Int): Double {
        if (route.coords.size < 2) return 0.0
        val i = seg.coerceIn(0, route.coords.size - 2)
        return Geo.bearingBetween(route.coords[i], route.coords[i + 1])
    }

    fun smoothHeading(next: Double?, current: Double?): Double? {
        if (next == null || !next.isFinite()) return current
        if (current == null || !current.isFinite()) return normalize360(next)
        val diff = ((next - current + 540) % 360) - 180
        return if (Math.abs(diff) > 60) normalize360(next)
        else normalize360(current + diff * 0.35)
    }

    fun normalize360(deg: Double): Double = ((deg % 360) + 360) % 360

    fun navHeadingFor(
        positionHeading: Double?,
        speed: Double?,
        accuracy: Double,
        routeBearing: Double,
        currentHeading: Double?,
    ): Double? {
        val useGps = positionHeading != null && positionHeading.isFinite() && positionHeading >= 0 &&
            accuracy <= ACCURACY_OFF_ROUTE_METERS && (speed == null || !speed.isFinite() || speed >= 0.5)
        return if (useGps) smoothHeading(positionHeading, currentHeading)
        else smoothHeading(routeBearing, currentHeading)
    }

    fun followTarget(lat: Double, lon: Double, headingDeg: Double, zoom: Double, mapHeightPx: Int): LatLon {
        if (mapHeightPx <= 0) return LatLon(lat, lon)
        val offsetMeters = NAV_OFFSET_RATIO * mapHeightPx * Geo.metersPerPixel(lat, zoom)
        return Geo.offsetPoint(lat, lon, headingDeg, offsetMeters)
    }

    fun updateOffRouteCount(count: Int, accuracy: Double, projectionDist: Double): Int = when {
        accuracy > ACCURACY_IGNORE_METERS -> count
        accuracy <= ACCURACY_OFF_ROUTE_METERS -> if (projectionDist > OFF_ROUTE_METERS) count + 1 else 0
        else -> count
    }

    fun shouldReroute(offRouteCount: Int): Boolean = offRouteCount >= OFF_ROUTE_FIXES

    fun rerouteThrottleAllows(nowMs: Long, lastRerouteAtMs: Long): Boolean =
        nowMs - lastRerouteAtMs >= REROUTE_THROTTLE_MS

    fun evaluateCue(
        route: Route,
        maneuverIndex: Int,
        currentDist: Double,
        prefetched: MutableSet<Int>,
        spoken: MutableSet<Int>,
    ): CueAction {
        val m = route.maneuvers.getOrNull(maneuverIndex) ?: return CueAction(null, null)
        if (maneuverIndex in spoken) return CueAction(null, null)
        val ahead = m.along - currentDist
        var prefetchText: String? = null
        var speakText: String? = null
        if (ahead > PREFETCH_MIN_METERS && ahead <= PREFETCH_MAX_METERS && maneuverIndex !in prefetched) {
            prefetched.add(maneuverIndex)
            prefetchText = m.verbal.ifEmpty { m.instruction }
        }
        if (ahead <= CUE_DISTANCE_METERS) {
            spoken.add(maneuverIndex)
            speakText = m.verbal.ifEmpty { m.instruction }
        }
        return CueAction(prefetchText, speakText)
    }

    fun isDestinationManeuver(type: Int?): Boolean = type == 4 || type == 5 || type == 6

    fun hudState(
        route: Route,
        currentDist: Double,
        destLabel: String?,
        nowMs: Long,
        maneuver: Maneuver?,
    ): HudState {
        val remainingM = maxOf(0.0, route.total - currentDist)
        val remainingS = if (route.total > 0 && route.summaryTime != null) {
            route.summaryTime * remainingM / route.total
        } else null
        val etaMs = remainingS?.let { nowMs + Math.round(it * 1000) }
        val distToTurn = maneuver?.let { maxOf(0.0, it.along - currentDist) }
        val nextText = when {
            maneuver == null -> "Continue to your destination"
            isDestinationManeuver(maneuver.type) -> if (!destLabel.isNullOrBlank()) "Arrive: $destLabel" else "Arrive"
            maneuver.instruction.isNotBlank() -> maneuver.instruction
            else -> "Continue to your destination"
        }
        val parts = ArrayList<String>()
        if (etaMs != null) parts.add("ETA ${Geo.fmtClockTime(etaMs)}")
        if (distToTurn != null) Geo.fmtTurnDist(distToTurn).takeIf { it.isNotEmpty() }?.let { parts.add(it) }
        if (remainingS != null) Geo.fmtTime(remainingS).takeIf { it.isNotEmpty() }?.let { parts.add(it) }
        parts.add("${Geo.fmtDistKm(remainingM / 1000.0)} left")
        return HudState(
            maneuver = maneuver,
            distanceToTurnM = distToTurn,
            remainingM = remainingM,
            remainingSeconds = remainingS,
            etaMs = etaMs,
            nextText = nextText,
            subtitle = parts.filter { it.isNotBlank() }.joinToString(" · "),
        )
    }

    fun modeEtaText(mode: TravelMode, etaMs: Long?): String =
        mode.label + if (etaMs != null) " · ETA ${Geo.fmtClockTime(etaMs)}" else ""

    fun notificationText(hud: HudState, modeLabel: String? = null): String {
        val parts = ArrayList<String>()
        if (!modeLabel.isNullOrBlank()) parts.add(modeLabel)
        hud.etaMs?.let { parts.add("ETA ${Geo.fmtClockTime(it)}") }
        if (hud.distanceToTurnM != null) {
            Geo.fmtTurnDist(hud.distanceToTurnM).takeIf { it.isNotEmpty() }?.let { parts.add(it) }
        }
        hud.remainingSeconds?.let { Geo.fmtTime(it).takeIf { s -> s.isNotEmpty() }?.let { parts.add(it) } }
        return parts.joinToString(" · ")
    }

    fun pickRecenterFix(last: Fix?, recent: Fix?): Fix? {
        val candidates = listOf(last, recent)
        return candidates.firstOrNull { it != null && Geo.inCoverage(it.lat, it.lon) }
    }

    fun arrivalReached(lat: Double, lon: Double, destLat: Double, destLon: Double): Boolean =
        Geo.haversineMeters(LatLon(lat, lon), LatLon(destLat, destLon)) <= ARRIVAL_METERS
}
