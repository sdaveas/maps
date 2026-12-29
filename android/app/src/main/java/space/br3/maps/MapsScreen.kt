package space.br3.maps

import android.net.Uri
import androidx.car.app.CarContext
import androidx.car.app.Screen
import androidx.car.app.model.Action
import androidx.car.app.model.ActionStrip
import androidx.car.app.model.CarIcon
import androidx.car.app.model.MessageTemplate
import androidx.car.app.model.Template
import androidx.car.app.navigation.model.MessageInfo
import androidx.car.app.navigation.model.NavigationTemplate
import androidx.core.graphics.drawable.IconCompat

class MapsScreen(
    carContext: CarContext,
    private val surface: CarMapSurface,
) : Screen(carContext) {

    init {
        surface.onChange = { invalidate() }
    }

    override fun onGetTemplate(): Template {
        val builder = NavigationTemplate.Builder()
            .setNavigationInfo(
                MessageInfo.Builder("br3 Maps")
                    .setText(surface.status)
                    .build()
            )
            .setActionStrip(
                ActionStrip.Builder()
                    .addAction(action("Search", R.drawable.ic_car_search) {
                        openMessage("Search", SEARCH_MESSAGE)
                    })
                    .addAction(action("Ask Ash", R.drawable.ic_car_ash) {
                        openMessage("Ask Ash", ASH_MESSAGE)
                    })
                    .addAction(action("Info", R.drawable.ic_car_info) {
                        openMessage("br3 Maps", infoText())
                    })
                    .build()
            )

        builder.setMapActionStrip(if (surface.failed) retryStrip() else mapStrip())
        return builder.build()
    }

    private fun action(title: String, iconRes: Int, onClick: () -> Unit): Action =
        Action.Builder()
            .setTitle(title)
            .setIcon(icon(iconRes))
            .setOnClickListener { onClick() }
            .build()

    private fun icon(iconRes: Int): CarIcon =
        CarIcon.Builder(IconCompat.createWithResource(carContext, iconRes)).build()

    private fun mapStrip(): ActionStrip =
        ActionStrip.Builder()
            .addAction(
                Action.Builder(Action.PAN)
                    .setIcon(icon(R.drawable.ic_car_pan))
                    .build()
            )
            .addAction(
                Action.Builder()
                    .setIcon(icon(R.drawable.ic_car_zoom_in))
                    .setOnClickListener { surface.zoomIn() }
                    .build()
            )
            .addAction(
                Action.Builder()
                    .setIcon(icon(R.drawable.ic_car_zoom_out))
                    .setOnClickListener { surface.zoomOut() }
                    .build()
            )
            .addAction(
                Action.Builder()
                    .setIcon(icon(R.drawable.ic_car_recenter))
                    .setOnClickListener { surface.recenter() }
                    .build()
            )
            .build()

    private fun retryStrip(): ActionStrip =
        ActionStrip.Builder()
            .addAction(
                Action.Builder()
                    .setIcon(icon(R.drawable.ic_car_retry))
                    .setOnClickListener { surface.retry() }
                    .build()
            )
            .build()

    private fun openMessage(title: String, message: String) {
        screenManager.push(MessageScreen(carContext, title, message))
    }

    private fun infoText(): String {
        val server = Prefs.serverUrl(carContext)
        val host = Uri.parse(server).host?.takeIf { it.isNotBlank() } ?: server
        // Host clips MessageTemplate bodies to two lines; keep all required info on those two.
        return "Version ${BuildConfig.VERSION_NAME} · $host · 0 aliases\n" +
            "© OpenStreetMap contributors · Protomaps"
    }

    private companion object {
        const val SEARCH_MESSAGE =
            "Search is coming in a later milestone. This build renders the map only."
        const val ASH_MESSAGE =
            "Ask Ash is coming in a later milestone. Add your Ash token in SetupActivity on the phone."
    }
}

private class MessageScreen(
    carContext: CarContext,
    private val title: String,
    private val message: String,
) : Screen(carContext) {
    override fun onGetTemplate(): Template =
        MessageTemplate.Builder(message)
            .setTitle(title)
            .setHeaderAction(Action.BACK)
            .build()
}
