package space.br3.maps

import android.content.Intent
import android.content.res.Configuration
import androidx.car.app.Screen
import androidx.car.app.Session
import androidx.car.app.navigation.NavigationManager
import androidx.car.app.navigation.NavigationManagerCallback
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner

class MapsCarSession : Session() {
    private var mapSurface: CarMapSurface? = null
    private var controller: NavController? = null

    override fun onCreateScreen(intent: Intent): Screen {
        val surface = CarMapSurface(this)
        mapSurface = surface
        val nav = NavController(this, surface)
        controller = nav
        val screen = MapsScreen(carContext, surface, nav)
        val manager = carContext.getCarService(NavigationManager::class.java)
        manager.setNavigationManagerCallback(object : NavigationManagerCallback {
            override fun onStopNavigation() {
                nav.stopNavigation()
            }

            override fun onAutoDriveEnabled() {
                nav.onAutoDriveEnabled()
            }
        })
        lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onDestroy(owner: LifecycleOwner) {
                nav.destroy()
                lifecycle.removeObserver(this)
            }
        })
        // Wait for the root screen to be attached to the host before consuming
        // pending handoffs: pushing PlacesScreen before the host binds drops the list.
        var sessionStarted = false
        screen.lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onResume(owner: LifecycleOwner) {
                if (sessionStarted) return
                sessionStarted = true
                screen.lifecycle.removeObserver(this)
                nav.onSessionStarted(intent)
            }
        })
        return screen
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        controller?.handleCarIntent(intent)
    }

    override fun onCarConfigurationChanged(newConfiguration: Configuration) {
        super.onCarConfigurationChanged(newConfiguration)
        mapSurface?.onCarConfigurationChanged()
    }
}
