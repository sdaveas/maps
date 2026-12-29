package space.br3.maps

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper

data class Fix(
    val lat: Double,
    val lon: Double,
    val accuracy: Double,
    val heading: Double? = null,
    val speed: Double? = null,
    val timeMs: Long = System.currentTimeMillis(),
)

object LocationHub {
    const val RECENT_MAX_AGE_MS = 10 * 60 * 1000L
    @Volatile var listener: ((Fix) -> Unit)? = null

    fun hasPermission(context: Context): Boolean =
        context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun hasFine(context: Context): Boolean =
        context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun hasCoarse(context: Context): Boolean =
        context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun emit(fix: Fix) {
        val cb = listener ?: return
        if (Looper.myLooper() == Looper.getMainLooper()) cb(fix)
        else Handler(Looper.getMainLooper()).post { listener?.invoke(fix) }
    }

    fun recentFix(context: Context): Fix? {
        if (!hasPermission(context)) return null
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val now = System.currentTimeMillis()
        var best: Location? = null
        for (provider in listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)) {
            val loc = try {
                lm.getLastKnownLocation(provider)
            } catch (_: Exception) {
                null
            } ?: continue
            val age = now - loc.time
            if (age > RECENT_MAX_AGE_MS || age < -60_000L) continue
            if (!Geo.inCoverage(loc.latitude, loc.longitude)) continue
            if (best == null || loc.time > best.time) best = loc
        }
        return best?.toFix()
    }

    fun lastKnownSummary(context: Context): String {
        if (!hasPermission(context)) return "Location permission: not granted"
        val fine = if (hasFine(context)) "granted" else "denied"
        val coarse = if (hasCoarse(context)) "granted" else "denied"
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val now = System.currentTimeMillis()
        val lines = ArrayList<String>()
        lines.add("Location permission: fine=$fine, coarse=$coarse")
        lines.add("GPS provider: ${if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) "on" else "off"}, network: ${if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) "on" else "off"}")
        for (provider in listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)) {
            val loc = try { lm.getLastKnownLocation(provider) } catch (_: Exception) { null }
            if (loc == null) {
                lines.add("$provider: no last fix")
            } else {
                val ageSec = ((now - loc.time) / 1000).coerceAtLeast(0)
                val inside = Geo.inCoverage(loc.latitude, loc.longitude)
                lines.add("$provider: ${Geo.coordLabel(loc.latitude, loc.longitude)} ±${loc.accuracy.toInt()} m, ${ageSec}s ago${if (inside) "" else " (outside coverage)"}")
            }
        }
        return lines.joinToString("\n")
    }

    /** Request one location fix from GPS/NETWORK, calling back on the main thread. */
    fun requestSingle(context: Context, callback: (Fix?) -> Unit) {
        if (!hasPermission(context)) {
            callback(null)
            return
        }
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val provider = when {
            hasFine(context) && lm.isProviderEnabled(LocationManager.GPS_PROVIDER) -> LocationManager.GPS_PROVIDER
            lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER) -> LocationManager.NETWORK_PROVIDER
            else -> null
        }
        if (provider == null) {
            callback(null)
            return
        }
        val main = Handler(Looper.getMainLooper())
        var done = false
        lateinit var listener: LocationListener
        listener = object : LocationListener {
            override fun onLocationChanged(location: Location) {
                if (done) return
                done = true
                try { lm.removeUpdates(this) } catch (_: Exception) {}
                main.removeCallbacksAndMessages(listener)
                callback(location.toFix())
            }
            @Deprecated("Deprecated in Java")
            override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
            override fun onProviderEnabled(provider: String) {}
            override fun onProviderDisabled(provider: String) {}
        }
        val timeout = Runnable {
            if (done) return@Runnable
            done = true
            try { lm.removeUpdates(listener) } catch (_: Exception) {}
            callback(null)
        }
        main.postDelayed(timeout, 10_000L)
        try {
            lm.requestSingleUpdate(provider, listener, Looper.getMainLooper())
        } catch (_: Exception) {
            if (!done) {
                done = true
                main.removeCallbacksAndMessages(listener)
                main.removeCallbacks(timeout)
                callback(null)
            }
        }
    }

    private fun Location.toFix(): Fix = Fix(
        lat = latitude,
        lon = longitude,
        accuracy = if (hasAccuracy()) accuracy.toDouble() else 1000.0,
        heading = if (hasBearing()) bearing.toDouble() else null,
        speed = if (hasSpeed()) speed.toDouble() else null,
        timeMs = time,
    )
}
