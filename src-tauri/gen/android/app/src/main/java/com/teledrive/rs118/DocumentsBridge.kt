package com.teledrive.rs118

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import org.json.JSONObject
import java.io.FileNotFoundException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Lets the DocumentsProvider (which Android may call from any thread) ask the
 * TeleDrive web layer to start streaming a file. The Telegram client lives in the
 * WebView, so file contents are only available while the app is running.
 */
object DocumentsBridge {
  @Volatile
  var webView: WebView? = null

  data class OpenResult(val url: String, val size: Long, val error: String)

  private val latches = ConcurrentHashMap<String, CountDownLatch>()
  private val results = ConcurrentHashMap<String, OpenResult>()
  private val mainHandler = Handler(Looper.getMainLooper())

  /**
   * Returns the request id and the loopback stream URL for [fileId].
   * If the app UI was closed, tries to bring it back (best effort; Android may
   * block background launches) and keeps asking until the web layer answers.
   */
  fun openStream(context: Context, fileId: String): Pair<String, OpenResult> {
    val requestId = UUID.randomUUID().toString().replace("-", "")
    val latch = CountDownLatch(1)
    latches[requestId] = latch

    var launched = false
    val deadline = System.currentTimeMillis() + 60_000
    var arrived = false
    while (System.currentTimeMillis() < deadline) {
      val wv = webView
      if (wv == null) {
        if (!launched) {
          launched = true
          try {
            context.startActivity(
              Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
          } catch (_: Exception) {}
        }
      } else {
        mainHandler.post {
          wv.evaluateJavascript(
            "window.__teledriveDocsOpen && window.__teledriveDocsOpen(" +
              "${JSONObject.quote(requestId)}, ${JSONObject.quote(fileId)})",
            null
          )
        }
      }
      arrived = try {
        latch.await(1500, TimeUnit.MILLISECONDS)
      } catch (_: InterruptedException) {
        false
      }
      if (arrived) break
    }
    latches.remove(requestId)
    val result = results.remove(requestId)
    if (!arrived || result == null) {
      closeStream(requestId)
      throw FileNotFoundException(
        "TeleDrive is not running. Open the TeleDrive app once, leave it in the background (do not swipe it away) and try again."
      )
    }
    if (result.error.isNotBlank()) {
      throw FileNotFoundException(result.error)
    }
    return Pair(requestId, result)
  }

  /** Called by the web layer once the stream is ready (or failed). */
  fun onOpenResult(requestId: String, url: String, size: Long, error: String) {
    results[requestId] = OpenResult(url, size, error)
    latches[requestId]?.countDown()
  }

  fun closeStream(requestId: String) {
    val wv = webView ?: return
    mainHandler.post {
      wv.evaluateJavascript(
        "window.__teledriveDocsClose && window.__teledriveDocsClose(${JSONObject.quote(requestId)})",
        null
      )
    }
  }
}
