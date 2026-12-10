package com.uproxe.netadmindesk

import com.jcraft.jsch.ChannelShell
import com.jcraft.jsch.HostKey
import com.jcraft.jsch.HostKeyRepository
import com.jcraft.jsch.JSch
import com.jcraft.jsch.JSchException
import com.jcraft.jsch.Session
import com.jcraft.jsch.UIKeyboardInteractive
import com.jcraft.jsch.UserInfo
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.Executors

sealed class ConnectResult {
    data object Ok : ConnectResult()
    /** Сервер подключается впервые — нужен ответ пользователя: доверять ли ключу. */
    data class UnknownHost(val type: String, val fingerprint: String) : ConnectResult()
    /** Ключ сервера не совпал с сохранённым — возможна подмена. */
    data class ChangedHost(val type: String, val old: String, val new: String) : ConnectResult()
    data class AuthFailed(val message: String) : ConnectResult()
    data class Failed(val message: String) : ConnectResult()
}

/**
 * SSH-подключение с терминалом (shell + PTY). Ключ сервера проверяется всегда:
 * неизвестный или изменившийся ключ останавливает подключение до решения пользователя.
 */
class SshConnection(private val conn: Connection, private val known: KnownHosts) {
    companion object {
        init {
            // На Android нет встроенных в Java 11/15 алгоритмов X25519 и Ed25519 — их даёт Bouncy Castle
            JSch.setConfig("xdh", "com.jcraft.jsch.bc.XDH")
            JSch.setConfig("keypairgen.eddsa", "com.jcraft.jsch.bc.KeyPairGenEdDSA")
            JSch.setConfig("ssh-ed25519", "com.jcraft.jsch.bc.SignatureEd25519")
            JSch.setConfig("ssh-ed448", "com.jcraft.jsch.bc.SignatureEd448")
        }
    }

    interface Listener {
        fun onOutput(data: ByteArray)
        fun onClosed(message: String?)
    }

    @Volatile var listener: Listener? = null
    @Volatile var connected = false
        private set

    private var session: Session? = null
    private var channel: ChannelShell? = null
    private var out: OutputStream? = null
    private val writer = Executors.newSingleThreadExecutor()
    @Volatile private var closing = false

    /** Хранилище ключей для JSch: сверяет ключ сервера с сохранённым и запоминает, что увидело. */
    private inner class Repo : HostKeyRepository {
        @Volatile var seenType: String? = null
        @Volatile var seenFingerprint: String? = null

        override fun check(host: String?, key: ByteArray?): Int {
            if (key == null) return HostKeyRepository.NOT_INCLUDED
            seenType = try { HostKey(host ?: conn.host, key).type } catch (e: Exception) { "ключ" }
            val fp = sha256Fingerprint(key)
            seenFingerprint = fp
            val stored = known.get(conn.host, conn.port) ?: return HostKeyRepository.NOT_INCLUDED
            return if (stored.fingerprint == fp) HostKeyRepository.OK else HostKeyRepository.CHANGED
        }

        override fun add(hostkey: HostKey?, ui: UserInfo?) {}
        override fun remove(host: String?, type: String?) {}
        override fun remove(host: String?, type: String?, key: ByteArray?) {}
        override fun getKnownHostsRepositoryID(): String = "NetAdminDesk"
        override fun getHostKey(): Array<HostKey> = emptyArray()
        override fun getHostKey(host: String?, type: String?): Array<HostKey> = emptyArray()
    }

    /**
     * Ответы на запросы сервера: пароль (в том числе для keyboard-interactive). Каждый способ
     * получает пароль один раз — иначе при неверном пароле JSch повторял бы его до отказа сервера
     * «Too many authentication failures».
     */
    private class Prompts(private val password: String) : UserInfo, UIKeyboardInteractive {
        private var passwordAsked = false
        private var interactiveAsked = false
        override fun getPassphrase(): String? = null
        override fun getPassword(): String = password
        override fun promptPassword(message: String?): Boolean {
            if (passwordAsked) return false
            passwordAsked = true
            return true
        }
        override fun promptPassphrase(message: String?): Boolean = false
        override fun promptYesNo(message: String?): Boolean = false
        override fun showMessage(message: String?) {}
        override fun promptKeyboardInteractive(
            destination: String?,
            name: String?,
            instruction: String?,
            prompt: Array<String>?,
            echo: BooleanArray?,
        ): Array<String>? {
            if (interactiveAsked) return null
            interactiveAsked = true
            return Array(prompt?.size ?: 0) { password }
        }
    }

    /** Подключение. Блокирует поток — вызывать только в фоне. */
    fun connect(password: String, cols: Int, rows: Int): ConnectResult {
        val repo = Repo()
        val jsch = JSch()
        jsch.setHostKeyRepository(repo)
        val s: Session
        try {
            s = jsch.getSession(conn.user, conn.host, conn.port)
            s.setPassword(password)
            s.userInfo = Prompts(password)
            s.setConfig("StrictHostKeyChecking", "yes")
            s.setConfig("PreferredAuthentications", "password,keyboard-interactive")
            s.setConfig("MaxAuthTries", "2")
            s.serverAliveInterval = 30000
            s.connect(15000)
        } catch (e: JSchException) {
            val msg = e.message ?: e.toString()
            val type = repo.seenType
            val fp = repo.seenFingerprint
            if (type != null && fp != null) {
                val stored = known.get(conn.host, conn.port)
                if (stored == null) return ConnectResult.UnknownHost(type, fp)
                if (stored.fingerprint != fp) return ConnectResult.ChangedHost(type, stored.fingerprint, fp)
            }
            val text = humanizeSshError(msg, conn.host)
            val lower = msg.lowercase()
            val auth = "auth fail" in lower || "auth cancel" in lower || "too many authentication failures" in lower
            return if (auth) ConnectResult.AuthFailed(text) else ConnectResult.Failed(text)
        } catch (e: Exception) {
            return ConnectResult.Failed(humanizeSshError(e.message ?: e.toString(), conn.host))
        }
        return try {
            val ch = s.openChannel("shell") as ChannelShell
            ch.setPtyType("xterm-256color", cols, rows, 0, 0)
            val input = ch.inputStream
            out = ch.outputStream
            ch.connect(10000)
            session = s
            channel = ch
            connected = true
            Thread({ readLoop(input) }, "ssh-read").start()
            ConnectResult.Ok
        } catch (e: Exception) {
            s.disconnect()
            ConnectResult.Failed(humanizeSshError(e.message ?: e.toString(), conn.host))
        }
    }

    private fun readLoop(input: InputStream) {
        val buf = ByteArray(16384)
        var error: String? = null
        try {
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                if (n > 0) listener?.onOutput(buf.copyOf(n))
            }
        } catch (e: Exception) {
            if (!closing) error = humanizeSshError(e.message ?: e.toString(), conn.host)
        }
        connected = false
        if (!closing) listener?.onClosed(error)
        disconnect()
    }

    private fun background(block: () -> Unit) {
        try {
            writer.execute(block)
        } catch (_: Exception) {
            // уже отключено
        }
    }

    fun send(text: String) = send(text.toByteArray(Charsets.UTF_8))

    fun send(bytes: ByteArray) {
        if (!connected) return
        background {
            try {
                out?.write(bytes)
                out?.flush()
            } catch (_: Exception) {
            }
        }
    }

    fun resize(cols: Int, rows: Int) {
        if (!connected) return
        background {
            try {
                channel?.setPtySize(cols, rows, 0, 0)
            } catch (_: Exception) {
            }
        }
    }

    fun disconnect() {
        if (closing) return
        closing = true
        connected = false
        background {
            try { channel?.disconnect() } catch (_: Exception) {}
            try { session?.disconnect() } catch (_: Exception) {}
        }
        writer.shutdown()
    }
}
