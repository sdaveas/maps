package space.br3.maps

import java.util.Calendar
import java.util.Locale
import kotlin.math.asin
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.pow
import kotlin.math.round
import kotlin.math.sin
import kotlin.math.sqrt

data class LatLon(val lat: Double, val lon: Double)

object Geo {
    const val MIN_LAT = 34.5
    const val MAX_LAT = 42.0
    const val MIN_LON = 19.0
    const val MAX_LON = 30.0
    private const val EARTH_RADIUS_M = 6371000.0

    fun inCoverage(lat: Double, lon: Double): Boolean =
        lat.isFinite() && lon.isFinite() &&
            lat >= MIN_LAT && lat <= MAX_LAT && lon >= MIN_LON && lon <= MAX_LON

    fun haversineMeters(a: LatLon, b: LatLon): Double {
        val dLat = Math.toRadians(b.lat - a.lat)
        val dLon = Math.toRadians(b.lon - a.lon)
        val s = sin(dLat / 2).pow(2) +
            cos(Math.toRadians(a.lat)) * cos(Math.toRadians(b.lat)) * sin(dLon / 2).pow(2)
        return 2 * EARTH_RADIUS_M * asin(sqrt(s.coerceIn(0.0, 1.0)))
    }

    fun bearingBetween(a: LatLon, b: LatLon): Double {
        val dx = (b.lon - a.lon) * cos((a.lat + b.lat) / 2 * Math.PI / 180)
        return ((Math.atan2(dx, b.lat - a.lat) * 180 / Math.PI + 360) % 360)
    }

    /** Destination point from lat/lon, initial bearing and distance in meters. */
    fun offsetPoint(lat: Double, lon: Double, bearingDeg: Double, distanceMeters: Double): LatLon {
        if (distanceMeters == 0.0) return LatLon(lat, lon)
        val ang = distanceMeters / EARTH_RADIUS_M
        val brng = Math.toRadians(bearingDeg)
        val lat1 = Math.toRadians(lat)
        val lon1 = Math.toRadians(lon)
        val lat2 = asin((sin(lat1) * cos(ang) + cos(lat1) * sin(ang) * cos(brng)).coerceIn(-1.0, 1.0))
        val lon2 = lon1 + atan2(
            sin(brng) * sin(ang) * cos(lat1),
            cos(ang) - sin(lat1) * sin(lat2)
        )
        return LatLon(Math.toDegrees(lat2), Math.toDegrees(lon2))
    }

    /** Position a given distance along a route's cumulative distances. */
    fun pointAlong(coords: List<LatLon>, cum: List<Double>, distance: Double): LatLon {
        if (coords.isEmpty()) return LatLon(0.0, 0.0)
        if (distance <= 0.0 || coords.size == 1) return coords.first()
        val total = cum.lastOrNull() ?: 0.0
        if (distance >= total) return coords.last()
        var seg = 0
        while (seg < coords.size - 2 && cum[seg + 1] < distance) seg++
        val a = coords[seg]
        val b = coords[seg + 1]
        val span = cum[seg + 1] - cum[seg]
        val t = if (span > 0) ((distance - cum[seg]) / span).coerceIn(0.0, 1.0) else 0.0
        return LatLon(a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t)
    }

    /** Valhalla polyline6 decoder. Throws IllegalArgumentException on truncated input. */
    fun decodePolyline6(encoded: String?): List<LatLon> {
        if (encoded.isNullOrEmpty()) return emptyList()
        val coords = ArrayList<LatLon>()
        var index = 0
        var lat = 0L
        var lon = 0L

        fun decodeValue(): Long {
            var result = 0L
            var shift = 0
            while (true) {
                if (index >= encoded.length) throw IllegalArgumentException("Truncated polyline6")
                val byte = encoded[index++].code - 63
                if (byte < 0) throw IllegalArgumentException("Truncated polyline6")
                result = result or ((byte and 0x1f).toLong() shl shift)
                shift += 5
                if (byte < 0x20) break
                if (shift > 63) throw IllegalArgumentException("Truncated polyline6")
            }
            return if ((result and 1L) != 0L) -(result shr 1) - 1 else result shr 1
        }

        while (index < encoded.length) {
            lat += decodeValue()
            lon += decodeValue()
            coords.add(LatLon(lat / 1e6, lon / 1e6))
        }
        return coords
    }

    fun metersPerPixel(lat: Double, zoom: Double): Double =
        156543.03392 * cos(Math.toRadians(lat)) / 2.0.pow(zoom)

    fun coordLabel(lat: Double, lon: Double): String =
        String.format(Locale.US, "%.5f, %.5f", lat, lon)

    fun fmtDistKm(km: Double?): String {
        if (km == null || !km.isFinite()) return ""
        if (km < 1) return "${Math.round(km * 1000)} m"
        if (km < 10) return String.format(Locale.US, "%.1f km", km)
        return "${Math.round(km)} km"
    }

    fun fmtTime(seconds: Double?): String {
        if (seconds == null || !seconds.isFinite()) return ""
        val s = Math.round(seconds)
        if (s < 60) return "$s sec"
        if (s < 3600) return "${Math.round(s / 60.0)} min"
        val h = s / 3600
        val m = Math.round((s % 3600) / 60.0)
        return if (m != 0L) "$h h $m min" else "$h h"
    }

    fun fmtTurnDist(meters: Double?): String {
        if (meters == null || !meters.isFinite()) return ""
        if (meters < 1000) return "${maxOf(0L, Math.round(meters / 10.0) * 10)} m"
        return String.format(Locale.US, "%.1f km", meters / 1000)
    }

    fun fmtClockTime(epochMs: Long): String {
        val cal = Calendar.getInstance().apply { timeInMillis = epochMs }
        return String.format(Locale.US, "%02d:%02d", cal.get(Calendar.HOUR_OF_DAY), cal.get(Calendar.MINUTE))
    }

    fun round1(value: Double): Double = floor(value * 10 + 0.5) / 10.0
}
