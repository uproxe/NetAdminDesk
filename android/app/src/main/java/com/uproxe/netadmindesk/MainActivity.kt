package com.uproxe.netadmindesk

import android.content.ClipboardManager
import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.inputmethod.InputMethodManager
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import java.util.UUID

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val store = ConnectionStore(applicationContext)
        val known = KnownHosts(applicationContext)
        setContent { NadTheme { App(store, known) } }
    }
}

private val Bg = Color(0xFF0A0E13)
private val Accent = Color(0xFF4D8DFF)

@Composable
fun NadTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = darkColorScheme(
            primary = Accent,
            onPrimary = Color.White,
            primaryContainer = Color(0xFF1F3A66),
            onPrimaryContainer = Color(0xFFE3E9F0),
            secondaryContainer = Color(0xFF1F3A66),
            onSecondaryContainer = Color(0xFFE3E9F0),
            background = Bg,
            onBackground = Color(0xFFE3E9F0),
            surface = Color(0xFF0F1722),
            onSurface = Color(0xFFE3E9F0),
            surfaceVariant = Color(0xFF1A2330),
            onSurfaceVariant = Color(0xFF9AA7B6),
            error = Color(0xFFFF6B6B),
        ),
        content = content,
    )
}

private sealed interface Screen {
    data object Home : Screen
    data class Edit(val conn: Connection?) : Screen
    data class Terminal(val conn: Connection) : Screen
}

@Composable
private fun App(store: ConnectionStore, known: KnownHosts) {
    var connections by remember { mutableStateOf(store.load()) }
    var screen by remember { mutableStateOf<Screen>(Screen.Home) }
    fun persist(list: List<Connection>) {
        connections = list
        store.save(list)
    }
    when (val s = screen) {
        Screen.Home -> ConnectionList(
            items = connections,
            onAdd = { screen = Screen.Edit(null) },
            onEdit = { screen = Screen.Edit(it) },
            onDelete = { c -> persist(connections.filter { it.id != c.id }) },
            onOpen = { screen = Screen.Terminal(it) },
        )
        is Screen.Edit -> {
            BackHandler { screen = Screen.Home }
            EditConnection(
                initial = s.conn,
                onSave = { c ->
                    persist(if (connections.any { it.id == c.id }) connections.map { if (it.id == c.id) c else it } else connections + c)
                    screen = Screen.Home
                },
                onCancel = { screen = Screen.Home },
            )
        }
        is Screen.Terminal -> TerminalScreen(
            conn = s.conn,
            known = known,
            onPasswordSaved = { pw ->
                val box = SecretBox.encrypt(pw)
                persist(connections.map { if (it.id == s.conn.id) it.copy(secret = box) else it })
            },
            onClose = { screen = Screen.Home },
        )
    }
}

// ---------------------------------------------------------------- список подключений

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ConnectionList(
    items: List<Connection>,
    onAdd: () -> Unit,
    onEdit: (Connection) -> Unit,
    onDelete: (Connection) -> Unit,
    onOpen: (Connection) -> Unit,
) {
    var toDelete by remember { mutableStateOf<Connection?>(null) }
    Scaffold(
        topBar = { TopAppBar(title = { Text("NetAdmin Desk") }) },
        floatingActionButton = {
            FloatingActionButton(onClick = onAdd) { Icon(Icons.Filled.Add, contentDescription = "Добавить подключение") }
        },
    ) { pad ->
        if (items.isEmpty()) {
            Box(Modifier.fillMaxSize().padding(pad).padding(32.dp), contentAlignment = Alignment.Center) {
                Text(
                    "Сохранённых подключений пока нет.\nНажмите «+», чтобы добавить сервер или коммутатор.",
                    textAlign = TextAlign.Center,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        } else {
            LazyColumn(Modifier.fillMaxSize().padding(pad)) {
                items(items.sortedBy { it.title.lowercase() }, key = { it.id }) { c ->
                    ConnectionRow(c, onOpen = onOpen, onEdit = onEdit, onDelete = { toDelete = c })
                    HorizontalDivider()
                }
            }
        }
    }
    toDelete?.let { c ->
        AlertDialog(
            onDismissRequest = { toDelete = null },
            title = { Text("Удалить подключение?") },
            text = { Text("«${c.title}» (${c.address}) будет удалено из списка.") },
            confirmButton = {
                TextButton(onClick = {
                    onDelete(c)
                    toDelete = null
                }) { Text("Удалить") }
            },
            dismissButton = { TextButton(onClick = { toDelete = null }) { Text("Отмена") } },
        )
    }
}

@Composable
private fun ConnectionRow(c: Connection, onOpen: (Connection) -> Unit, onEdit: (Connection) -> Unit, onDelete: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    ListItem(
        headlineContent = { Text(c.title, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Medium) },
        supportingContent = { Text(c.address, maxLines = 1, overflow = TextOverflow.Ellipsis, fontFamily = FontFamily.Monospace) },
        trailingContent = {
            Box {
                IconButton(onClick = { menu = true }) { Icon(Icons.Filled.MoreVert, contentDescription = "Действия") }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text("Изменить") }, onClick = {
                        menu = false
                        onEdit(c)
                    })
                    DropdownMenuItem(text = { Text("Удалить") }, onClick = {
                        menu = false
                        onDelete()
                    })
                }
            }
        },
        modifier = Modifier.clickable { onOpen(c) },
    )
}

// ---------------------------------------------------------------- добавление и изменение

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun EditConnection(initial: Connection?, onSave: (Connection) -> Unit, onCancel: () -> Unit) {
    var name by remember { mutableStateOf(initial?.name ?: "") }
    var host by remember { mutableStateOf(initial?.host ?: "") }
    var port by remember { mutableStateOf((initial?.port ?: 22).toString()) }
    var user by remember { mutableStateOf(initial?.user ?: "") }
    var password by remember { mutableStateOf("") }
    var savePassword by remember { mutableStateOf(initial?.secret != null) }
    var error by remember { mutableStateOf<String?>(null) }

    fun save() {
        val err = validateConnection(host, port, user)
        if (err != null) {
            error = err
            return
        }
        val secret = when {
            !savePassword -> null
            password.isNotEmpty() -> SecretBox.encrypt(password)
            else -> initial?.secret
        }
        if (savePassword && secret == null) {
            error = "Введите пароль или снимите галочку «Сохранить пароль»"
            return
        }
        onSave(Connection(id = initial?.id ?: UUID.randomUUID().toString(), name = name.trim(), host = host.trim(), port = port.toInt(), user = user.trim(), secret = secret))
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(if (initial == null) "Новое подключение" else "Изменить подключение") },
                navigationIcon = { IconButton(onClick = onCancel) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Назад") } },
            )
        },
    ) { pad ->
        Column(
            Modifier.fillMaxSize().padding(pad).imePadding().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            OutlinedTextField(
                value = name, onValueChange = { name = it },
                label = { Text("Название (необязательно)") }, singleLine = true, modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = host, onValueChange = { host = it.trim() },
                label = { Text("Адрес") }, placeholder = { Text("192.168.1.10 или server.example.com") },
                singleLine = true, modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
            )
            OutlinedTextField(
                value = port, onValueChange = { v -> port = v.filter { it.isDigit() }.take(5) },
                label = { Text("Порт") }, singleLine = true, modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            )
            OutlinedTextField(
                value = user, onValueChange = { user = it.trim() },
                label = { Text("Пользователь") }, singleLine = true, modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, autoCorrectEnabled = false),
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                Checkbox(checked = savePassword, onCheckedChange = { savePassword = it })
                Text("Сохранить пароль", Modifier.clickable { savePassword = !savePassword })
            }
            if (savePassword) {
                OutlinedTextField(
                    value = password, onValueChange = { password = it },
                    label = { Text(if (initial?.secret != null) "Новый пароль (пусто — оставить прежний)" else "Пароль") },
                    singleLine = true, modifier = Modifier.fillMaxWidth(),
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                )
                Text(
                    "Пароль шифруется ключом из защищённого хранилища Android и не покидает телефон.",
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                Text(
                    "Пароль будет спрашиваться при каждом подключении.",
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            Button(onClick = { save() }, modifier = Modifier.fillMaxWidth()) { Text("Сохранить") }
        }
    }
}

// ---------------------------------------------------------------- терминал

private sealed interface Phase {
    data object Idle : Phase
    data object Connecting : Phase
    data object Connected : Phase
    data class Closed(val message: String?) : Phase
    data class NeedPassword(val error: String?) : Phase
    data class UnknownHost(val r: ConnectResult.UnknownHost, val password: String, val save: Boolean) : Phase
    data class ChangedHost(val r: ConnectResult.ChangedHost, val password: String, val save: Boolean) : Phase
}

@Composable
private fun TerminalScreen(conn: Connection, known: KnownHosts, onPasswordSaved: (String) -> Unit, onClose: () -> Unit) {
    val context = LocalContext.current
    val main = remember { Handler(Looper.getMainLooper()) }
    val web = remember { TermWebView(context) }
    val term = remember { TerminalController(web).also { it.setup() } }
    var ssh by remember { mutableStateOf<SshConnection?>(null) }
    var phase by remember { mutableStateOf<Phase>(Phase.Idle) }
    var ctrl by remember { mutableStateOf(false) }
    var askClose by remember { mutableStateOf(false) }

    fun start(password: String, save: Boolean) {
        ssh?.disconnect()
        val s = SshConnection(conn, known)
        s.listener = object : SshConnection.Listener {
            override fun onOutput(data: ByteArray) = term.write(data)
            override fun onClosed(message: String?) {
                main.post {
                    phase = Phase.Closed(message)
                    term.info("\r\n\u001b[33m[Соединение закрыто${message?.let { ": $it" } ?: ""}]\u001b[0m\r\n")
                }
            }
        }
        ssh = s
        phase = Phase.Connecting
        term.info("\u001b[90mПодключение к ${conn.address}…\u001b[0m\r\n")
        Thread({
            val r = s.connect(password, term.cols, term.rows)
            main.post {
                when (r) {
                    ConnectResult.Ok -> {
                        phase = Phase.Connected
                        if (save) onPasswordSaved(password)
                        // ввод с клавиатуры — сразу в терминал (а не в кнопки сверху)
                        web.requestFocus()
                        term.js("nad.focus()")
                    }
                    is ConnectResult.UnknownHost -> phase = Phase.UnknownHost(r, password, save)
                    is ConnectResult.ChangedHost -> phase = Phase.ChangedHost(r, password, save)
                    is ConnectResult.AuthFailed -> {
                        term.info("\u001b[31m${r.message}\u001b[0m\r\n")
                        phase = Phase.NeedPassword(r.message)
                    }
                    is ConnectResult.Failed -> {
                        term.info("\u001b[31m${r.message}\u001b[0m\r\n")
                        phase = Phase.Closed(r.message)
                    }
                }
            }
        }, "ssh-connect").start()
    }

    fun begin() {
        val saved = conn.secret
        val pw = saved?.let { SecretBox.decrypt(it) }
        phase = when {
            pw != null -> {
                start(pw, false)
                Phase.Connecting
            }
            saved != null -> Phase.NeedPassword("Сохранённый пароль не удалось расшифровать — введите его заново")
            else -> Phase.NeedPassword(null)
        }
    }

    fun showKeyboard() {
        web.requestFocus()
        term.js("nad.focus()")
        context.getSystemService(InputMethodManager::class.java)?.showSoftInput(web, InputMethodManager.SHOW_IMPLICIT)
    }

    LaunchedEffect(Unit) { begin() }
    // Отладочная сборка: смена состояния — в журнал (по нему ждёт проверка интерфейса в CI)
    LaunchedEffect(phase) { if (BuildConfig.DEBUG) Log.d("NAD", "состояние: ${phase::class.simpleName}") }
    DisposableEffect(Unit) {
        term.onInput = { data -> ssh?.send(data) }
        term.onResize = { c, r -> ssh?.resize(c, r) }
        term.onCtrlUsed = { ctrl = false }
        // Касание терминала: ввод — в терминал, клавиатура — на экран. С задержкой, чтобы сработать
        // после того, как страница обработает само касание.
        web.onTap = { main.postDelayed({ showKeyboard() }, 150) }
        term.onRendererGone = {
            ssh?.listener = null
            ssh?.disconnect()
            Toast.makeText(context, "Окно терминала закрыто системой. Откройте подключение снова.", Toast.LENGTH_LONG).show()
            onClose()
        }
        web.keepScreenOn = true
        onDispose {
            main.removeCallbacksAndMessages(null)
            ssh?.listener = null
            ssh?.disconnect()
            web.destroy()
        }
    }
    BackHandler {
        if (phase == Phase.Connected) askClose = true else onClose()
    }

    Column(Modifier.fillMaxSize().background(Bg).systemBarsPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = { if (phase == Phase.Connected) askClose = true else onClose() }) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "К списку подключений")
            }
            Column(Modifier.weight(1f)) {
                Text(conn.title, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Medium)
                val status = when (val p = phase) {
                    Phase.Connected -> "подключено · ${conn.address}"
                    Phase.Connecting, Phase.Idle -> "подключение…"
                    is Phase.Closed -> "отключено"
                    is Phase.NeedPassword -> "нужен пароль"
                    is Phase.UnknownHost, is Phase.ChangedHost -> "проверка ключа сервера"
                }
                Text(status, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            TextButton(onClick = { term.js("nad.font(-1)") }) { Text("A−") }
            TextButton(onClick = { term.js("nad.font(1)") }) { Text("A+") }
            IconButton(onClick = { showKeyboard() }) { Icon(Icons.Filled.Edit, contentDescription = "Клавиатура") }
        }
        AndroidView(factory = { web }, modifier = Modifier.weight(1f).fillMaxWidth())
        if (phase is Phase.Closed) {
            Row(Modifier.fillMaxWidth().padding(8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { begin() }, modifier = Modifier.weight(1f)) { Text("Переподключиться") }
                OutlinedButton(onClick = onClose, modifier = Modifier.weight(1f)) { Text("К списку") }
            }
        }
        KeyBar(
            ctrl = ctrl,
            onCtrl = {
                ctrl = !ctrl
                term.js("nad.setCtrl($ctrl)")
            },
            onKey = { seq -> ssh?.send(seq) },
            onArrow = { d -> term.js("nad.arrow('$d')") },
            onPaste = {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                val text = cm.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString()
                if (!text.isNullOrEmpty()) term.paste(text)
            },
        )
    }

    when (val p = phase) {
        is Phase.NeedPassword -> PasswordDialog(conn, p.error, onConnect = { pw, save -> start(pw, save) }, onCancel = onClose)
        is Phase.UnknownHost -> AlertDialog(
            onDismissRequest = {},
            title = { Text("Новый сервер") },
            text = {
                Text(
                    "К ${conn.host}:${conn.port} вы подключаетесь впервые. Отпечаток ключа сервера (${p.r.type}):\n\n" +
                        "${p.r.fingerprint}\n\n" +
                        "Если сомневаетесь, сверьте его на сервере: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub",
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    known.put(conn.host, conn.port, KnownHosts.Entry(p.r.type, p.r.fingerprint))
                    start(p.password, p.save)
                }) { Text("Доверять и подключиться") }
            },
            dismissButton = { TextButton(onClick = onClose) { Text("Отмена") } },
        )
        is Phase.ChangedHost -> AlertDialog(
            onDismissRequest = {},
            title = { Text("Ключ сервера изменился!", color = MaterialTheme.colorScheme.error) },
            text = {
                Text(
                    "Ключ ${conn.host}:${conn.port} не совпадает с сохранённым. Так бывает после переустановки сервера, " +
                        "но может означать и подмену (атаку «человек посередине»).\n\n" +
                        "Было: ${p.r.old}\nСейчас (${p.r.type}): ${p.r.new}\n\n" +
                        "Заменяйте ключ, только если точно знаете, почему он изменился.",
                )
            },
            confirmButton = { TextButton(onClick = onClose) { Text("Отмена") } },
            dismissButton = {
                TextButton(onClick = {
                    known.put(conn.host, conn.port, KnownHosts.Entry(p.r.type, p.r.new))
                    start(p.password, p.save)
                }) { Text("Заменить ключ", color = MaterialTheme.colorScheme.error) }
            },
        )
        else -> {}
    }
    if (askClose) {
        AlertDialog(
            onDismissRequest = { askClose = false },
            title = { Text("Отключиться?") },
            text = { Text("Подключение к ${conn.title} будет закрыто.") },
            confirmButton = {
                TextButton(onClick = {
                    askClose = false
                    ssh?.disconnect()
                    onClose()
                }) { Text("Отключиться") }
            },
            dismissButton = { TextButton(onClick = { askClose = false }) { Text("Остаться") } },
        )
    }
}

@Composable
private fun PasswordDialog(conn: Connection, error: String?, onConnect: (String, Boolean) -> Unit, onCancel: () -> Unit) {
    var pw by remember { mutableStateOf("") }
    var save by remember { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = {},
        title = { Text("Пароль") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(conn.address, fontFamily = FontFamily.Monospace)
                OutlinedTextField(
                    value = pw, onValueChange = { pw = it }, singleLine = true,
                    label = { Text("Пароль") },
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = save, onCheckedChange = { save = it })
                    Text("Сохранить пароль (зашифрованно)", Modifier.clickable { save = !save })
                }
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = { TextButton(onClick = { onConnect(pw, save) }, enabled = pw.isNotEmpty()) { Text("Подключиться") } },
        dismissButton = { TextButton(onClick = onCancel) { Text("Отмена") } },
    )
}

/** Клавиши, которых нет на экранной клавиатуре. */
@Composable
private fun KeyBar(ctrl: Boolean, onCtrl: () -> Unit, onKey: (String) -> Unit, onArrow: (String) -> Unit, onPaste: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().background(Color(0xFF111923)).horizontalScroll(rememberScrollState()).padding(4.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Key("Esc") { onKey("\u001b") }
        Key("Tab") { onKey("\t") }
        Key("Ctrl", active = ctrl) { onCtrl() }
        Key("↑") { onArrow("A") }
        Key("↓") { onArrow("B") }
        Key("←") { onArrow("D") }
        Key("→") { onArrow("C") }
        Key("⌫") { onKey("\u007f") }
        Key("|") { onKey("|") }
        Key("/") { onKey("/") }
        Key("-") { onKey("-") }
        Key("~") { onKey("~") }
        Key("Home") { onKey("\u001b[H") }
        Key("End") { onKey("\u001b[F") }
        Key("PgUp") { onKey("\u001b[5~") }
        Key("PgDn") { onKey("\u001b[6~") }
        Key("Вставить") { onPaste() }
    }
}

@Composable
private fun Key(label: String, active: Boolean = false, onClick: () -> Unit) {
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(6.dp),
        color = if (active) Accent else Color(0xFF1E2A38),
        contentColor = Color(0xFFE3E9F0),
    ) {
        Text(label, Modifier.padding(horizontal = 12.dp, vertical = 9.dp), fontSize = 14.sp, fontFamily = FontFamily.Monospace)
    }
}
