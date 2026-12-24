package com.tstfaasaopwsw

import android.content.Context
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/** Raw network access for the [Updater]: read text, download the APK. */
object Downloads {

    private const val CONNECT_TIMEOUT_MS = 10_000
    private const val READ_TIMEOUT_MS = 15_000
    private const val APK_READ_TIMEOUT_MS = 60_000
    private const val USER_AGENT = "TSTFAASAOPWSW-Updater"

    /** Body of a GET request as text with automatic retries on transient errors. */
    fun getText(url: String): String? {
        repeat(3) { attempt ->
            if (attempt > 0) runCatching { Thread.sleep(600L * attempt) }
            val result = runCatching {
                val conn = open(url, READ_TIMEOUT_MS)
                try {
                    if (conn.url.host.equals("api.github.com", ignoreCase = true)) {
                        conn.setRequestProperty("Accept", "application/vnd.github+json")
                    }
                    if (conn.responseCode !in 200..299) return@runCatching null
                    conn.inputStream.bufferedReader().use { it.readText() }
                } finally {
                    conn.disconnect()
                }
            }.getOrNull()
            if (result != null) return result
        }
        return null
    }

    /** Body of a GET request as raw bytes, or null on failure / non-2xx HTTP. */
    fun getBytes(url: String): ByteArray? = runCatching {
        val conn = open(url, READ_TIMEOUT_MS)
        try {
            if (conn.responseCode !in 200..299) return null
            conn.inputStream.use { it.readBytes() }
        } finally {
            conn.disconnect()
        }
    }.getOrNull()

    /** Downloads [url] to an internal file with retries, returning the file or null. */
    fun toApk(context: Context, url: String): File? {
        val out = File(context.filesDir, "update.apk")
        repeat(2) { attempt ->
            if (attempt > 0) runCatching { Thread.sleep(1000L) }
            val ok = runCatching {
                val conn = open(url, APK_READ_TIMEOUT_MS)
                try {
                    if (conn.responseCode !in 200..299) return@runCatching false
                    val expectedLen = conn.contentLengthLong
                    conn.inputStream.use { input -> out.outputStream().use { input.copyTo(it) } }
                    out.length() > 0L && (expectedLen <= 0L || out.length() == expectedLen)
                } finally {
                    conn.disconnect()
                }
            }.getOrDefault(false)
            if (ok) return out
            runCatching { out.delete() }
        }
        return null
    }

    private fun open(url: String, readTimeoutMs: Int): HttpURLConnection =
        (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = readTimeoutMs
            setRequestProperty("User-Agent", USER_AGENT)
            instanceFollowRedirects = true // follows GitHub redirect -> objects.githubusercontent.com
        }
}
