package space.br3.maps

import android.content.pm.ApplicationInfo
import androidx.car.app.CarAppService
import androidx.car.app.Session
import androidx.car.app.SessionInfo
import androidx.car.app.validation.HostValidator

class MapsCarAppService : CarAppService() {
    override fun createHostValidator(): HostValidator {
        return if ((applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            HostValidator.ALLOW_ALL_HOSTS_VALIDATOR
        } else {
            HostValidator.Builder(applicationContext)
                .addAllowedHosts(androidx.car.app.R.array.hosts_allowlist_sample)
                .addAllowedHost(AARE_HOST_PACKAGE, AARE_RELEASE_CERT_SHA256)
                .build()
        }
    }

    override fun onCreateSession(sessionInfo: SessionInfo): Session = MapsCarSession()

    companion object {
        const val AARE_HOST_PACKAGE = "net.prototux.aare"
        // AARE 1.6.0 release signing certificate SHA-256 (lowercase hex, no colons).
        const val AARE_RELEASE_CERT_SHA256 =
            "63ef0de1db2c09bb7fb25ce7ea4adc3538af423b885278b59df2889c7f18286f"
    }
}
