package space.br3.maps

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

object MapStyle {
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 15_000

    /** Blocking network call: run on a background thread. */
    @Throws(IOException::class)
    fun load(baseUrl: String, dark: Boolean): String {
        val base = baseUrl.trimEnd('/')
        val current = fetchText("$base/tiles/current.json")
        val file = JSONObject(current).optString("file")
        if (file.isBlank()) throw IOException("tiles/current.json has no file")
        val styleFile = if (dark) "style-dark.json" else "style.json"
        val style = fetchText("$base/$styleFile")
        return style
            .replace("__ORIGIN__", base)
            .replace("__TILES__", file)
    }

    private fun fetchText(url: String): String {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            connection.useCaches = false
            val code = connection.responseCode
            if (code !in 200..299) throw IOException("HTTP $code from $url")
            return connection.inputStream.bufferedReader().use { it.readText() }
        } finally {
            connection.disconnect()
        }
    }
}
