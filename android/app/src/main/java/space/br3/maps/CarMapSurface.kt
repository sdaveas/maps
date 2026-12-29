package space.br3.maps

import android.app.Presentation
import android.graphics.Color
import android.graphics.PointF
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.TextView
import androidx.car.app.AppManager
import androidx.car.app.CarContext
import androidx.car.app.SurfaceCallback
import androidx.car.app.SurfaceContainer
import androidx.car.app.Session
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import org.maplibre.android.MapLibre
import org.maplibre.android.camera.CameraUpdateFactory
import org.maplibre.android.geometry.LatLng
import org.maplibre.android.geometry.LatLngBounds
import org.maplibre.android.maps.MapLibreMap
import org.maplibre.android.maps.MapView
import org.maplibre.android.maps.Style
import java.util.concurrent.Executors
import kotlin.math.ln
import kotlin.math.pow

class CarMapSurface(private val session: Session) : SurfaceCallback, DefaultLifecycleObserver {
    private val carContext: CarContext
        get() = session.carContext

    var status: String = "Loading map…"
        private set
    var failed: Boolean = false
        private set
    var onChange: (() -> Unit)? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadExecutor()
    private var generation = 0
    private var closed = false
    private var surfaceContainer: SurfaceContainer? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var presentation: Presentation? = null
    private var mapView: MapView? = null
    private var map: MapLibreMap? = null
    private var mapStarted = false
    private var mapResumed = false
    private var visibleArea = Rect()

    init {
        session.lifecycle.addObserver(this)
    }

    override fun onCreate(owner: LifecycleOwner) {
        try {
            MapLibre.getInstance(carContext.applicationContext)
            carContext.getCarService(AppManager::class.java).setSurfaceCallback(this)
        } catch (e: Exception) {
            fail("Map surface unavailable: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    override fun onStart(owner: LifecycleOwner) {
        mapStarted = true
        mapView?.onStart()
    }

    override fun onResume(owner: LifecycleOwner) {
        mapResumed = true
        mapView?.onResume()
    }

    override fun onPause(owner: LifecycleOwner) {
        if (!mapResumed) return
        mapResumed = false
        mapView?.onPause()
    }

    override fun onStop(owner: LifecycleOwner) {
        if (!mapStarted) return
        mapStarted = false
        mapView?.onStop()
    }

    override fun onDestroy(owner: LifecycleOwner) {
        closed = true
        teardownMap()
        try {
            carContext.getCarService(AppManager::class.java).setSurfaceCallback(null)
        } catch (_: Exception) {
        }
        try {
            session.lifecycle.removeObserver(this)
        } catch (_: Exception) {
        }
        executor.shutdownNow()
        releaseSurface()
    }

    override fun onSurfaceAvailable(surfaceContainer: SurfaceContainer) {
        if (closed) return
        teardownMap()
        this.surfaceContainer = surfaceContainer
        createMap(surfaceContainer)
    }

    override fun onSurfaceDestroyed(surfaceContainer: SurfaceContainer) {
        teardownMap()
        if (surfaceContainer.surface === this.surfaceContainer?.surface) {
            releaseSurface()
        }
    }

    override fun onVisibleAreaChanged(visibleArea: Rect) {
        if (visibleArea.isEmpty) return
        this.visibleArea = Rect(visibleArea)
        applyVisibleAreaPadding()
    }

    override fun onStableAreaChanged(stableArea: Rect) {
        // Not needed in M0.
    }

    override fun onScroll(distanceX: Float, distanceY: Float) {
        // Car App reports finger travel; MapLibre scrollBy moves the camera, so negate it.
        map?.scrollBy(-distanceX, -distanceY)
    }

    override fun onScale(focusX: Float, focusY: Float, scaleFactor: Float) {
        val currentMap = map ?: return
        if (!scaleFactor.isFinite() || scaleFactor <= 0f || scaleFactor == 1f) return
        val delta = ln(scaleFactor.toDouble()) / ln(2.0)
        if (focusX < 0f || focusY < 0f) {
            currentMap.moveCamera(CameraUpdateFactory.zoomBy(delta))
            return
        }
        // zoomBy(delta, point) did not keep the focal point fixed, so adjust the target ourselves.
        val current = currentMap.cameraPosition
        val target = current.target ?: return
        val projection = currentMap.projection
        val scale = 2.0.pow(delta)
        val anchor = projection.toScreenLocation(target)
        val keep = PointF(
            focusX + ((anchor.x - focusX) / scale).toFloat(),
            focusY + ((anchor.y - focusY) / scale).toFloat(),
        )
        val newTarget = projection.fromScreenLocation(keep)
        currentMap.moveCamera(CameraUpdateFactory.newLatLngZoom(newTarget, current.zoom + delta))
    }

    override fun onFling(velocityX: Float, velocityY: Float) {
        // Flings are ignored; touch pan/zoom and the map action strip cover M0.
    }

    fun zoomIn() {
        map?.moveCamera(CameraUpdateFactory.zoomIn())
    }

    fun zoomOut() {
        map?.moveCamera(CameraUpdateFactory.zoomOut())
    }

    fun recenter() {
        map?.moveCamera(CameraUpdateFactory.newLatLngZoom(ATHENS, INITIAL_ZOOM))
    }

    fun retry() {
        if (closed) return
        val container = surfaceContainer
        if (container != null && (mapView == null || map == null)) {
            teardownMap()
            createMap(container)
        } else if (map != null) {
            loadStyle()
        } else {
            setState("Map surface is not ready yet", true)
        }
    }

    fun onCarConfigurationChanged() {
        if (closed) return
        if (map != null) loadStyle()
    }

    private fun createMap(container: SurfaceContainer) {
        if (container.width <= 0 || container.height <= 0) {
            fail("Map surface has no size")
            return
        }
        setState("Loading map…", false)
        val surface = container.surface
        if (surface == null) {
            fail("Map surface is unavailable")
            return
        }
        try {
            if (!MapLibre.hasInstance()) {
                MapLibre.getInstance(carContext.applicationContext)
            }
            val display = carContext.getSystemService(DisplayManager::class.java)
                ?.createVirtualDisplay(
                    "br3-maps",
                    container.width,
                    container.height,
                    container.dpi,
                    surface,
                    0
                ) ?: run {
                    fail("Could not create map display")
                    return
                }
            virtualDisplay = display
            val dialog = Presentation(carContext, display.display)
            presentation = dialog

            val viewContext = dialog.context
            val view = MapView(viewContext)
            mapView = view
            view.onCreate(null)

            val root = FrameLayout(viewContext)
            root.addView(
                view,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                )
            )

            val density = viewContext.resources.displayMetrics.density
            val pad = (6 * density).toInt()
            val attribution = TextView(viewContext).apply {
                text = "© OpenStreetMap contributors · Protomaps"
                textSize = 10f
                setTextColor(Color.WHITE)
                setBackgroundColor(Color.argb(140, 0, 0, 0))
                setPadding(pad, pad / 2, pad, pad / 2)
            }
            root.addView(
                attribution,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    Gravity.BOTTOM or Gravity.START
                ).apply {
                    leftMargin = (8 * density).toInt()
                    bottomMargin = (8 * density).toInt()
                }
            )

            dialog.setContentView(root)
            dialog.show()

            mapStarted = false
            mapResumed = false
            val state = session.lifecycle.currentState
            if (state.isAtLeast(Lifecycle.State.STARTED)) {
                mapStarted = true
                view.onStart()
            }
            if (state.isAtLeast(Lifecycle.State.RESUMED)) {
                mapResumed = true
                view.onResume()
            }

            view.getMapAsync { readyMap -> onMapReady(view, readyMap) }
        } catch (e: Exception) {
            fail("Map surface failed: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    private fun onMapReady(view: MapView, readyMap: MapLibreMap) {
        if (closed || mapView !== view) return
        map = readyMap
        readyMap.uiSettings.apply {
            isCompassEnabled = false
            isAttributionEnabled = false
            isLogoEnabled = false
        }
        readyMap.setLatLngBoundsForCameraTarget(CAMERA_MAX_BOUNDS)
        applyVisibleAreaPadding()
        readyMap.moveCamera(CameraUpdateFactory.newLatLngZoom(ATHENS, INITIAL_ZOOM))
        loadStyle()
    }

    private fun loadStyle() {
        if (map == null) return
        val baseUrl = Prefs.serverUrl(carContext)
        val dark = carContext.isDarkMode
        val gen = ++generation
        setState("Loading map…", false)
        executor.execute {
            var json: String? = null
            var error: String? = null
            try {
                json = MapStyle.load(baseUrl, dark)
            } catch (e: Exception) {
                error = e.message ?: e.javaClass.simpleName
            }
            mainHandler.post {
                if (closed || gen != generation || mapView == null) return@post
                val targetMap = map ?: return@post
                val body = json
                if (body == null) {
                    setState("Could not load map: ${error ?: "unknown error"}", true)
                    return@post
                }
                try {
                    targetMap.setStyle(Style.Builder().fromJson(body)) { _ ->
                        if (!closed && gen == generation) {
                            setState("Map ready", false)
                        }
                    }
                } catch (e: Exception) {
                    setState("Could not load map: ${e.message ?: e.javaClass.simpleName}", true)
                }
            }
        }
    }

    private fun applyVisibleAreaPadding() {
        val currentMap = map ?: return
        val container = surfaceContainer ?: return
        val area = visibleArea
        if (area.isEmpty) {
            currentMap.setPadding(0, 0, 0, 0)
            return
        }
        val left = area.left.coerceAtLeast(0)
        val top = area.top.coerceAtLeast(0)
        val right = (container.width - area.right).coerceAtLeast(0)
        val bottom = (container.height - area.bottom).coerceAtLeast(0)
        currentMap.setPadding(left, top, right, bottom)
    }

    private fun teardownMap() {
        generation++
        val view = mapView
        mapView = null
        map = null
        if (view != null) {
            try {
                if (mapResumed) view.onPause()
                if (mapStarted) view.onStop()
                view.onDestroy()
            } catch (_: Exception) {
            }
        }
        mapResumed = false
        mapStarted = false
        val dialog = presentation
        presentation = null
        if (dialog != null) {
            try {
                dialog.dismiss()
            } catch (_: Exception) {
            }
        }
        val display = virtualDisplay
        virtualDisplay = null
        if (display != null) {
            try {
                display.release()
            } catch (_: Exception) {
            }
        }
    }

    private fun releaseSurface() {
        val container = surfaceContainer ?: return
        surfaceContainer = null
        try {
            container.surface?.release()
        } catch (_: Exception) {
        }
    }

    private fun setState(text: String, isFailed: Boolean) {
        status = text
        failed = isFailed
        onChange?.invoke()
    }

    private fun fail(message: String) {
        setState(message, true)
        teardownMap()
    }

    private companion object {
        val ATHENS = LatLng(37.9838, 23.7275)
        const val INITIAL_ZOOM = 11.0

        // Camera pan limit only. Validation/coverage checks use the narrower PWA BBOX in M1.
        val CAMERA_MAX_BOUNDS: LatLngBounds = LatLngBounds.from(
            44.0, // north
            32.0, // east
            32.5, // south
            17.0  // west
        )
    }
}
