import java.util.Properties

plugins {
    id("com.android.application") version "8.13.2" apply false
    id("org.jetbrains.kotlin.android") version "2.2.21" apply false
}

// scripts/release.sh runs this before bundleRelease. Keep VERSION_CODE monotonically
// increasing; never decrement it after an upload to Play.
val versionFile = layout.projectDirectory.file("version.properties").asFile
tasks.register("bumpVersionCode") {
    doLast {
        val props = Properties()
        if (versionFile.exists()) versionFile.inputStream().use { props.load(it) }
        val next = (props.getProperty("VERSION_CODE")?.trim()?.toIntOrNull() ?: 0) + 1
        props.setProperty("VERSION_CODE", next.toString())
        if (props.getProperty("VERSION_NAME").isNullOrBlank()) props.setProperty("VERSION_NAME", "0.1.0")
        versionFile.outputStream().use { props.store(it, null) }
        println("versionCode -> $next")
    }
}
