package com.dorabora

import java.util.concurrent.CopyOnWriteArrayList

/**
 * Coordinates reactive propagation of active `dorabora_core` cosmetic feed-hiding rules
 * (`effectiveEnabledElements` + `remoteCosmeticsEnabled`) from [Store], [PolicyManager],
 * and [AndroidUiBridge] to the active [com.dorabora.engine.BrowserEngine].
 */
object ElementHider {
    private val listeners = CopyOnWriteArrayList<(List<String>, Boolean) -> Unit>()

    fun addListener(listener: (List<String>, Boolean) -> Unit) {
        listeners.add(listener)
    }

    fun removeListener(listener: (List<String>, Boolean) -> Unit) {
        listeners.remove(listener)
    }

    fun currentState(store: Store): Pair<List<String>, Boolean> = runCatching {
        val snap = store.core.snapshot()
        snap.effectiveEnabledElements to snap.remoteCosmeticsEnabled
    }.getOrElse { emptyList<String>() to false }

    fun sync(store: Store, onComplete: (() -> Unit)? = null) {
        val (enabled, remote) = currentState(store)
        for (listener in listeners) {
            runCatching { listener(enabled, remote) }
        }
        onComplete?.invoke()
    }
}
