package com.tstfaasaopwsw

import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.setValue
import java.util.concurrent.atomic.AtomicInteger
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.WebExtension
import org.mozilla.geckoview.WebExtensionController

/**
 * Hides page elements via one tiny built-in web extension per catalog rule (static
 * content-script CSS/JS, hidden before paint, survives SPA re-renders).
 */
object ElementHider {
    private const val TAG = "ElementHider"
    private var controller: WebExtensionController? = null
    private val exts = mutableMapOf<String, WebExtension>()
    private val appliedState = mutableMapOf<String, Boolean>()
    private var remoteExt: WebExtension? = null
    private var appliedRemote: Boolean? = null

    /** Increments each time [install] completes, so tabs loaded before install can reload once. */
    var readyRevision by mutableLongStateOf(0L)
        private set

    fun install(runtime: GeckoRuntime, store: Store, onReady: (() -> Unit)? = null) {
        val c = runtime.webExtensionController
        controller = c
        val wanted = Config.elementCatalog.map { it.geckoId }.toSet() + Config.remoteCosmeticsId
        c.list().accept(
            { installed ->
                installed?.forEach { ext ->
                    if (ext.id.endsWith("@tstfaasaopwsw") && ext.id !in wanted) {
                        runCatching { c.uninstall(ext) }
                    }
                }
                val remaining = AtomicInteger(Config.elementCatalog.size + 1)
                fun markDone() {
                    if (remaining.decrementAndGet() == 0) {
                        readyRevision++
                        onReady?.invoke()
                    }
                }
                for (r in Config.elementCatalog) {
                    c.ensureBuiltIn(r.uri, r.geckoId).accept(
                        { ext ->
                            if (ext != null) {
                                exts[r.id] = ext
                                appliedState.remove(r.id)
                                applyOne(r.id, store) { markDone() }
                            } else {
                                markDone()
                            }
                        },
                        { err ->
                            Log.w(TAG, "ensureBuiltIn failed for ${r.geckoId}", err)
                            markDone()
                        },
                    )
                }
                c.ensureBuiltIn(Config.remoteCosmeticsUri, Config.remoteCosmeticsId).accept(
                    { ext ->
                        if (ext != null) {
                            remoteExt = ext
                            appliedRemote = null
                            applyRemote(store) { markDone() }
                        } else {
                            markDone()
                        }
                    },
                    { err ->
                        Log.w(TAG, "ensureBuiltIn failed for remote cosmetics", err)
                        markDone()
                    },
                )
            },
            { err ->
                Log.w(TAG, "list extensions failed", err)
                onReady?.invoke()
            },
        )
    }

    /** Align each extension's enabled state with the store (call on toggle change). */
    fun sync(store: Store, onComplete: (() -> Unit)? = null) {
        val pending = AtomicInteger(Config.elementCatalog.size + 1)
        fun tick() {
            if (pending.decrementAndGet() == 0) {
                onComplete?.invoke()
            }
        }
        val active = store.effectiveEnabledElements()
        for (r in Config.elementCatalog) {
            applyOne(r.id, store, active) { tick() }
        }
        applyRemote(store) { tick() }
    }

    private fun applyRemote(store: Store, done: () -> Unit = {}) {
        val c = controller ?: return done()
        val ext = remoteExt ?: return done()
        val want = store.remoteCosmeticsEnabled
        if (appliedRemote == want) return done()
        appliedRemote = want
        val result = if (want) {
            c.enable(ext, WebExtensionController.EnableSource.USER)
        } else {
            c.disable(ext, WebExtensionController.EnableSource.USER)
        }
        result.accept(
            { updated ->
                if (updated != null) remoteExt = updated
                done()
            },
            { err ->
                Log.w(TAG, "remote cosmetics toggle failed", err)
                appliedRemote = null
                done()
            },
        )
    }

    private fun applyOne(
        id: String,
        store: Store,
        active: Set<String> = store.effectiveEnabledElements(),
        done: () -> Unit = {},
    ) {
        val c = controller ?: return done()
        val ext = exts[id] ?: return done()
        val want = id in active
        if (appliedState[id] == want) return done()
        appliedState[id] = want
        val result = if (want) {
            c.enable(ext, WebExtensionController.EnableSource.USER)
        } else {
            c.disable(ext, WebExtensionController.EnableSource.USER)
        }
        result.accept(
            { updated ->
                if (updated != null) {
                    exts[id] = updated
                    Log.d(TAG, "Extension $id (${updated.metaData.version}) enabled=$want")
                }
                done()
            },
            { err ->
                Log.w(TAG, "toggle failed for $id", err)
                appliedState.remove(id)
                done()
            },
        )
    }
}
