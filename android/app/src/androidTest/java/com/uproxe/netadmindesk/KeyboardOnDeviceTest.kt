package com.uproxe.netadmindesk

import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.KeyEvent
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Набор текста экранной клавиатурой: клавиатура телефона передаёт текст не нажатиями клавиш,
 * а через InputConnection (commitText). Тест делает то же самое с полем ввода терминала
 * и проверяет, что команда дошла до настоящего OpenSSH и выполнилась.
 */
@RunWith(AndroidJUnit4::class)
class KeyboardOnDeviceTest {
    private val args = InstrumentationRegistry.getArguments()
    private val host = args.getString("sshHost") ?: "10.0.2.2"
    private val port = (args.getString("sshPort") ?: "2222").toInt()
    private val ctx = InstrumentationRegistry.getInstrumentation().targetContext
    private val password = "nad-ci-only-password"

    @Test
    fun softKeyboardTextReachesServer() {
        // Ключ сервера — доверенный (проверка ключа покрыта в SshOnDeviceTest)
        ctx.getSharedPreferences("known_hosts", 0).edit().clear().commit()
        val known = KnownHosts(ctx)
        val conn = Connection(name = "ci", host = host, port = port, user = "nad")
        val first = SshConnection(conn, known).connect(password, 80, 24)
        assertTrue("ожидался новый ключ сервера: $first", first is ConnectResult.UnknownHost)
        first as ConnectResult.UnknownHost
        known.put(host, port, KnownHosts.Entry(first.type, first.fingerprint))

        val scenario = ActivityScenario.launch(MainActivity::class.java)
        lateinit var web: TermWebView
        lateinit var term: TerminalController
        val pageReady = CountDownLatch(1)
        scenario.onActivity { act ->
            web = TermWebView(act)
            term = TerminalController(web)
            term.onReady = { pageReady.countDown() }
            act.setContentView(web)
            term.setup()
        }
        assertTrue("страница терминала не загрузилась", pageReady.await(30, TimeUnit.SECONDS))

        val out = StringBuffer()
        val got = CountDownLatch(1)
        val ssh = SshConnection(conn, known)
        ssh.listener = object : SshConnection.Listener {
            override fun onOutput(data: ByteArray) {
                term.write(data)
                out.append(String(data, Charsets.UTF_8))
                if (out.contains("ime-42") && out.contains("word-42")) got.countDown()
            }

            override fun onClosed(message: String?) {}
        }
        term.onInput = { ssh.send(it) }
        assertEquals(ConnectResult.Ok, ssh.connect(password, 80, 24))
        Thread.sleep(1500)

        // Фокус в терминал, как после касания
        scenario.onActivity {
            web.requestFocus()
            web.evaluateJavascript("nad.focus()", null)
        }
        Thread.sleep(800)

        var ic: InputConnection? = null
        scenario.onActivity { ic = web.onCreateInputConnection(EditorInfo()) }
        assertNotNull("у терминала нет поля ввода для клавиатуры", ic)
        val conn2 = ic!!
        val h = conn2.handler ?: Handler(Looper.getMainLooper())
        fun onIme(action: () -> Unit) {
            val done = CountDownLatch(1)
            h.post {
                action()
                done.countDown()
            }
            assertTrue(done.await(10, TimeUnit.SECONDS))
        }
        fun enter() = onIme {
            conn2.sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER))
            conn2.sendKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
        }
        // 1) По одной букве — так обычно передаёт текст клавиатура в поле без подсказок
        for (ch in "echo ime-\$((40+2))") {
            onIme { conn2.commitText(ch.toString(), 1) }
            Thread.sleep(40)
        }
        enter()
        Thread.sleep(500)
        // 2) Слово целиком и сразу «Ввод»
        onIme { conn2.commitText("echo word-\$((40+2))", 1) }
        enter()
        val ok = got.await(20, TimeUnit.SECONDS)
        Log.i("NAD", "вывод после ввода с экранной клавиатуры: $out")
        ssh.disconnect()
        scenario.close()
        assertTrue("текст с экранной клавиатуры не дошёл до сервера", ok)
    }
}
