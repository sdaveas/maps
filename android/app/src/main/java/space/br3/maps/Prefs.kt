package space.br3.maps

import android.content.Context
import java.util.Locale
import java.util.UUID

object Prefs {
    const val DEFAULT_SERVER = "https://maps.br3.space"

    private const val NAME = "maps_prefs"
    private const val KEY_SERVER = "server_url"
    private const val KEY_TOKEN = "ash_token"
    private const val KEY_LANG = "lang"
    private const val KEY_ASH_SESSION = "ash_session_id"
    private const val KEY_PENDING_NAV = "pending_nav"
    private const val KEY_PENDING_NAV_AT = "pending_nav_at"
    private const val KEY_PENDING_ASH = "pending_ash"
    private const val KEY_PENDING_ASH_AT = "pending_ash_at"
    private const val KEY_PENDING_SEARCH = "pending_search"
    private const val KEY_PENDING_SEARCH_AT = "pending_search_at"
    private const val KEY_RECENTS = "recent_places"
    private const val KEY_ALIASES = "aliases_json"
    private const val KEY_AUDIO_STATE = "nav_audio_state"
    private const val KEY_AA_LOG = "aa_log"
    private const val PENDING_TTL_MS = PendingCore.TTL_MS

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

    fun ashSessionId(context: Context): String {
        val prefs = sp(context)
        val existing = prefs.getString(KEY_ASH_SESSION, null)?.takeIf { it.isNotBlank() }
        if (existing != null) return existing
        val created = UUID.randomUUID().toString()
        prefs.edit().putString(KEY_ASH_SESSION, created).apply()
        return created
    }

    // ---------- pending destination (M1) ----------
    fun pendingNav(context: Context): PendingNav? {
        val prefs = sp(context)
        val json = prefs.getString(KEY_PENDING_NAV, null) ?: return null
        val savedAt = prefs.getLong(KEY_PENDING_NAV_AT, 0L)
        if (!PendingCore.isFresh(savedAt, System.currentTimeMillis(), PENDING_TTL_MS)) {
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

    // ---------- pending Ask Ash message (M2) ----------
    fun pendingAsh(context: Context): String? {
        val prefs = sp(context)
        val json = prefs.getString(KEY_PENDING_ASH, null) ?: return null
        val savedAt = prefs.getLong(KEY_PENDING_ASH_AT, 0L)
        if (!PendingCore.isFresh(savedAt, System.currentTimeMillis(), PENDING_TTL_MS)) {
            clearPendingAsh(context)
            return null
        }
        val text = PendingCore.decodePendingAsh(json)
        if (text == null) {
            clearPendingAsh(context)
            return null
        }
        return text
    }

    fun savePendingAsh(context: Context, text: String) {
        sp(context).edit()
            .putString(KEY_PENDING_ASH, PendingCore.encodePendingAsh(text))
            .putLong(KEY_PENDING_ASH_AT, System.currentTimeMillis())
            .apply()
    }

    fun clearPendingAsh(context: Context) {
        sp(context).edit().remove(KEY_PENDING_ASH).remove(KEY_PENDING_ASH_AT).apply()
    }

    fun takePendingAsh(context: Context): String? {
        val value = pendingAsh(context)
        clearPendingAsh(context)
        return value
    }

    // ---------- pending phone search (M2) ----------
    fun pendingSearch(context: Context): PendingSearch? {
        val prefs = sp(context)
        val json = prefs.getString(KEY_PENDING_SEARCH, null) ?: return null
        val savedAt = prefs.getLong(KEY_PENDING_SEARCH_AT, 0L)
        if (!PendingCore.isFresh(savedAt, System.currentTimeMillis(), PENDING_TTL_MS)) {
            clearPendingSearch(context)
            return null
        }
        val search = PendingCore.decodePendingSearch(json)
        if (search == null) {
            clearPendingSearch(context)
            return null
        }
        return search
    }

    fun savePendingSearch(context: Context, search: PendingSearch) {
        sp(context).edit()
            .putString(KEY_PENDING_SEARCH, PendingCore.encodePendingSearch(search))
            .putLong(KEY_PENDING_SEARCH_AT, System.currentTimeMillis())
            .apply()
    }

    fun clearPendingSearch(context: Context) {
        sp(context).edit().remove(KEY_PENDING_SEARCH).remove(KEY_PENDING_SEARCH_AT).apply()
    }

    fun takePendingSearch(context: Context): PendingSearch? {
        val value = pendingSearch(context)
        clearPendingSearch(context)
        return value
    }

    // ---------- recent destinations (M2) ----------
    fun recents(context: Context): List<Place> =
        RecentsCore.decode(sp(context).getString(KEY_RECENTS, null))

    fun addRecent(context: Context, place: Place) {
        val next = RecentsCore.add(recents(context), place)
        sp(context).edit().putString(KEY_RECENTS, RecentsCore.encode(next)).apply()
    }

    // ---------- cached server aliases (M2, GET only) ----------
    fun aliases(context: Context): List<AliasEntry> =
        AshCore.decodeAliases(sp(context).getString(KEY_ALIASES, null)) ?: emptyList()

    fun setAliases(context: Context, entries: List<AliasEntry>) {
        sp(context).edit().putString(KEY_ALIASES, AshCore.encodeAliases(entries)).apply()
    }

    fun audioState(context: Context): AudioState =
        AudioState.parse(sp(context).getString(KEY_AUDIO_STATE, null))

    fun setAudioState(context: Context, state: AudioState) {
        sp(context).edit().putString(KEY_AUDIO_STATE, state.name).apply()
    }

    fun aaLog(context: Context): String =
        sp(context).getString(KEY_AA_LOG, "").orEmpty()

    fun setAaLog(context: Context, text: String) {
        sp(context).edit().putString(KEY_AA_LOG, text).apply()
    }
}
