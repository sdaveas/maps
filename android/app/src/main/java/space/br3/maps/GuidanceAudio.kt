package space.br3.maps

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

class GuidanceAudio(private val context: Context) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val netExecutor = Executors.newSingleThreadExecutor()
    private val playExecutor = Executors.newSingleThreadExecutor()
    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val seq = AtomicInteger(0)
    @Volatile private var closed = false
    @Volatile private var speechTrack: AudioTrack? = null
    @Volatile private var focusHeld = false
    private val focusLock = Any()

    var onFailure: ((String) -> Unit)? = null

    var state: AudioState = Prefs.audioState(context)
        private set

    private val attrs: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()

    private val focusRequest: AudioFocusRequest =
        AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            .setAudioAttributes(attrs)
            .setOnAudioFocusChangeListener { }
            .build()

    private val voiceFocusRequest: AudioFocusRequest =
        AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(attrs)
            .setOnAudioFocusChangeListener { }
            .build()

    @Volatile private var voiceFocusHeld = false

    /** Cancel TTS and take transient focus before the car microphone opens. */
    fun beginVoiceCapture() {
        cancelSpeech()
        abandonFocus()
        synchronized(focusLock) {
            if (voiceFocusHeld) return
            voiceFocusHeld = audioManager.requestAudioFocus(voiceFocusRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            if (!voiceFocusHeld) Log.i(TAG, "mic audio focus denied; recording anyway")
        }
    }

    fun endVoiceCapture() {
        synchronized(focusLock) {
            if (!voiceFocusHeld) return
            try { audioManager.abandonAudioFocusRequest(voiceFocusRequest) } catch (_: Exception) {}
            voiceFocusHeld = false
        }
    }

    fun cycleState(): Pair<AudioState, AudioState> {
        val prev = state
        val next = prev.next()
        state = next
        Prefs.setAudioState(context, next)
        Log.i(TAG, "audio state -> ${next.label}")
        if (prev.talk && !next.talk) cancelSpeech()
        return prev to next
    }

    fun prefetch(text: String) {
        if (state != AudioState.VOICE || text.isBlank() || closed) return
        val base = Prefs.serverUrl(context)
        val chunks = TtsChunker.chunk(text)
        netExecutor.execute {
            for (chunk in chunks) {
                if (closed) return@execute
                try {
                    Net.tts(base, chunk, warm = true)
                } catch (_: Exception) {
                    // Prefetch is best-effort; ignore 204 and errors.
                }
            }
        }
    }

    fun playCue(text: String) {
        if (state.ping) ping()
        if (state.talk) speakCue(text)
    }

    fun speakCue(text: String) {
        if (state == AudioState.VOICE) speak(text, assistant = false)
    }

    fun speakAssistant(text: String) {
        speak(text, assistant = true)
    }

    private fun speak(text: String, assistant: Boolean) {
        if (closed || text.isBlank()) return
        if (!AudioRules.shouldSpeak(state, assistant)) return
        cancelSpeech()
        val mySeq = seq.incrementAndGet()
        val chunks = TtsChunker.chunk(text)
        if (chunks.isEmpty()) return
        val base = Prefs.serverUrl(context)
        netExecutor.execute {
            val wavs = ArrayList<TtsWav.Wav>(chunks.size)
            try {
                val ttsLang = if (assistant) ASSISTANT_TTS_LANG else null
                for (chunk in chunks) {
                    if (closed || seq.get() != mySeq) return@execute
                    val bytes = Net.tts(base, chunk, warm = false, lang = ttsLang)
                        ?: throw IllegalStateException("empty tts")
                    val wav = TtsWav.parse(bytes) ?: throw IllegalStateException("bad wav")
                    wavs.add(wav)
                }
            } catch (_: Exception) {
                if (!closed && seq.get() == mySeq) {
                    Log.w(TAG, "TTS failed; showing text in template")
                    mainHandler.post { if (!closed && seq.get() == mySeq) onFailure?.invoke(text) }
                }
                return@execute
            }
            if (closed || seq.get() != mySeq) return@execute
            val acquired = requestFocus()
            if (!acquired) return@execute
            try {
                for (wav in wavs) {
                    if (closed || seq.get() != mySeq) break
                    playPcm(wav.pcm, wav.sampleRate, wav.channels, speech = true, mySeq = mySeq)
                }
            } finally {
                abandonFocus()
            }
        }
    }

    fun ping() {
        if (closed || state != AudioState.PING) return
        val pcm = AudioCore.pingPcm(24000)
        playExecutor.execute {
            if (closed || state != AudioState.PING) return@execute
            val acquired = requestFocus()
            if (!acquired) return@execute
            try {
                playPcm(pcm, 24000, 1, speech = false, mySeq = -1)
            } finally {
                abandonFocus()
            }
        }
    }

    fun cancelSpeech() {
        seq.incrementAndGet()
        val track = speechTrack
        speechTrack = null
        if (track != null) {
            try { track.pause(); track.flush(); track.stop() } catch (_: Exception) {}
            try { track.release() } catch (_: Exception) {}
        }
    }

    fun stop() {
        cancelSpeech()
        val t = speechTrack
        speechTrack = null
        if (t != null) try { t.release() } catch (_: Exception) {}
        // Drop any queued playback by invalidating; ping loops see seq mismatch? stop playback tracks.
        abandonFocus()
        endVoiceCapture()
    }

    fun release() {
        closed = true
        stop()
        netExecutor.shutdownNow()
        playExecutor.shutdownNow()
    }

    private fun requestFocus(): Boolean {
        synchronized(focusLock) {
            if (focusHeld) return true
            val result = audioManager.requestAudioFocus(focusRequest)
            focusHeld = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            if (!focusHeld) Log.i(TAG, "audio focus denied; skipping speech")
            return focusHeld
        }
    }

    private fun abandonFocus() {
        synchronized(focusLock) {
            if (!focusHeld) return
            try { audioManager.abandonAudioFocusRequest(focusRequest) } catch (_: Exception) {}
            focusHeld = false
        }
    }

    private fun playPcm(pcm: ByteArray, sampleRate: Int, channels: Int, speech: Boolean, mySeq: Int) {
        if (pcm.isEmpty() || sampleRate <= 0 || channels !in 1..2) return
        val channelMask = if (channels == 1) AudioFormat.CHANNEL_OUT_MONO else AudioFormat.CHANNEL_OUT_STEREO
        val format = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(sampleRate)
            .setChannelMask(channelMask)
            .build()
        val track = try {
            AudioTrack.Builder()
                .setAudioAttributes(attrs)
                .setAudioFormat(format)
                .setBufferSizeInBytes(pcm.size)
                .setTransferMode(AudioTrack.MODE_STATIC)
                .build()
        } catch (e: Exception) {
            Log.i(TAG, "AudioTrack build failed: ${e.message}")
            return
        }
        try {
            if (track.state == AudioTrack.STATE_UNINITIALIZED) return
            val written = track.write(pcm, 0, pcm.size)
            if (written <= 0) return
            if (speech) speechTrack = track
            track.play()
            val frames = pcm.size / (channels * 2)
            val deadline = System.currentTimeMillis() + (frames * 1000L / sampleRate) + 3000L
            while (!closed && System.currentTimeMillis() < deadline) {
                if (speech && seq.get() != mySeq) break
                if (track.playState != AudioTrack.PLAYSTATE_PLAYING) break
                val head = try { track.playbackHeadPosition } catch (_: Exception) { frames }
                if (head >= frames) break
                try { Thread.sleep(15) } catch (_: InterruptedException) { break }
            }
        } catch (_: Exception) {
        } finally {
            if (speech && speechTrack === track) speechTrack = null
            try { track.stop() } catch (_: Exception) {}
            try { track.release() } catch (_: Exception) {}
        }
    }

    companion object {
        private const val TAG = "MapsNav"
        // Ash replies are English; keep English phonetics even for Greek words in the reply.
        const val ASSISTANT_TTS_LANG = "en"
    }
}
