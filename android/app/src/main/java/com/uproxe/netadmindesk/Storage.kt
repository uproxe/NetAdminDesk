package com.uproxe.netadmindesk

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Сохранённое подключение. Пароль хранится только зашифрованным (см. SecretBox). */
data class Connection(
    val id: String = UUID.randomUUID().toString(),
    val name: String,
    val host: String,
    val port: Int = 22,
    val user: String,
    /** Зашифрованный пароль (Base64) или null — пароль спрашивается при подключении. */
    val secret: String? = null,
) {
    val title: String get() = name.ifBlank { host }
    val address: String get() = if (port == 22) "$user@$host" else "$user@$host:$port"
}

/** Список подключений — JSON-файл в личной папке приложения. */
class ConnectionStore(context: Context) {
    private val file = File(context.filesDir, "connections.json")

    fun load(): List<Connection> = try {
        if (!file.exists()) emptyList() else {
            val arr = JSONArray(file.readText())
            (0 until arr.length()).map { i ->
                val o = arr.getJSONObject(i)
                Connection(
                    id = o.getString("id"),
                    name = o.optString("name"),
                    host = o.getString("host"),
                    port = o.optInt("port", 22),
                    user = o.getString("user"),
                    secret = if (o.has("secret")) o.getString("secret") else null,
                )
            }
        }
    } catch (e: Exception) {
        emptyList()
    }

    fun save(list: List<Connection>) {
        val arr = JSONArray()
        for (c in list) {
            val o = JSONObject()
                .put("id", c.id)
                .put("name", c.name)
                .put("host", c.host)
                .put("port", c.port)
                .put("user", c.user)
            if (c.secret != null) o.put("secret", c.secret)
            arr.put(o)
        }
        val tmp = File(file.parentFile, "connections.json.tmp")
        tmp.writeText(arr.toString())
        if (!tmp.renameTo(file)) {
            file.writeText(arr.toString())
            tmp.delete()
        }
    }
}

/**
 * Шифрование паролей ключом AES-256 из защищённого хранилища Android (AndroidKeyStore).
 * Ключ нельзя извлечь из телефона, поэтому зашифрованный пароль бесполезен на другом устройстве.
 */
object SecretBox {
    private const val ALIAS = "netadmindesk-secrets"

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return gen.generateKey()
    }

    fun encrypt(plain: String): String {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        val ct = c.doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(c.iv + ct, Base64.NO_WRAP)
    }

    /** null — расшифровать не удалось (например, ключ удалён при сбросе настроек безопасности). */
    fun decrypt(box: String): String? = try {
        val all = Base64.decode(box, Base64.NO_WRAP)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, all, 0, 12))
        String(c.doFinal(all, 12, all.size - 12), Charsets.UTF_8)
    } catch (e: Exception) {
        null
    }
}

/** Известные ключи серверов (как known_hosts): «адрес:порт» → тип и отпечаток SHA256. */
class KnownHosts(context: Context) {
    data class Entry(val type: String, val fingerprint: String)

    private val prefs = context.getSharedPreferences("known_hosts", Context.MODE_PRIVATE)
    private fun key(host: String, port: Int) = "${host.lowercase()}:$port"

    fun get(host: String, port: Int): Entry? {
        val v = prefs.getString(key(host, port), null) ?: return null
        val i = v.indexOf(' ')
        return if (i <= 0) null else Entry(v.substring(0, i), v.substring(i + 1))
    }

    fun put(host: String, port: Int, e: Entry) {
        prefs.edit().putString(key(host, port), "${e.type} ${e.fingerprint}").apply()
    }
}
