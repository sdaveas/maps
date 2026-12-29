package space.br3.maps

import android.content.Context
import java.util.Locale

object Prefs {
    const val DEFAULT_SERVER = "https://maps.br3.space"

    private const val NAME = "maps_prefs"
    private const val KEY_SERVER = "server_url"
    private const val KEY_TOKEN = "ash_token"
    private const val KEY_LANG = "lang"
    private const val KEY_PENDING_NAV = "pending_nav"
    private const val KEY_PENDING_NAV_AT = "pending_nav_at"
    private const val KEY_AUDIO_STATE = "nav_audio_state"
    private const val PENDING_TTL_MS = 60 * 60 * 1000L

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

    fun pendingNav(context: Context): PendingNav? {
        val prefs = sp(context)
        val json = prefs.getString(KEY_PENDING_NAV, null) ?: return null
        val savedAt = prefs.getLong(KEY_PENDING_NAV_AT, 0L)
        if (savedAt <= 0L || System.currentTimeMillis() - savedAt > PENDING_TTL_MS) {
            clearPendingNav(context)
            return null
        }
        val pending = IntentCore.decodePending(json)
        if (pending == null) {
            clearPendingNav(context)
            return null
        }
        return pending
    }

    fun savePendingNav(context: Context, pending: PendingNav) {
        sp(context).edit()
            .putString(KEY_PENDING_NAV, IntentCore.encodePending(pending))
            .putLong(KEY_PENDING_NAV_AT, System.currentTimeMillis())
            .apply()
    }

    fun clearPendingNav(context: Context) {
        sp(context).edit().remove(KEY_PENDING_NAV).remove(KEY_PENDING_NAV_AT).apply()
    }

    fun audioState(context: Context): AudioState =
        AudioState.parse(sp(context).getString(KEY_AUDIO_STATE, null))

    fun setAudioState(context: Context, state: AudioState) {
        sp(context).edit().putString(KEY_AUDIO_STATE, state.name).apply()
    }
}
