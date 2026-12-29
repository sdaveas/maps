package space.br3.maps

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Bundle
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.car.app.notification.CarAppExtender
import androidx.core.app.NotificationCompat

class NavigationForegroundService : Service() {
    private var foregroundStarted = false
    private var locationListener: LocationListener? = null
    private var locationProvider: String? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        createChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val title = intent?.getStringExtra(EXTRA_TITLE) ?: "br3 Maps"
        val text = intent?.getStringExtra(EXTRA_TEXT) ?: "Navigation"
        applyNotification(title, text)
        startLocationUpdates()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        removeLocationUpdates()
        try {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        try {
            getSystemService(NotificationManager::class.java).cancel(NOTIFY_ID)
        } catch (_: Exception) {
        }
        foregroundStarted = false
        if (instance === this) instance = null
        super.onDestroy()
    }

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(CHANNEL_ID, "Navigation", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Ongoing navigation guidance"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun applyNotification(title: String, text: String) {
        try {
            val launch = Intent(this, SetupActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            }
            val pending = PendingIntent.getActivity(
                this, 0, launch,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val extender = CarAppExtender.Builder()
                .setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(R.drawable.ic_car_info)
                .setContentIntent(pending)
                .setChannelId(CHANNEL_ID)
                .setImportance(NotificationManager.IMPORTANCE_LOW)
                .build()
            val builder = NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_car_info)
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(pending)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .extend(extender)
            val notification = builder.build()
            if (!foregroundStarted) {
                startForeground(NOTIFY_ID, notification)
                foregroundStarted = true
            } else {
                getSystemService(NotificationManager::class.java).notify(NOTIFY_ID, notification)
            }
        } catch (e: Exception) {
            Log.w(TAG, "notification update failed: ${e.message}")
        }
    }

    private fun startLocationUpdates() {
        if (!LocationHub.hasPermission(this)) {
            stopSelf()
            return
        }
        if (locationListener != null) return
        val lm = getSystemService(LocationManager::class.java)
        val provider = when {
            LocationHub.hasFine(this) && lm.isProviderEnabled(LocationManager.GPS_PROVIDER) -> LocationManager.GPS_PROVIDER
            lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER) -> LocationManager.NETWORK_PROVIDER
            else -> null
        } ?: return
        val listener = object : LocationListener {
            override fun onLocationChanged(location: Location) {
                val fix = Fix(
                    lat = location.latitude,
                    lon = location.longitude,
                    accuracy = if (location.hasAccuracy()) location.accuracy.toDouble() else 1000.0,
                    heading = if (location.hasBearing()) location.bearing.toDouble() else null,
                    speed = if (location.hasSpeed()) location.speed.toDouble() else null,
                    timeMs = location.time,
                )
                LocationHub.emit(fix)
            }
            @Deprecated("Deprecated in Java")
            override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
            override fun onProviderEnabled(provider: String) {}
            override fun onProviderDisabled(provider: String) {}
        }
        try {
            lm.requestLocationUpdates(provider, 1000L, 5f, listener, Looper.getMainLooper())
            locationListener = listener
            locationProvider = provider
        } catch (e: Exception) {
            Log.w(TAG, "location updates failed: ${e.message}")
        }
    }

    private fun removeLocationUpdates() {
        val listener = locationListener ?: return
        locationListener = null
        locationProvider = null
        try {
            val lm = getSystemService(LocationManager::class.java)
            lm.removeUpdates(listener)
        } catch (_: Exception) {
        }
    }

    companion object {
        private const val TAG = "MapsNav"
        const val CHANNEL_ID = "navigation"
        const val NOTIFY_ID = 4201
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_TEXT = "text"
        @Volatile var instance: NavigationForegroundService? = null

        fun start(context: Context, title: String, text: String) {
            if (!LocationHub.hasPermission(context)) return
            val intent = Intent(context, NavigationForegroundService::class.java).apply {
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_TEXT, text)
            }
            try {
                context.startForegroundService(intent)
            } catch (e: Exception) {
                Log.w(TAG, "could not start foreground service: ${e.message}")
            }
        }

        fun update(title: String, text: String) {
            val svc = instance ?: return
            svc.mainExecutor.execute { svc.applyNotification(title, text) }
        }

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, NavigationForegroundService::class.java))
            } catch (_: Exception) {
            }
        }
    }
}
