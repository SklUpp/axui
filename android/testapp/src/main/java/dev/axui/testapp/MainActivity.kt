package dev.axui.testapp

import android.os.Bundle
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView

private enum class Screen {
    Menu,
    Compose,
    Ambiguity,
    Nested,
    Overlay,
    Web,
    Dialog
}

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                var screen by remember { mutableStateOf(Screen.Menu) }
                BackHandler(enabled = screen != Screen.Menu) { screen = Screen.Menu }

                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    when (screen) {
                        Screen.Menu -> MenuScreen { screen = it }
                        Screen.Compose -> ComposeFixture()
                        Screen.Ambiguity -> AmbiguityFixture()
                        Screen.Nested -> NestedScrollFixture()
                        Screen.Overlay -> OverlayFixture()
                        Screen.Web -> WebFixture()
                        Screen.Dialog -> DialogFixture()
                    }
                }
            }
        }
    }
}

@Composable
private fun MenuScreen(onSelect: (Screen) -> Unit) {
    Column(
        Modifier.fillMaxSize().padding(16.dp).verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Text("ax test app", style = MaterialTheme.typography.headlineSmall)
        MenuButton("Compose fixture") { onSelect(Screen.Compose) }
        MenuButton("Ambiguity fixture") { onSelect(Screen.Ambiguity) }
        MenuButton("Nested scroll fixture") { onSelect(Screen.Nested) }
        MenuButton("Overlay fixture") { onSelect(Screen.Overlay) }
        MenuButton("WebView fixture") { onSelect(Screen.Web) }
        MenuButton("Dialog fixture") { onSelect(Screen.Dialog) }
    }
}

@Composable
private fun MenuButton(label: String, onClick: () -> Unit) {
    Button(onClick = onClick, modifier = Modifier.fillMaxWidth()) { Text(label) }
}

// Fixture 1: Compose without Modifier.testTagsAsResourceId. Selectors must come
// from accessibility semantics (text/content-description), not resource ids.
// The custom checkbox draws its check mark and exposes no checked state.
@Composable
private fun ComposeFixture() {
    var email by remember { mutableStateOf("") }
    var checked by remember { mutableStateOf(false) }

    Column(
        Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        OutlinedTextField(
            value = email,
            onValueChange = { email = it },
            label = { Text("Email") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth()
        )
        Button(onClick = {}) { Text("Continue") }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Box(
                Modifier
                    .size(28.dp)
                    .border(2.dp, Color.Black)
                    .clickable { checked = !checked }
                    .semantics { contentDescription = "Custom checkbox control" }
            ) {
                Canvas(Modifier.fillMaxSize().padding(5.dp)) {
                    if (checked) {
                        drawLine(
                            Color.Black,
                            Offset(size.width * 0.1f, size.height * 0.55f),
                            Offset(size.width * 0.42f, size.height * 0.85f),
                            strokeWidth = 5f
                        )
                        drawLine(
                            Color.Black,
                            Offset(size.width * 0.42f, size.height * 0.85f),
                            Offset(size.width * 0.9f, size.height * 0.15f),
                            strokeWidth = 5f
                        )
                    }
                }
            }
            Text("Custom checkbox")
        }
        Text("Compose items")
        LazyColumn(Modifier.fillMaxWidth().height(220.dp)) {
            items(30) { index ->
                val n = index + 1
                Text(
                    if (n == 27) "Compose target 27" else "Compose item $n",
                    modifier = Modifier.fillMaxWidth().padding(12.dp)
                )
            }
        }
    }
}

// Fixture 2: two buttons with the identical text "OK" in different sections.
@Composable
private fun AmbiguityFixture() {
    Column(
        Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Text("Section A")
        Button(onClick = {}) { Text("OK") }
        Spacer(Modifier.height(16.dp))
        Text("Section B")
        Button(onClick = {}) { Text("OK") }
    }
}

// Fixture 3: vertical lazy list containing one horizontally scrolling row of 20
// chips. "Chip 15" needs both a vertical and a horizontal scroll.
@Composable
private fun NestedScrollFixture() {
    Column(Modifier.fillMaxSize().padding(16.dp)) {
        Text("Nested scroll fixture")
        LazyColumn(Modifier.fillMaxWidth().weight(1f)) {
            items(30) { index ->
                if (index == 20) {
                    LazyRow(Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
                        items(20) { chipIndex ->
                            val n = chipIndex + 1
                            Box(
                                Modifier
                                    .padding(4.dp)
                                    .border(1.dp, Color.Black)
                                    .clickable {}
                                    .padding(horizontal = 10.dp, vertical = 8.dp)
                            ) {
                                Text(if (n == 15) "Chip 15" else "Chip $n")
                            }
                        }
                    }
                } else {
                    Text(
                        "Nested row ${index + 1}",
                        modifier = Modifier.fillMaxWidth().padding(12.dp)
                    )
                }
            }
        }
    }
}

// Fixture 4: a bottom sheet overlay covers the "Covered action" button until
// "Sheet control" is tapped.
@Composable
private fun OverlayFixture() {
    var sheetVisible by remember { mutableStateOf(true) }

    Box(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().padding(16.dp)) {
            Text("Overlay fixture")
            if (!sheetVisible) {
                TextButton(onClick = { sheetVisible = true }) { Text("Reopen sheet") }
            }
            Spacer(Modifier.weight(1f))
            Button(onClick = {}, modifier = Modifier.fillMaxWidth()) { Text("Covered action") }
        }
        if (sheetVisible) {
            Surface(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .height(200.dp),
                tonalElevation = 8.dp,
                shadowElevation = 8.dp
            ) {
                Column(
                    Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Text("Bottom sheet")
                    Text("Sheet body")
                    Button(onClick = { sheetVisible = false }) { Text("Sheet control") }
                }
            }
        }
    }
}

// Fixture 5: platform WebView loading inline HTML. No network and no external
// URLs; JavaScript is only used for the local submit handler.
@Composable
private fun WebFixture() {
    Column(Modifier.fillMaxSize().padding(16.dp)) {
        Text("Web fixture")
        AndroidView(
            modifier = Modifier.fillMaxWidth().weight(1f),
            factory = { context ->
                WebView(context).apply {
                    settings.javaScriptEnabled = true
                    settings.blockNetworkLoads = true
                    loadDataWithBaseURL(null, WEB_HTML, "text/html", "utf-8", null)
                }
            },
            onRelease = { it.destroy() }
        )
    }
}

// Fixture 6: a modal dialog opened by "Show guard".
@Composable
private fun DialogFixture() {
    var showGuard by remember { mutableStateOf(false) }

    Column(
        Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Text("Dialog fixture")
        Button(onClick = { showGuard = true }) { Text("Show guard") }
        if (showGuard) {
            AlertDialog(
                onDismissRequest = { showGuard = false },
                title = { Text("Test guard") },
                text = { Text("Guard dialog fixture") },
                confirmButton = {
                    TextButton(onClick = { showGuard = false }) { Text("Got it") }
                }
            )
        }
    }
}

private val WEB_HTML = """
<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Web fixture page</title>
<style>
body { font-family: sans-serif; padding: 16px; font-size: 18px; }
input { font-size: 18px; padding: 8px; }
button { font-size: 18px; padding: 8px; }
</style>
</head>
<body>
<h1>Web fixture page</h1>
<label for="note">Web note</label><br>
<input id="note" type="text" aria-label="Web note field" placeholder="Web note field"><br><br>
<button id="submit" onclick="document.getElementById('status').textContent='Submitted'">Web submit</button>
<p>Status: <span id="status">Waiting</span></p>
</body>
</html>
""".trimIndent()
