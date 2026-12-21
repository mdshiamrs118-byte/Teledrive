package com.teledrive.rs118

import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.os.CancellationSignal
import android.os.Handler
import android.os.HandlerThread
import android.os.ParcelFileDescriptor
import android.os.ProxyFileDescriptorCallback
import android.os.storage.StorageManager
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import android.system.ErrnoException
import android.system.OsConstants
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI

/**
 * Shows the user's TeleDrive files and folders in Android's Files app (and any
 * other app that uses the system document picker), read-only.
 *
 * Listing comes from a JSON snapshot written by the web layer. File contents are
 * streamed on demand through the app's loopback stream server.
 */
class TeleDriveDocumentsProvider : DocumentsProvider() {

  private data class Entry(
    val id: String,
    val name: String,
    val parent: String,
    val isDir: Boolean,
    val size: Long,
    val mime: String,
    val mtime: Long
  )

  private class Index(
    val byId: Map<String, Entry>,
    val children: Map<String, List<Entry>>
  )

  @Volatile private var cachedIndex: Index? = null
  @Volatile private var cachedStamp: Long = -1L
  @Volatile private var cachedPath: String = ""

  override fun onCreate(): Boolean = true

  private fun indexFile(): File? {
    val ctx = context ?: return null
    val path = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString(PREF_INDEX_PATH, null)
      ?: return null
    return File(path)
  }

  @Synchronized
  private fun index(): Index {
    val file = indexFile()
    if (file == null || !file.exists()) {
      return Index(emptyMap(), emptyMap())
    }
    val stamp = file.lastModified() xor file.length()
    val current = cachedIndex
    if (current != null && stamp == cachedStamp && file.path == cachedPath) {
      return current
    }
    val parsed = try {
      parseIndex(file.readText())
    } catch (_: Exception) {
      current ?: Index(emptyMap(), emptyMap())
    }
    cachedIndex = parsed
    cachedStamp = stamp
    cachedPath = file.path
    return parsed
  }

  private fun parseIndex(json: String): Index {
    val arr = JSONObject(json).optJSONArray("entries")
    val byId = HashMap<String, Entry>()
    val children = HashMap<String, MutableList<Entry>>()
    if (arr != null) {
      for (i in 0 until arr.length()) {
        val o = arr.optJSONObject(i) ?: continue
        val isDir = o.optInt("dir", 0) == 1
        val entry = Entry(
          id = o.optString("id"),
          name = o.optString("name"),
          parent = o.optString("parent", ROOT_DOC),
          isDir = isDir,
          size = o.optLong("size", 0L),
          mime = if (isDir) Document.MIME_TYPE_DIR else o.optString("mime", "application/octet-stream")
            .ifBlank { "application/octet-stream" },
          mtime = o.optLong("mtime", 0L)
        )
        if (entry.id.isBlank()) continue
        byId[entry.id] = entry
        children.getOrPut(entry.parent) { ArrayList() }.add(entry)
      }
    }
    return Index(byId, children)
  }

  private fun resolveRootProjection(projection: Array<String>?): Array<String> =
    projection ?: DEFAULT_ROOT_PROJECTION

  private fun resolveDocumentProjection(projection: Array<String>?): Array<String> =
    projection ?: DEFAULT_DOCUMENT_PROJECTION

  override fun queryRoots(projection: Array<String>?): Cursor {
    val cursor = MatrixCursor(resolveRootProjection(projection))
    val ctx = context ?: return cursor
    cursor.newRow().apply {
      add(Root.COLUMN_ROOT_ID, ROOT_ID)
      add(Root.COLUMN_DOCUMENT_ID, ROOT_DOC)
      add(Root.COLUMN_TITLE, "TeleDrive")
      add(Root.COLUMN_SUMMARY, "Telegram cloud storage")
      add(Root.COLUMN_FLAGS, Root.FLAG_SUPPORTS_IS_CHILD)
      add(Root.COLUMN_ICON, R.mipmap.ic_launcher)
      add(Root.COLUMN_MIME_TYPES, "*/*")
    }
    return cursor
  }

  private fun addRow(cursor: MatrixCursor, entry: Entry) {
    cursor.newRow().apply {
      add(Document.COLUMN_DOCUMENT_ID, entry.id)
      add(Document.COLUMN_DISPLAY_NAME, entry.name)
      add(Document.COLUMN_MIME_TYPE, entry.mime)
      add(Document.COLUMN_SIZE, if (entry.isDir) null else entry.size)
      add(Document.COLUMN_LAST_MODIFIED, if (entry.mtime > 0) entry.mtime else null)
      add(Document.COLUMN_FLAGS, 0)
    }
  }

  private fun addRootRow(cursor: MatrixCursor) {
    cursor.newRow().apply {
      add(Document.COLUMN_DOCUMENT_ID, ROOT_DOC)
      add(Document.COLUMN_DISPLAY_NAME, "TeleDrive")
      add(Document.COLUMN_MIME_TYPE, Document.MIME_TYPE_DIR)
      add(Document.COLUMN_SIZE, null)
      add(Document.COLUMN_LAST_MODIFIED, null)
      add(Document.COLUMN_FLAGS, 0)
    }
  }

  override fun queryDocument(documentId: String, projection: Array<String>?): Cursor {
    val cursor = MatrixCursor(resolveDocumentProjection(projection))
    if (documentId == ROOT_DOC) {
      addRootRow(cursor)
      return cursor
    }
    val entry = index().byId[documentId] ?: throw FileNotFoundException("No such document: $documentId")
    addRow(cursor, entry)
    return cursor
  }

  override fun queryChildDocuments(
    parentDocumentId: String,
    projection: Array<String>?,
    sortOrder: String?
  ): Cursor {
    val cursor = MatrixCursor(resolveDocumentProjection(projection))
    index().children[parentDocumentId]?.forEach { addRow(cursor, it) }
    val ctx = context
    if (ctx != null) {
      cursor.setNotificationUri(
        ctx.contentResolver,
        DocumentsContract.buildChildDocumentsUri(ctx.packageName + AUTHORITY_SUFFIX, parentDocumentId)
      )
    }
    return cursor
  }

  override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean {
    val idx = index()
    var current: String? = documentId
    var guard = 0
    while (current != null && guard++ < 64) {
      if (current == parentDocumentId) return true
      current = if (current == ROOT_DOC) null else idx.byId[current]?.parent
    }
    return false
  }

  override fun openDocument(
    documentId: String,
    mode: String,
    signal: CancellationSignal?
  ): ParcelFileDescriptor {
    if (mode.any { it == 'w' || it == 'a' }) {
      throw FileNotFoundException("TeleDrive files are read-only here.")
    }
    val entry = index().byId[documentId] ?: throw FileNotFoundException("No such document: $documentId")
    if (entry.isDir) throw FileNotFoundException("Is a directory")
    if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.O) {
      throw FileNotFoundException("Opening TeleDrive files needs Android 8 or newer.")
    }
    val ctx = context ?: throw FileNotFoundException("No context")
    val fileId = entry.id.removePrefix("f:")
    val (requestId, result) = DocumentsBridge.openStream(ctx, fileId)
    val storage = ctx.getSystemService(Context.STORAGE_SERVICE) as StorageManager
    return storage.openProxyFileDescriptor(
      ParcelFileDescriptor.MODE_READ_ONLY,
      StreamCallback(requestId, result.url, result.size),
      callbackHandler()
    )
  }

  @android.annotation.TargetApi(android.os.Build.VERSION_CODES.O)
  private class StreamCallback(
    private val requestId: String,
    private val url: String,
    private val size: Long
  ) : ProxyFileDescriptorCallback() {

    private val host: String
    private val port: Int
    private val path: String

    init {
      if (url.isBlank()) {
        host = ""
        port = 0
        path = ""
      } else {
        val uri = URI(url)
        host = uri.host ?: "127.0.0.1"
        port = uri.port
        path = uri.rawPath ?: "/"
      }
    }

    override fun onGetSize(): Long = size

    override fun onRead(offset: Long, size: Int, data: ByteArray): Int {
      if (url.isBlank() || offset >= this.size) return 0
      val want = minOf(size.toLong(), this.size - offset).toInt()
      if (want <= 0) return 0
      try {
        return readRange(offset, want, data)
      } catch (_: IOException) {
        throw ErrnoException("onRead", OsConstants.EIO)
      }
    }

    private fun readRange(offset: Long, want: Int, out: ByteArray): Int {
      Socket().use { socket ->
        socket.connect(InetSocketAddress(host, port), 5_000)
        socket.soTimeout = 90_000
        val request = "GET $path HTTP/1.1\r\nHost: $host:$port\r\n" +
          "Range: bytes=$offset-${offset + want - 1}\r\nConnection: close\r\n\r\n"
        socket.getOutputStream().apply {
          write(request.toByteArray(Charsets.US_ASCII))
          flush()
        }
        val input = BufferedInputStream(socket.getInputStream(), 64 * 1024)
        val status = readLine(input)
        val code = status.split(" ").getOrNull(1)?.toIntOrNull() ?: throw IOException("Bad response")
        var contentLength = -1L
        while (true) {
          val line = readLine(input)
          if (line.isEmpty()) break
          val idx = line.indexOf(':')
          if (idx > 0 && line.substring(0, idx).trim().equals("content-length", ignoreCase = true)) {
            contentLength = line.substring(idx + 1).trim().toLongOrNull() ?: -1L
          }
        }
        if (code == 416) return 0
        if (code != 206 && code != 200) throw IOException("HTTP $code")
        val limit = if (contentLength in 0 until want.toLong()) contentLength.toInt() else want
        var total = 0
        while (total < limit) {
          val n = input.read(out, total, limit - total)
          if (n < 0) break
          total += n
        }
        return total
      }
    }

    private fun readLine(input: InputStream): String {
      val sb = StringBuilder()
      while (true) {
        val b = input.read()
        if (b < 0) break
        if (b == '\n'.code) break
        if (b != '\r'.code) sb.append(b.toChar())
        if (sb.length > 8192) throw IOException("Header too long")
      }
      return sb.toString()
    }

    override fun onRelease() {
      DocumentsBridge.closeStream(requestId)
    }
  }

  companion object {
    const val ROOT_ID = "teledrive"
    const val ROOT_DOC = "d:/"
    const val AUTHORITY_SUFFIX = ".documents"
    const val PREFS_NAME = "teledrive_native_prefs"
    const val PREF_INDEX_PATH = "docs_index_path"
    const val PREF_KEEP_RUNNING = "docs_keep_running"

    private val DEFAULT_ROOT_PROJECTION = arrayOf(
      Root.COLUMN_ROOT_ID,
      Root.COLUMN_FLAGS,
      Root.COLUMN_ICON,
      Root.COLUMN_TITLE,
      Root.COLUMN_SUMMARY,
      Root.COLUMN_DOCUMENT_ID,
      Root.COLUMN_MIME_TYPES
    )

    private val DEFAULT_DOCUMENT_PROJECTION = arrayOf(
      Document.COLUMN_DOCUMENT_ID,
      Document.COLUMN_MIME_TYPE,
      Document.COLUMN_DISPLAY_NAME,
      Document.COLUMN_LAST_MODIFIED,
      Document.COLUMN_FLAGS,
      Document.COLUMN_SIZE
    )

    private val handlerThread: HandlerThread by lazy {
      HandlerThread("teledrive-docs").also { it.start() }
    }

    private fun callbackHandler(): Handler = Handler(handlerThread.looper)
  }
}
