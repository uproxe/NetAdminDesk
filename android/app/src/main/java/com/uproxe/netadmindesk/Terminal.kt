package com.uproxe.netadmindesk

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.util.Base64
import android.util.Log
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import kotlin.math.abs

/**
 * WebView для терминала. Клавиатура открывается в режиме без подсказок и автозамены:
 * буквы уходят на сервер сразу, а не после окончания слова.
 */
@SuppressLint("ViewConstructor")
class TermWebView(context: Context) : WebView(context) {
    /** Короткое касание без прокрутки (после него ввод возвращается в терминал и открывается клавиатура). */
    var onTap: () -> Unit = {}
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private var downX = 0f
    private var downY = 0f
    private var downAt = 0L

    /** Размер области терминала изменился (раскладка окна, клавиатура, поворот). */
    var onSize: () -> Unit = {}

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (w > 0 && h > 0) onSize()
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        val handled = super.onTouchEvent(e)
        when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = e.x
                downY = e.y
                downAt = e.eventTime
            }
            MotionEvent.ACTION_UP ->
                if (abs(e.x - downX) < slop && abs(e.y - downY) < slop && e.eventTime - downAt < 500) onTap()
        }
        return handled
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
        val ic = super.onCreateInputConnection(outAttrs)
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT or
            InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or
            InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        outAttrs.imeOptions = outAttrs.imeOptions or EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN
        return ic
    }
}

/** Связь терминала (xterm.js в WebView) с приложением: вывод сервера, ввод, размер экрана. */
class TerminalController(private val web: WebView) {
    @Volatile var onInput: (String) -> Unit = {}
    @Volatile var onResize: (Int, Int) -> Unit = { _, _ -> }
    @Volatile var onCtrlUsed: () -> Unit = {}
    @Volatile var onRendererGone: () -> Unit = {}
    @Volatile var onReady: () -> Unit = {}
    @Volatile var cols = 80
        private set
    @Volatile var rows = 24
        private set

    private val main = Handler(Looper.getMainLooper())
    private val lock = Any()
    private val pending = ByteArrayOutputStream()
    private var flushPosted = false
    private var ready = false

    @SuppressLint("SetJavaScriptEnabled")
    fun setup() {
        (web as? TermWebView)?.onSize = { main.postDelayed({ if (ready) web.evaluateJavascript("nad.fit()", null) }, 50) }
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = false
        web.settings.allowContentAccess = false
        web.settings.allowFileAccess = false
        web.setBackgroundColor(0xFF0A0E13.toInt())
        web.isVerticalScrollBarEnabled = false
        web.isHorizontalScrollBarEnabled = false
        // Страница терминала — только из ресурсов приложения; переходы на другие адреса запрещены
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

            // Система может закрыть процесс отрисовки WebView (нехватка памяти, сбой). Без этого
            // обработчика Android закрывает всё приложение; с ним закрывается только окно терминала.
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                Log.w("NAD", "процесс отрисовки терминала завершён (сбой: ${detail.didCrash()})")
                main.post { onRendererGone() }
                return true
            }
        }
        web.addJavascriptInterface(Bridge(), "NAD")
        web.loadUrl("file:///android_asset/terminal/terminal.html")
    }

    inner class Bridge {
        @JavascriptInterface fun input(data: String) {
            if (BuildConfig.DEBUG) Log.d("NAD", "ввод в терминале: ${data.length} симв.")
            onInput(data)
        }

        /** Только отладочная сборка: события клавиатуры в терминале — в журнал (logcat, тег NAD). */
        @JavascriptInterface fun debug(): Boolean = BuildConfig.DEBUG

        @JavascriptInterface fun log(msg: String) {
            if (BuildConfig.DEBUG) Log.d("NAD", "js: $msg")
        }

        @JavascriptInterface fun resize(c: Int, r: Int) {
            if (c <= 0 || r <= 0) return
            if (c == cols && r == rows) return
            cols = c
            rows = r
            onResize(c, r)
        }

        @JavascriptInterface fun ready() {
            main.post {
                ready = true
                flush()
                onReady()
            }
        }

        @JavascriptInterface fun ctrlUsed() {
            main.post { onCtrlUsed() }
        }
    }

    /** Вывод сервера; можно вызывать из любого потока — отправка в терминал пачками. */
    fun write(data: ByteArray) {
        synchronized(lock) {
            pending.write(data)
            if (!flushPosted) {
                flushPosted = true
                main.post { flush() }
            }
        }
    }

    private fun flush() {
        val bytes = synchronized(lock) {
            flushPosted = false
            if (!ready) return
            val b = pending.toByteArray()
            pending.reset()
            b
        }
        var i = 0
        while (i < bytes.size) {
            val end = minOf(bytes.size, i + 256 * 1024)
            val b64 = Base64.encodeToString(bytes, i, end - i, Base64.NO_WRAP)
            web.evaluateJavascript("nad.write('$b64')", null)
            i = end
        }
    }

    /** Служебный текст в терминале (не от сервера) — в общей очереди вывода, порядок сохраняется. */
    fun info(text: String) = write(text.toByteArray(Charsets.UTF_8))

    /** Текст для вставки (с учётом режима вставки, который включают редакторы). */
    fun paste(text: String) = js("nad.paste(${JSONObject.quote(text)})")

    fun js(code: String) {
        main.post { web.evaluateJavascript(code, null) }
    }
}
