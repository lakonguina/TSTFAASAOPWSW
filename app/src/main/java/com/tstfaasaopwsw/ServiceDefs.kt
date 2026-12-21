package com.tstfaasaopwsw

import com.tstfaasaopwsw.core.FfiServiceDef

/**
 * User-editable service definitions, persisted in the shared Rust core and seeded once
 * from the built-in catalog.
 */
data class ServiceDef(
    val id: String,
    val label: String,
    val packages: List<String>,
    val domain: String?,
)

fun Store.serviceDefs(): List<ServiceDef> =
    core.snapshot().services.map { ServiceDef(it.id, it.label, it.packages, it.domain) }

fun Store.upsertService(def: ServiceDef) {
    val existingLinuxApps =
        core.snapshot().services.firstOrNull { it.id == def.id }?.linuxApps ?: emptyList()
    core.upsertService(
        FfiServiceDef(
            id = def.id,
            label = def.label,
            packages = def.packages,
            linuxApps = existingLinuxApps,
            domain = def.domain,
        )
    )
}

fun Store.removeService(id: String) = core.removeService(id)
