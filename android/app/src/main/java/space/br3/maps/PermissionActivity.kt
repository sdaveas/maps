package space.br3.maps

import android.app.Activity
import android.content.pm.PackageManager
import android.os.Bundle

// ponytail: transparent permission trampoline launched via our own PendingIntent; plain
// CarContext.requestPermissions startActivity is BAL-blocked from a bound Car App service on Android 15+.
class PermissionActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val perms = intent.getStringArrayExtra(EXTRA_PERMS) ?: emptyArray()
        if (perms.isEmpty() || perms.all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }) {
            finishWithResult()
            return
        }
        requestPermissions(perms, REQUEST_CODE)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (requestCode == REQUEST_CODE) finishWithResult()
    }

    private fun finishWithResult() {
        val callback = pendingResult
        pendingResult = null
        callback?.invoke()
        finish()
    }

    companion object {
        private const val EXTRA_PERMS = "perms"
        private const val REQUEST_CODE = 4201
        var pendingResult: (() -> Unit)? = null
    }
}
