package space.br3.maps

import android.content.Context
import java.util.Locale

object Prefs {
    const val DEFAULT_SERVER = "https://maps.br3.space"

    private const val NAME = "maps_prefs"
    private const val KEY_SERVER = "server_url"
    private const val KEY_TOKEN = "ash_token"
    private const val KEY_LANG = "lang"

    private fun sp(context: Context) =
        context.getSharedPreferences(NAME, Context.MODE_PRIVATE)

    fun serverUrl(context: Context): String =
        sp(context).getString(KEY_SERVER, DEFAULT_SERVER)?.ifBlank { DEFAULT_SERVER } ?: DEFAULT_SERVER

    fun setServerUrl(context: Context, url: String) {
        sp(context).edit().putString(KEY_SERVER, url).apply()
    }

    fun ashToken(context: Context): String =
        sp(context).getString(KEY_TOKEN, "").orEmpty()

    fun setAshToken(context: Context, token: String) {
        sp(context).edit().putString(KEY_TOKEN, token).apply()
    }

    fun lang(context: Context): String =
        sp(context).getString(KEY_LANG, null) ?: defaultLang()

    fun setLang(context: Context, lang: String) {
        sp(context).edit().putString(KEY_LANG, lang).apply()
    }

    private fun defaultLang(): String =
        if (Locale.getDefault().language.equals("el", ignoreCase = true)) "el-GR" else "en-US"
}
