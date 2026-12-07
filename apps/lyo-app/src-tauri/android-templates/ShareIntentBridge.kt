package com.lyo.app

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.enableEdgeToEdge
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.util.UUID
import java.util.concurrent.Executors
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : TauriActivity() {
    private var shareWebView: WebView? = null
    private external fun initRustls(context: android.content.Context)

    companion object {
        init { System.loadLibrary("lyo_app_lib") }
    }


    override fun onCreate(savedInstanceState: Bundle?) {
        initRustls(applicationContext)
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) acceptShare(intent)
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        shareWebView = webView
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        acceptShare(intent)
    }

    override fun onDestroy() {
        shareWebView = null
        super.onDestroy()
    }

    private fun acceptShare(intent: Intent) {
        ShareIntentBridge.enqueue(this, intent) { error ->
            if (error != null) {
                Toast.makeText(this, error, Toast.LENGTH_LONG).show()
            } else {
                shareWebView?.evaluateJavascript(
                    "window.dispatchEvent(new Event('lyo-pending-share'))",
                    null
                )
            }
        }
    }
}

internal object ShareIntentBridge {
    private const val MAX_ATTACHMENT_BYTES = 50L * 1024 * 1024
    private const val MAX_MANIFEST_BYTES = 1024 * 1024
    private val worker = Executors.newSingleThreadExecutor()

    fun enqueue(activity: Activity, incoming: Intent, notify: (String?) -> Unit) {
        if (incoming.action != Intent.ACTION_SEND &&
            incoming.action != Intent.ACTION_SEND_MULTIPLE) return
        val intent = Intent(incoming)
        worker.execute {
            val error = try {
                persist(activity, intent)
                null
            } catch (_: OversizedAttachment) {
                "附件不能超过 50 MiB"
            } catch (_: Exception) {
                "无法保存分享内容"
            }
            activity.runOnUiThread { notify(error) }
        }
    }

    @Suppress("DEPRECATION")
    private fun uris(intent: Intent, clips: ClipData?): Set<Uri> {
        val streams = when (intent.action) {
            Intent.ACTION_SEND_MULTIPLE ->
                intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
            else -> listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
        }
        val clipped = (0 until (clips?.itemCount ?: 0)).mapNotNull { clips?.getItemAt(it)?.uri }
        return (streams + clipped).filter { it.scheme == "content" }.toSet()
    }

    private fun persist(activity: Activity, intent: Intent) {
        val clips = intent.clipData
        val title = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
            ?: intent.getCharSequenceExtra(Intent.EXTRA_TITLE)?.toString()
        val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
            ?: (0 until (clips?.itemCount ?: 0)).mapNotNull { clips?.getItemAt(it)?.text }
                .joinToString("\n").ifBlank { null }
        val url = text?.trim()?.takeIf { value ->
            !value.any(Char::isWhitespace) && Uri.parse(value).scheme?.lowercase() in setOf("http", "https")
        }
        val streams = uris(intent, clips)
        if (text.isNullOrBlank() && streams.isEmpty()) throw IOException("Empty share")
        val directory = File(activity.filesDir, "Lyo/pending-share")
        if (!directory.isDirectory && !directory.mkdirs()) throw IOException("Queue unavailable")
        val id = "${System.currentTimeMillis()}-${UUID.randomUUID().toString().replace("-", "")}"
        val files = mutableListOf<File>()
        try {
            val resolver = activity.contentResolver
            val attachments = JSONArray()
            streams.forEachIndexed { index, uri ->
                val file = File(directory, "$id-$index.blob")
                val temporary = File(directory, "${file.name}.tmp")
                files.add(temporary)
                files.add(file)
                resolver.openInputStream(uri)?.use { input ->
                    FileOutputStream(temporary).use { output ->
                        val buffer = ByteArray(64 * 1024)
                        var written = 0L
                        while (true) {
                            val size = input.read(buffer)
                            if (size < 0) break
                            written += size
                            if (written > MAX_ATTACHMENT_BYTES) throw OversizedAttachment()
                            output.write(buffer, 0, size)
                        }
                        output.fd.sync()
                    }
                } ?: throw IOException("Attachment is unreadable")
                Files.move(temporary.toPath(), file.toPath(), ATOMIC_MOVE)
                val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                    ?.use { if (it.moveToFirst()) it.getString(0) else null } ?: "attachment"
                attachments.put(JSONObject()
                    .put("file", file.name)
                    .put("name", name)
                    .put("mime", resolver.getType(uri) ?: intent.type ?: "application/octet-stream"))
            }
            val manifest = JSONObject()
                .put("title", title ?: JSONObject.NULL)
                .put("text", (if (url == null) text else null) ?: JSONObject.NULL)
                .put("url", url ?: JSONObject.NULL)
                .put("attachments", attachments)
                .toString().toByteArray(Charsets.UTF_8)
            if (manifest.size > MAX_MANIFEST_BYTES) throw IOException("Share text too long")
            val temporary = File(directory, "$id.json.tmp")
            files.add(temporary)
            FileOutputStream(temporary).use {
                it.write(manifest)
                it.fd.sync()
            }
            Files.move(temporary.toPath(), File(directory, "$id.json").toPath(), ATOMIC_MOVE)
        } catch (error: Exception) {
            files.forEach { it.delete() }
            throw error
        }
    }

    private class OversizedAttachment : IOException()
}
