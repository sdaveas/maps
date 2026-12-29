package space.br3.maps

import android.content.Intent
import android.content.res.Configuration
import androidx.car.app.Screen
import androidx.car.app.Session

class MapsCarSession : Session() {
    private var mapSurface: CarMapSurface? = null

    override fun onCreateScreen(intent: Intent): Screen {
        val surface = CarMapSurface(this)
        mapSurface = surface
        return MapsScreen(carContext, surface)
    }

    override fun onCarConfigurationChanged(newConfiguration: Configuration) {
        super.onCarConfigurationChanged(newConfiguration)
        mapSurface?.onCarConfigurationChanged()
    }
}
