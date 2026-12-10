package com.uproxe.netadmindesk

import java.security.MessageDigest
import java.util.Base64

/** Отпечаток ключа сервера в том же виде, что у OpenSSH: «SHA256:…» (Base64 без «=»). */
fun sha256Fingerprint(key: ByteArray): String =
    "SHA256:" + Base64.getEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256").digest(key))

/** Проверка полей подключения; null — всё верно, иначе текст ошибки. */
fun validateConnection(host: String, port: String, user: String): String? {
    if (host.isBlank()) return "Укажите адрес сервера"
    if (host.any { it.isWhitespace() }) return "В адресе сервера не должно быть пробелов"
    val p = port.toIntOrNull() ?: return "Порт — число от 1 до 65535"
    if (p !in 1..65535) return "Порт — число от 1 до 65535"
    if (user.isBlank()) return "Укажите пользователя"
    return null
}

/** Понятный текст ошибки подключения вместо сообщений библиотеки. */
fun humanizeSshError(message: String, host: String): String {
    val m = message.lowercase()
    return when {
        "auth fail" in m || "auth cancel" in m || "too many authentication failures" in m -> "Неверный логин или пароль"
        "unknownhostexception" in m || "unable to resolve" in m -> "Адрес не найден: $host"
        "connection refused" in m -> "Сервер отказал в подключении — порт закрыт или SSH не запущен"
        "timed out" in m || "timeout" in m -> "Сервер не отвечает — истекло время ожидания"
        "no route to host" in m -> "Нет маршрута до сервера $host"
        "network is unreachable" in m || "enetunreach" in m -> "Нет сети"
        "algorithm negotiation fail" in m -> "Нет общих алгоритмов шифрования с сервером ($message)"
        "channel open failure" in m -> "Сервер отказал в новом канале SSH (лимит MaxSessions на сервере)"
        else -> message
    }
}
