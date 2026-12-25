package com.dorabora.engine

import android.content.ContentValues
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintDocumentInfo
import android.print.PrintManager
import android.provider.MediaStore
import android.widget.Toast
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.util.concurrent.Executors
import org.mozilla.geckoview.GeckoSession

/**
 * Native PDF printing and offline PDF page saving powered by [GeckoSession.saveAsPdf].
 */
internal object PdfPrintSupport {

    private val ioExecutor = Executors.newCachedThreadPool()
    private val mainHandler = Handler(Looper.getMainLooper())
    private const val MAX_PDF_BYTES = 80L * 1024L * 1024L // 80 MiB safety cap

    fun sanitizeBaseName(rawTitle: String?, fallback: String = "webpage"): String =
        (rawTitle ?: fallback)
            .replace(Regex("[^a-zA-Z0-9._ -]+"), "_")
            .trim(' ', '_', '.')
            .take(80)
            .ifEmpty { fallback }

    fun printSession(context: Context, session: GeckoSession, pageTitle: String?) {
        val pm = context.getSystemService(Context.PRINT_SERVICE) as? PrintManager ?: return
        val baseName = sanitizeBaseName(pageTitle, "Webpage")
        val adapter = object : PrintDocumentAdapter() {
            private var cachedPdfBytes: ByteArray? = null

            override fun onLayout(
                oldAttributes: PrintAttributes?,
                newAttributes: PrintAttributes,
                cancellationSignal: CancellationSignal?,
                callback: LayoutResultCallback,
                extras: Bundle?,
            ) {
                if (cancellationSignal?.isCanceled == true) {
                    callback.onLayoutCancelled()
                    return
                }
                val info = PrintDocumentInfo.Builder("$baseName.pdf")
                    .setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT)
                    .setPageCount(PrintDocumentInfo.PAGE_COUNT_UNKNOWN)
                    .build()
                callback.onLayoutFinished(info, true)
            }

            override fun onWrite(
                pages: Array<out PageRange>?,
                destination: ParcelFileDescriptor,
                cancellationSignal: CancellationSignal?,
                callback: WriteResultCallback,
            ) {
                val existing = cachedPdfBytes
                if (existing != null) {
                    writeBytesToDescriptor(existing, destination, cancellationSignal, callback)
                    return
                }
                session.saveAsPdf().accept(
                    { stream ->
                        if (stream == null) {
                            destination.closeQuietly()
                            callback.onWriteFailed("Empty PDF stream")
                            return@accept
                        }
                        ioExecutor.execute {
                            val bytes = readBoundedBytes(stream)
                            if (bytes == null) {
                                destination.closeQuietly()
                                callback.onWriteFailed("PDF generation failed")
                                return@execute
                            }
                            cachedPdfBytes = bytes
                            writeBytesToDescriptor(bytes, destination, cancellationSignal, callback)
                        }
                    },
                    { err ->
                        destination.closeQuietly()
                        callback.onWriteFailed(err?.message ?: "Could not render PDF")
                    },
                )
            }
        }
        pm.print(baseName, adapter, PrintAttributes.Builder().build())
    }

    fun saveSessionPdfToDownloads(context: Context, session: GeckoSession, pageTitle: String?) {
        val fileName = "${sanitizeBaseName(pageTitle)}.pdf"
        session.saveAsPdf().accept(
            { stream ->
                if (stream == null) {
                    toast(context, "Could not save page")
                    return@accept
                }
                ioExecutor.execute {
                    val saved = writeStreamToDownloads(context, stream, fileName, "application/pdf")
                    toast(
                        context,
                        if (saved) "Saved $fileName to Downloads" else "Could not save page",
                    )
                }
            },
            { toast(context, "Could not save page") },
        )
    }

    fun writeStreamToDownloads(
        context: Context,
        input: InputStream,
        fileName: String,
        mimeType: String,
    ): Boolean = runCatching {
        input.use { src ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val resolver = context.contentResolver
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                    put(MediaStore.Downloads.MIME_TYPE, mimeType)
                    put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: return false
                val ok = resolver.openOutputStream(uri)?.use { out ->
                    copyBounded(src, out, MAX_PDF_BYTES)
                } ?: false
                if (!ok) {
                    resolver.delete(uri, null, null)
                    return false
                }
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
                true
            } else {
                val dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: context.filesDir
                val file = File(dir, fileName)
                val ok = FileOutputStream(file).use { out ->
                    copyBounded(src, out, MAX_PDF_BYTES)
                }
                if (!ok) {
                    file.delete()
                }
                ok
            }
        }
    }.getOrDefault(false)

    private fun writeBytesToDescriptor(
        bytes: ByteArray,
        destination: ParcelFileDescriptor,
        cancellationSignal: CancellationSignal?,
        callback: PrintDocumentAdapter.WriteResultCallback,
    ) {
        if (cancellationSignal?.isCanceled == true) {
            destination.closeQuietly()
            callback.onWriteCancelled()
            return
        }
        runCatching {
            FileOutputStream(destination.fileDescriptor).use { out ->
                out.write(bytes)
                out.flush()
            }
            destination.closeQuietly()
            callback.onWriteFinished(arrayOf(PageRange.ALL_PAGES))
        }.onFailure { err ->
            destination.closeQuietly()
            callback.onWriteFailed(err.message ?: "Write failed")
        }
    }

    private fun readBoundedBytes(input: InputStream): ByteArray? = runCatching {
        input.use { src ->
            val out = java.io.ByteArrayOutputStream()
            if (!copyBounded(src, out, MAX_PDF_BYTES)) return null
            out.toByteArray()
        }
    }.getOrNull()

    private fun copyBounded(src: InputStream, dst: java.io.OutputStream, maxBytes: Long): Boolean {
        val buf = ByteArray(16 * 1024)
        var total = 0L
        while (true) {
            val n = src.read(buf)
            if (n < 0) return true
            total += n
            if (total > maxBytes) return false
            dst.write(buf, 0, n)
        }
    }

    private fun ParcelFileDescriptor.closeQuietly() {
        runCatching { close() }
    }

    private fun toast(context: Context, message: String) {
        mainHandler.post {
            Toast.makeText(context.applicationContext, message, Toast.LENGTH_SHORT).show()
        }
    }
}
