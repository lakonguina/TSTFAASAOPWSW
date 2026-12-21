package com.tstfaasaopwsw

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * The one UI kit every blocking screen draws from, so Lists, a list's detail and General read
 * as one app. An iOS-style inset grouped list: a [GroupCard] holds [Cell]s split by
 * [CellDivider]; state shows as a [Chip]; a leading [Avatar] carries the product colour. Screens
 * compose these instead of styling rows themselves.
 */

val ChipWarn = Color(0xFFFF9F0A)
val ChipGood = Color(0xFF34C759)
val ChipDanger = Color(0xFFFF453A)

/** Leading-avatar inset so a divider starts under the text, not the avatar. */
private val CELL_INSET = 60.dp

/** An inset grouped card wrapping a column of cells (the one card style across screens). */
@Composable
fun GroupCard(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    GlassCard(
        modifier.fillMaxWidth().padding(horizontal = Space.lg),
        padding = PaddingValues(0.dp),
    ) { Column(content = content) }
}

/** Hairline separator between cells; [inset] aligns it past a leading avatar by default. */
@Composable
fun CellDivider(inset: Dp = CELL_INSET) {
    Box(
        Modifier.fillMaxWidth().padding(start = inset)
            .height(1.dp).background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f)),
    )
}

/**
 * One row in a [GroupCard]: an optional leading slot, a title with an optional subtitle or
 * trailing composable (chips, a switch, a chevron). Same edges and baselines everywhere.
 */
@Composable
fun Cell(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    leading: (@Composable () -> Unit)? = null,
    onClick: (() -> Unit)? = null,
    below: (@Composable () -> Unit)? = null,
    trailing: (@Composable RowScope.() -> Unit)? = null,
) {
    val base = if (onClick != null) modifier.clickable(onClick = onClick) else modifier
    Row(
        base.fillMaxWidth().padding(Space.lg, 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(13.dp),
    ) {
        leading?.invoke()
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            subtitle?.let {
                Text(it, style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            below?.invoke()
        }
        trailing?.invoke(this)
    }
}

/** A small tinted pill for a bit of state (count, schedule, limit). */
@Composable
fun Chip(text: String, tint: Color, onClick: (() -> Unit)? = null) {
    val base = Modifier.background(tint.copy(alpha = 0.15f), RoundedCornerShape(50))
    val clickable = if (onClick != null) base.clickable(onClick = onClick) else base
    Text(
        text, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = tint,
        modifier = clickable.padding(horizontal = 10.dp, vertical = 5.dp),
    )
}

private val avatarBrushes = listOf(
    listOf(Color(0xFFFF2D55), Color(0xFFFF375F)),
    listOf(Color(0xFF30D158), Color(0xFF34C759)),
    listOf(Color(0xFF0A84FF), Color(0xFF64D2FF)),
    listOf(Color(0xFFBF5AF2), Color(0xFF0A84FF)),
    listOf(Color(0xFFFF9F0A), Color(0xFFFF375F)),
    listOf(Color(0xFF64D2FF), Color(0xFF30D158)),
)

/** A colored rounded tile with the name's initial, for lists and services without a logo. */
@Composable
fun Avatar(name: String, size: Dp = 32.dp) {
    val idx = (name.hashCode() and 0x7fffffff) % avatarBrushes.size
    Box(
        Modifier.size(size).background(Brush.linearGradient(avatarBrushes[idx]), RoundedCornerShape(9.dp)),
        contentAlignment = Alignment.Center,
    ) {
        Text(name.take(1).uppercase(), color = Color.White,
            fontWeight = FontWeight.Bold, style = MaterialTheme.typography.titleSmall)
    }
}

/** An icon tile matching [Avatar]'s shape, for system/settings rows. */
@Composable
fun IconTile(icon: ImageVector, tint: Color, size: Dp = 32.dp) {
    Box(
        Modifier.size(size).background(tint, RoundedCornerShape(9.dp)),
        contentAlignment = Alignment.Center,
    ) { Icon(icon, null, tint = Color.White, modifier = Modifier.size(size * 0.6f)) }
}

/** The one switch style across the app: green track when on. */
@Composable
fun AppSwitch(checked: Boolean, onCheckedChange: (Boolean) -> Unit) {
    Switch(
        checked = checked, onCheckedChange = onCheckedChange,
        colors = SwitchDefaults.colors(checkedTrackColor = ChipGood, checkedThumbColor = Color.White),
    )
}
