package com.uproxe.netadmindesk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UtilTest {
    @Test
    fun fingerprintLikeOpenSsh() {
        // SHA-256 от «abc» в Base64 без «=» — так OpenSSH печатает отпечатки (ssh-keygen -lf)
        assertEquals("SHA256:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0", sha256Fingerprint("abc".toByteArray()))
    }

    @Test
    fun validation() {
        assertNull(validateConnection("192.168.1.10", "22", "admin"))
        assertNull(validateConnection("server.example.com", "2222", "root"))
        assertEquals("Укажите адрес сервера", validateConnection(" ", "22", "admin"))
        assertEquals("В адресе сервера не должно быть пробелов", validateConnection("a b", "22", "admin"))
        assertEquals("Порт — число от 1 до 65535", validateConnection("h", "0", "admin"))
        assertEquals("Порт — число от 1 до 65535", validateConnection("h", "70000", "admin"))
        assertEquals("Порт — число от 1 до 65535", validateConnection("h", "", "admin"))
        assertEquals("Укажите пользователя", validateConnection("h", "22", ""))
    }

    @Test
    fun errorsInRussian() {
        assertEquals("Неверный логин или пароль", humanizeSshError("Auth fail for methods 'password'", "h"))
        assertEquals("Неверный логин или пароль", humanizeSshError("SSH_MSG_DISCONNECT: 2 Too many authentication failures ", "h"))
        assertTrue(humanizeSshError("java.net.ConnectException: Connection refused", "h").startsWith("Сервер отказал"))
        assertEquals("Адрес не найден: srv", humanizeSshError("java.net.UnknownHostException: srv", "srv"))
        assertTrue(humanizeSshError("timeout: socket is not established", "h").startsWith("Сервер не отвечает"))
        assertEquals("что-то другое", humanizeSshError("что-то другое", "h"))
    }
}
