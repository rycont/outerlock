package dev.rycont.outerlock

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
fun ConnectedTwoActions(
    leadLabel: String,
    trailLabel: String,
    onLead: () -> Unit,
    onTrail: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = modifier) {
        FilledTonalButton(onClick = onLead, modifier = Modifier.weight(1f)) { Text(leadLabel) }
        FilledTonalButton(onClick = onTrail, modifier = Modifier.weight(1f)) { Text(trailLabel) }
    }
}

@Composable
internal fun OuterlockFabMenu(
    open: Boolean,
    onOpenChange: (Boolean) -> Unit,
    onRefresh: () -> Unit,
    onLedger: () -> Unit,
    onSetup: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(modifier, contentAlignment = Alignment.CenterEnd) {
        Box {
            IconButton(onClick = { onOpenChange(!open) }, modifier = Modifier.size(48.dp)) {
                Icon(Icons.Filled.Menu, contentDescription = "메뉴", tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            DropdownMenu(expanded = open, onDismissRequest = { onOpenChange(false) }) {
                DropdownMenuItem(text = { Text("지금 확인") }, onClick = { onOpenChange(false); onRefresh() })
                DropdownMenuItem(text = { Text("기록") }, onClick = { onOpenChange(false); onLedger() })
                DropdownMenuItem(text = { Text("설정") }, onClick = { onOpenChange(false); onSetup() })
            }
        }
    }
}
