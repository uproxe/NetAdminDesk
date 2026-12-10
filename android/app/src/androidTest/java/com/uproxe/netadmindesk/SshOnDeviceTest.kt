package com.uproxe.netadmindesk

import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Проверка на настоящем Android (в CI — эмулятор) против настоящего OpenSSH:
 * алгоритмы JSch с Bouncy Castle, проверка ключа сервера, вход, команда, неверный пароль,
 * подмена ключа, шифрование пароля ключом AndroidKeyStore.
 * Адрес сервера — аргументы sshHost и sshPort (по умолчанию 10.0.2.2:2222 — компьютер, на котором запущен эмулятор).
 */
@RunWith(AndroidJUnit4::class)
class SshOnDeviceTest {
    private val args = InstrumentationRegistry.getArguments()
    private val host = args.getString("sshHost") ?: "10.0.2.2"
    private val port = (args.getString("sshPort") ?: "2222").toInt()
    private val ctx = InstrumentationRegistry.getInstrumentation().targetContext
    private val password = "nad-ci-only-password"

    @Test
    fun sshFullFlow() {
        ctx.getSharedPreferences("known_hosts", 0).edit().clear().commit()
        val known = KnownHosts(ctx)
        val conn = Connection(name = "ci", host = host, port = port, user = "nad")

        // 1. Сервер неизвестен — подключение останавливается и показывает отпечаток
        val r1 = SshConnection(conn, known).connect(password, 80, 24)
        assertTrue("ожидался новый ключ сервера, получено: $r1", r1 is ConnectResult.UnknownHost)
        r1 as ConnectResult.UnknownHost
        Log.i("NAD", "ключ сервера: ${r1.type} ${r1.fingerprint}")
        assertTrue(r1.fingerprint.startsWith("SHA256:"))
        known.put(host, port, KnownHosts.Entry(r1.type, r1.fingerprint))

        // 2. Ключ известен — вход по паролю, терминал отвечает на команду
        val out = StringBuffer()
        val got = CountDownLatch(1)
        val ssh = SshConnection(conn, known)
        ssh.listener = object : SshConnection.Listener {
            override fun onOutput(data: ByteArray) {
                out.append(String(data, Charsets.UTF_8))
                if (out.contains("nad-ok-42")) got.countDown()
            }

            override fun onClosed(message: String?) {}
        }
        assertEquals(ConnectResult.Ok, ssh.connect(password, 80, 24))
        ssh.send("echo nad-ok-\$((40+2)); echo \$TERM; stty size\n")
        assertTrue("нет ответа на команду, вывод: $out", got.await(20, TimeUnit.SECONDS))
        Thread.sleep(500)
        Log.i("NAD", "вывод: $out")
        assertTrue("тип терминала: $out", out.contains("xterm-256color"))
        assertTrue("размер терминала: $out", out.contains("24 80"))
        ssh.disconnect()

        // 3. Неверный пароль
        val r3 = SshConnection(conn, known).connect("wrong-password", 80, 24)
        assertTrue("ожидалась ошибка входа, получено: $r3", r3 is ConnectResult.AuthFailed)

        // 4. Ключ сервера не совпадает с сохранённым — подключение останавливается
        known.put(host, port, KnownHosts.Entry(r1.type, "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"))
        val r4 = SshConnection(conn, known).connect(password, 80, 24)
        assertTrue("ожидалась смена ключа, получено: $r4", r4 is ConnectResult.ChangedHost)

        // 5. Пароль шифруется и расшифровывается ключом из AndroidKeyStore
        val box = SecretBox.encrypt("пароль-123")
        assertNotEquals("пароль-123", box)
        assertEquals("пароль-123", SecretBox.decrypt(box))
    }
}
