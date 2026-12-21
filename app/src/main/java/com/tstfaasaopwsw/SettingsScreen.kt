package com.tstfaasaopwsw

import android.content.Intent
import android.provider.Settings
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.tstfaasaopwsw.core.coreVersion

/** General tab: a status hero, then an iOS-style grouped "Reflection delay" section. */
@Composable
internal fun SettingsScreen(snap: Snapshot, refresh: () -> Unit) {
    val context = LocalContext.current
    val store = remember { Store.get(context) }
    val insets = GlassContentInsets

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(top = insets.calculateTopPadding(), bottom = insets.calculateBottomPadding()),
    ) {
        item { GlassLargeTitle("General") }
        item { StatusCard(snap) }
        item { SectionHeader("Reflection delay") }
        item {
            GroupCard {
                Cell("Current delay", trailing = {
                    Text(Config.formatDelay(snap.delayMinutes),
                        style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.primary)
                })
                snap.pendingDelay?.let { (v, at) ->
                    Text(
                        "Changes to ${Config.formatDelay(v)} ${countdownLive(at)}",
                        style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.padding(Space.lg, 0.dp, Space.lg, Space.sm),
                    )
                }
                CellDivider(inset = 0.dp)
                Box(Modifier.padding(Space.lg, Space.md)) {
                    DelayPicker(snap.delayMinutes) { store.requestDelay(it); refresh() }
                }
            }
        }
        item {
            Text(
                "Raising the delay (or blocking an app) takes effect immediately. Lowering it — " +
                    "or unblocking — only takes effect after the current delay: until then, it stays locked.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(Space.xl, Space.md, Space.xl, Space.lg),
            )
        }
        if (!AppUsage.hasPermission(context)) {
            item { SectionHeader("App time limits") }
            item {
                GroupCard {
                    Cell(
                        "Grant usage access",
                        subtitle = "Needed to measure app screen time for a daily app limit",
                        onClick = {
                            runCatching {
                                context.startActivity(
                                    Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                                )
                            }
                        },
                        trailing = { Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                    )
                }
            }
        }
        item { SectionHeader("Cosmetic rules") }
        item {
            var remote by remember { mutableStateOf(store.remoteCosmeticsEnabled) }
            GroupCard {
                Cell("Community rules", trailing = {
                    AppSwitch(remote) { remote = it; store.setRemoteCosmeticsEnabled(it); ElementHider.sync(store); refresh() }
                })
            }
        }
        item {
            Text(
                "Hide feeds and clutter using a curated rule list fetched from the project, so new site " +
                    "rules arrive without an app update. Takes effect on the next page load.",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(Space.xl, Space.sm, Space.xl, Space.lg),
            )
        }
        item { SectionHeader("Firewall") }
        item {
            var lockdown by remember { mutableStateOf(store.firewallLockdown) }
            GroupCard {
                Cell("Lockdown mode", trailing = {
                    AppSwitch(lockdown) { lockdown = it; store.setFirewallLockdown(it); refresh() }
                })
            }
        }
        item {
            Text(
                "The domain filter runs through an always-on VPN. Lockdown blocks all traffic if that VPN " +
                    "ever fails — maximum enforcement, but a filter bug cuts the network until you fix it over " +
                    "adb. Leave off until the filter is proven on your phone.",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(Space.xl, Space.sm, Space.xl, Space.lg),
            )
        }
        item { SectionHeader("About") }
        item {
            val coreVer = remember { coreVersion() }
            var updateStatus by remember { mutableStateOf("Enabled · checks GitHub Releases every 6 h") }
            GroupCard {
                Cell("Version", trailing = {
                    Text(
                        "v${BuildConfig.VERSION_NAME}",
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                })
                CellDivider(inset = 0.dp)
                Cell("Core engine", trailing = {
                    Text(
                        "Rust $coreVer",
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.primary,
                    )
                })
                CellDivider(inset = 0.dp)
                Cell(
                    "Automatic updates",
                    subtitle = updateStatus,
                    onClick = {
                        updateStatus = "Checking GitHub Releases…"
                        Updater.checkNow(context) { updateStatus = it }
                    },
                    trailing = {
                        Text(
                            "Check now",
                            style = MaterialTheme.typography.labelLarge,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    },
                )
            }
        }
        item { Spacer(Modifier.height(Space.lg)) }
    }
}
