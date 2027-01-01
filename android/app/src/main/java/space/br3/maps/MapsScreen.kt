package space.br3.maps

import android.net.Uri
import androidx.car.app.CarContext
import androidx.car.app.Screen
import androidx.car.app.model.Action
import androidx.car.app.model.ActionStrip
import androidx.car.app.model.CarIcon
import androidx.car.app.model.CarLocation
import androidx.car.app.model.ItemList
import androidx.car.app.model.ListTemplate
import androidx.car.app.model.MessageTemplate
import androidx.car.app.model.Metadata
import androidx.car.app.model.OnClickListener
import androidx.car.app.model.ParkedOnlyOnClickListener
import androidx.car.app.model.Place as CarPlace
import androidx.car.app.model.PlaceMarker
import androidx.car.app.model.Row
import androidx.car.app.model.Template
import androidx.car.app.navigation.model.MapController
import androidx.car.app.navigation.model.MapWithContentTemplate
import androidx.car.app.navigation.model.MessageInfo
import androidx.car.app.navigation.model.NavigationTemplate
import androidx.core.graphics.drawable.IconCompat

class MapsScreen(
    carContext: CarContext,
    private val surface: CarMapSurface,
    private val controller: NavController,
) : Screen(carContext) {

    init {
        surface.onChange = { invalidate() }
        controller.onChange = { invalidate() }
        controller.onShowMessage = { title, message -> openMessage(title, message) }
        controller.onOpenPlaces = { title, places -> openPlaces(title, places) }
    }

    override fun onGetTemplate(): Template {
        val builder = NavigationTemplate.Builder()
        val info: MessageInfo = when {
            controller.active -> MessageInfo.Builder(controller.activeTitle())
                .setText(withAsh(controller.activeText()))
                .build()
            controller.arrived -> MessageInfo.Builder("Arrived")
                .setText(withAsh(controller.arrivedText()))
                .build()
            controller.isPreview -> MessageInfo.Builder(controller.previewTitle())
                .setText(withAsh(controller.previewText()))
                .build()
            else -> MessageInfo.Builder("br3 Maps")
                .setText(withAsh(if (surface.failed) surface.status else controller.idleInfoText()))
                .build()
        }
        builder.setNavigationInfo(info)
        builder.setActionStrip(templateStrip())
        builder.setMapActionStrip(if (surface.failed) retryStrip() else mapStrip())
        return builder.build()
    }

    private fun withAsh(base: String): String {
        val ash = controller.ashDisplayText() ?: return base
        // Host shows two lines of body text; keep Ash status/reply first so it is never clipped.
        return if (base.isBlank()) ash else "$ash\n$base"
    }

    private fun templateStrip(): ActionStrip {
        val b = ActionStrip.Builder()
        when {
            controller.active -> {
                b.addAction(action("Audio", R.drawable.ic_car_audio) { controller.cycleAudio() })
                b.addAction(action("Stop", R.drawable.ic_car_stop) { controller.stopNavigation() })
                if (controller.micPermissionNeeded) {
                    b.addAction(grantAction())
                } else {
                    b.addAction(askAshAction())
                }
                b.addAction(action("Info", R.drawable.ic_car_info) { openMessage("br3 Maps", infoText()) })
            }
            controller.arrived -> {
                b.addAction(action("Done", R.drawable.ic_car_done) { controller.dismissArrived() })
                if (controller.micPermissionNeeded) {
                    b.addAction(grantAction())
                } else {
                    b.addAction(askAshAction())
                }
                b.addAction(action("Info", R.drawable.ic_car_info) { openMessage("br3 Maps", infoText()) })
            }
            controller.isPreview -> {
                if (controller.permissionNeeded) {
                    b.addAction(grantAction())
                } else {
                    b.addAction(action("Start", R.drawable.ic_car_start) { controller.startGuidance() })
                    if (controller.micPermissionNeeded) b.addAction(grantAction())
                }
                if (!controller.micPermissionNeeded) {
                    b.addAction(askAshAction())
                }
                b.addAction(action("Info", R.drawable.ic_car_info) { openMessage("br3 Maps", infoText()) })
            }
            else -> {
                if (controller.permissionNeeded || controller.micPermissionNeeded) b.addAction(grantAction())
                b.addAction(action("Search", R.drawable.ic_car_search) { controller.onSearchAction() })
                if (!controller.micPermissionNeeded) {
                    b.addAction(askAshAction())
                }
                b.addAction(action("Info", R.drawable.ic_car_info) {
                    openMessage("br3 Maps", infoText())
                })
            }
        }
        return b.build()
    }

    private fun action(title: String, iconRes: Int, onClick: () -> Unit): Action =
        Action.Builder()
            .setTitle(title)
            .setIcon(icon(iconRes))
            .setOnClickListener { onClick() }
            .build()

    private fun askAshAction(): Action {
        val busy = controller.askAsh.busy
        return action(
            if (busy) "Cancel" else "Ask Ash",
            if (busy) R.drawable.ic_car_stop else R.drawable.ic_car_ash,
        ) { controller.onAskAshAction() }
    }

    private fun grantAction(): Action =
        Action.Builder()
            .setTitle("Grant")
            .setIcon(icon(R.drawable.ic_car_permission))
            .setOnClickListener(ParkedOnlyOnClickListener.create(OnClickListener { controller.requestPermissions() }))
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
                    .setOnClickListener { controller.recenter() }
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

    private fun openPlaces(title: String, places: List<Place>) {
        screenManager.push(PlacesScreen(carContext, title, places, controller))
    }

    private fun infoText(): String {
        val server = Prefs.serverUrl(carContext)
        val host = Uri.parse(server).host?.takeIf { it.isNotBlank() } ?: server
        val aliasCount = Prefs.aliases(carContext).size
        val aliasLabel = if (aliasCount == 1) "alias" else "aliases"
        // Host clips MessageTemplate bodies to two lines; keep all required info on those two.
        return "Version ${BuildConfig.VERSION_NAME} · $host · $aliasCount $aliasLabel\n" +
            "© OpenStreetMap contributors · Protomaps"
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

private class PlacesScreen(
    carContext: CarContext,
    private val title: String,
    private val places: List<Place>,
    private val controller: NavController,
) : Screen(carContext) {
    override fun onGetTemplate(): Template {
        val items = ItemList.Builder()
        for ((index, place) in places.withIndex()) {
            val row = Row.Builder()
                .setTitle(shortLabel(place.label, 80))
                .setOnClickListener {
                    controller.choosePlace(place)
                    screenManager.pop()
                }
                .setMetadata(Metadata.Builder().setPlace(carPlace(place, index + 1)).build())
                .build()
            items.addItem(row)
        }
        val list = ListTemplate.Builder()
            .setTitle(title)
            .setSingleList(items.build())
            .setHeaderAction(Action.BACK)
            .build()
        return MapWithContentTemplate.Builder()
            .setContentTemplate(list)
            .setMapController(MapController.Builder().build())
            .build()
    }

    private fun carPlace(place: Place, index: Int): CarPlace {
        // PlaceMarker labels are capped at 3 characters by the Car App API.
        val markerLabel = index.toString().take(3)
        return CarPlace.Builder(CarLocation.create(place.lat, place.lon))
            .setMarker(PlaceMarker.Builder().setLabel(markerLabel).build())
            .build()
    }

    private fun shortLabel(text: String, max: Int): String =
        if (text.length <= max) text else text.take(max - 1).trimEnd() + "…"
}
