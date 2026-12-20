//! On-demand media streaming for the in-app video/audio player.
//!
//! The Telegram client lives in the WebView (GramJS), so Rust cannot fetch bytes
//! by itself. Instead:
//!
//! 1. JS calls `media_stream_open` which creates a sparse file of the final size
//!    and registers a session together with a `Channel` used for "I need bytes
//!    from offset X" requests.
//! 2. JS downloads plaintext bytes from Telegram and writes them at their offset
//!    with `media_stream_write` (the session tracks which byte ranges are valid).
//! 3. The `<video>` element loads `tdstream://localhost/<id>`. The custom
//!    protocol handler below answers HTTP `Range` requests from the sparse file,
//!    waiting until the requested bytes exist. If they are missing it asks JS
//!    (via the channel) to start downloading from there, so seeking works.
//! 4. When the whole file has been written, `media_stream_close` moves it into
//!    the preview cache so the next open is instant.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, UriSchemeContext, UriSchemeResponder};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;

/// Largest body returned for a single range request. The player simply asks again.
const MAX_RESPONSE_BYTES: u64 = 4 * 1024 * 1024;
/// A response is sent as soon as at least this much (or the whole request) is available.
const MIN_FIRST_BYTES: u64 = 256 * 1024;
/// Android aborts custom-protocol handlers after 30s, stay well below that.
const WAIT_TIMEOUT: Duration = Duration::from_secs(22);
/// How often the same missing offset is re-announced to JS while a request waits.
const NEED_RESEND_INTERVAL: Duration = Duration::from_secs(8);
const POLL_INTERVAL: Duration = Duration::from_millis(300);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NeedEvent {
    pub offset: u64,
}

struct Session {
    path: Mutex<PathBuf>,
    total: u64,
    mime: String,
    /// Sorted, merged, half-open `[start, end)` ranges that hold valid bytes.
    ranges: Mutex<Vec<(u64, u64)>>,
    notify: Notify,
    need: Channel<NeedEvent>,
    closed: AtomicBool,
    failed: Mutex<Option<String>>,
    writer: Mutex<Option<std::fs::File>>,
}

#[derive(Default)]
pub struct MediaStreams {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// Port of the loopback HTTP server used by external player apps.
    http_port: tokio::sync::Mutex<Option<u16>>,
}

impl MediaStreams {
    fn get(&self, id: &str) -> Option<Arc<Session>> {
        self.sessions.lock().ok()?.get(id).cloned()
    }
}

// ── Pure range bookkeeping (unit tested) ────────────────────────────────────

fn add_range(ranges: &mut Vec<(u64, u64)>, start: u64, end: u64) {
    if end <= start {
        return;
    }
    let mut out: Vec<(u64, u64)> = Vec::with_capacity(ranges.len() + 1);
    let mut s = start;
    let mut e = end;
    let mut placed = false;
    for &(rs, re) in ranges.iter() {
        if re < s {
            out.push((rs, re));
        } else if rs > e {
            if !placed {
                out.push((s, e));
                placed = true;
            }
            out.push((rs, re));
        } else {
            s = s.min(rs);
            e = e.max(re);
        }
    }
    if !placed {
        out.push((s, e));
    }
    *ranges = out;
}

/// End (exclusive) of the contiguous valid region that begins at `from`.
/// Returns `from` when `from` itself is not valid.
fn contiguous_end(ranges: &[(u64, u64)], from: u64) -> u64 {
    for &(rs, re) in ranges {
        if rs <= from && from < re {
            return re;
        }
    }
    from
}

/// First offset in `[from, to)` that is not valid, if any.
fn first_gap(ranges: &[(u64, u64)], from: u64, to: u64) -> Option<u64> {
    if from >= to {
        return None;
    }
    let end = contiguous_end(ranges, from);
    if end >= to {
        None
    } else {
        Some(end)
    }
}

fn is_complete(ranges: &[(u64, u64)], total: u64) -> bool {
    total == 0 || (ranges.len() == 1 && ranges[0].0 == 0 && ranges[0].1 >= total)
}

/// Parses a single `Range: bytes=...` header into an inclusive `(start, end)`.
/// `Err(())` means the range is unsatisfiable, `Ok(None)` means no usable header.
fn parse_range(header_value: Option<&str>, total: u64) -> Result<Option<(u64, Option<u64>)>, ()> {
    let Some(raw) = header_value else {
        return Ok(None);
    };
    let Some(spec) = raw.trim().strip_prefix("bytes=") else {
        return Ok(None);
    };
    let first = spec.split(',').next().unwrap_or("").trim();
    let Some((a, b)) = first.split_once('-') else {
        return Ok(None);
    };
    let (a, b) = (a.trim(), b.trim());
    if a.is_empty() {
        // Suffix range: last N bytes.
        let Ok(n) = b.parse::<u64>() else {
            return Ok(None);
        };
        if n == 0 || total == 0 {
            return Err(());
        }
        let start = total.saturating_sub(n);
        return Ok(Some((start, None)));
    }
    let Ok(start) = a.parse::<u64>() else {
        return Ok(None);
    };
    if start >= total {
        return Err(());
    }
    if b.is_empty() {
        return Ok(Some((start, None)));
    }
    let Ok(end) = b.parse::<u64>() else {
        return Ok(None);
    };
    if end < start {
        return Err(());
    }
    Ok(Some((start, Some(end))))
}

// ── Commands ────────────────────────────────────────────────────────────────

fn valid_stream_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[tauri::command]
pub async fn media_stream_open(
    app: AppHandle,
    id: String,
    file_name: String,
    total_size: u64,
    mime: String,
    on_need: Channel<NeedEvent>,
) -> Result<(), String> {
    if !valid_stream_id(&id) {
        return Err("Invalid media stream id.".to_string());
    }
    if total_size == 0 {
        return Err("Media stream needs a known file size.".to_string());
    }
    let root = crate::preview_cache_root(&app)?;
    let safe = crate::sanitize_preview_cache_filename(&file_name);
    // `.part` in the name keeps the existing cache cleanup able to reap leftovers.
    let path = root.join(format!("{safe}.{id}.stream.part"));

    let file = tauri::async_runtime::spawn_blocking({
        let path = path.clone();
        move || -> Result<std::fs::File, String> {
            let f = std::fs::OpenOptions::new()
                .create(true)
                .truncate(true)
                .read(true)
                .write(true)
                .open(&path)
                .map_err(|e| format!("Failed to create stream file: {e}"))?;
            f.set_len(total_size)
                .map_err(|e| format!("Failed to size stream file: {e}"))?;
            Ok(f)
        }
    })
    .await
    .map_err(|e| format!("media_stream_open join error: {e}"))??;

    let session = Arc::new(Session {
        path: Mutex::new(path),
        total: total_size,
        mime,
        ranges: Mutex::new(Vec::new()),
        notify: Notify::new(),
        need: on_need,
        closed: AtomicBool::new(false),
        failed: Mutex::new(None),
        writer: Mutex::new(Some(file)),
    });
    let streams = app.state::<MediaStreams>();
    streams
        .sessions
        .lock()
        .map_err(|_| "media stream registry poisoned".to_string())?
        .insert(id, session);
    Ok(())
}

fn write_at(session: &Session, offset: u64, bytes: &[u8]) -> Result<bool, String> {
    if bytes.is_empty() {
        return Ok(false);
    }
    if offset >= session.total {
        return Ok(false);
    }
    let max_len = (session.total - offset) as usize;
    let bytes = &bytes[..bytes.len().min(max_len)];
    {
        let mut guard = session
            .writer
            .lock()
            .map_err(|_| "media stream writer poisoned".to_string())?;
        let Some(file) = guard.as_mut() else {
            return Err("Media stream is closed.".to_string());
        };
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| format!("Stream seek failed: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("Stream write failed: {e}"))?;
    }
    let complete = {
        let mut ranges = session
            .ranges
            .lock()
            .map_err(|_| "media stream ranges poisoned".to_string())?;
        add_range(&mut ranges, offset, offset + bytes.len() as u64);
        is_complete(&ranges, session.total)
    };
    session.notify.notify_waiters();
    Ok(complete)
}

/// Raw binary write: body = bytes, headers `x-stream-id` and `x-offset`.
#[tauri::command]
pub async fn media_stream_write(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    let headers = request.headers();
    let id = headers
        .get("x-stream-id")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "Missing x-stream-id header.".to_string())?
        .to_string();
    let offset: u64 = headers
        .get("x-offset")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| "Missing or invalid x-offset header.".to_string())?;
    let bytes: Vec<u8> = match request.body() {
        tauri::ipc::InvokeBody::Raw(raw) => raw.clone(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("Expected raw binary payload for media_stream_write.".to_string());
        }
    };
    let session = app
        .state::<MediaStreams>()
        .get(&id)
        .ok_or_else(|| "Unknown media stream.".to_string())?;
    tauri::async_runtime::spawn_blocking(move || write_at(&session, offset, &bytes))
        .await
        .map_err(|e| format!("media_stream_write join error: {e}"))?
}

/// Base64 fallback for WebViews that reject raw binary IPC bodies.
#[tauri::command]
pub async fn media_stream_write_b64(
    app: AppHandle,
    id: String,
    offset: u64,
    data_b64: String,
) -> Result<bool, String> {
    let bytes = crate::decode_base64(&data_b64)?;
    let session = app
        .state::<MediaStreams>()
        .get(&id)
        .ok_or_else(|| "Unknown media stream.".to_string())?;
    tauri::async_runtime::spawn_blocking(move || write_at(&session, offset, &bytes))
        .await
        .map_err(|e| format!("media_stream_write_b64 join error: {e}"))?
}

/// First byte offset that has not been downloaded yet (`None` when complete).
#[tauri::command]
pub fn media_stream_first_gap(app: AppHandle, id: String) -> Result<Option<u64>, String> {
    let session = app
        .state::<MediaStreams>()
        .get(&id)
        .ok_or_else(|| "Unknown media stream.".to_string())?;
    let ranges = session
        .ranges
        .lock()
        .map_err(|_| "media stream ranges poisoned".to_string())?;
    Ok(first_gap(&ranges, 0, session.total))
}

/// Marks the stream as failed so any waiting player requests return an error.
#[tauri::command]
pub fn media_stream_fail(app: AppHandle, id: String, message: String) {
    if let Some(session) = app.state::<MediaStreams>().get(&id) {
        if let Ok(mut failed) = session.failed.lock() {
            *failed = Some(message);
        }
        session.notify.notify_waiters();
    }
}

/// Ends the session. When the file is complete and `final_path` is given, it is
/// moved there (the preview cache) and `true` is returned; otherwise the partial
/// file is deleted.
#[tauri::command]
pub async fn media_stream_close(
    app: AppHandle,
    id: String,
    final_path: Option<String>,
) -> Result<bool, String> {
    let removed = {
        let streams = app.state::<MediaStreams>();
        let mut map = streams
            .sessions
            .lock()
            .map_err(|_| "media stream registry poisoned".to_string())?;
        map.remove(&id)
    };
    let Some(session) = removed else {
        return Ok(false);
    };
    session.closed.store(true, Ordering::SeqCst);
    session.notify.notify_waiters();

    tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        if let Ok(mut writer) = session.writer.lock() {
            if let Some(file) = writer.take() {
                let _ = file.sync_all();
            }
        }
        let complete = session
            .ranges
            .lock()
            .map(|r| is_complete(&r, session.total))
            .unwrap_or(false);
        let partial = session
            .path
            .lock()
            .map(|p| p.clone())
            .map_err(|_| "media stream path poisoned".to_string())?;
        match (complete, final_path) {
            (true, Some(dest)) => {
                let dest = PathBuf::from(dest);
                let _ = std::fs::remove_file(&dest);
                if std::fs::rename(&partial, &dest).is_err() {
                    // Cross-device or locked: fall back to copy + delete.
                    std::fs::copy(&partial, &dest)
                        .map_err(|e| format!("Failed to store streamed file: {e}"))?;
                    let _ = std::fs::remove_file(&partial);
                }
                Ok(true)
            }
            _ => {
                let _ = std::fs::remove_file(&partial);
                Ok(false)
            }
        }
    })
    .await
    .map_err(|e| format!("media_stream_close join error: {e}"))?
}

// ── `tdstream://` protocol handler ──────────────────────────────────────────

fn simple_response(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CACHE_CONTROL, "no-store")
        .body(message.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub fn handle_protocol<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app: AppHandle<R> = ctx.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let range = request
            .headers()
            .get(header::RANGE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("-")
            .to_string();
        let started = Instant::now();
        let response = serve(&app, &request).await;
        eprintln!(
            "[tdstream] {} range={} -> {} ({} bytes, {} ms)",
            request.method(),
            range,
            response.status().as_u16(),
            response.body().len(),
            started.elapsed().as_millis()
        );
        responder.respond(response);
    });
}

async fn serve<R: Runtime>(app: &AppHandle<R>, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let method = request.method().clone();
    if method == Method::OPTIONS {
        return Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "range")
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }
    if method != Method::GET && method != Method::HEAD {
        return simple_response(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
    }

    let id = request.uri().path().trim_matches('/').to_string();
    if !valid_stream_id(&id) {
        return simple_response(StatusCode::NOT_FOUND, "not found");
    }
    let Some(session) = app.state::<MediaStreams>().get(&id) else {
        return simple_response(StatusCode::NOT_FOUND, "stream not found");
    };
    let total = session.total;

    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());
    let parsed = match parse_range(range_header, total) {
        Ok(r) => r,
        Err(()) => {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(Vec::new())
                .unwrap_or_else(|_| Response::new(Vec::new()));
        }
    };
    let (start, req_end) = parsed.unwrap_or((0, None));

    let last_byte = total - 1;
    let want_end = req_end
        .unwrap_or(last_byte)
        .min(last_byte)
        .min(start.saturating_add(MAX_RESPONSE_BYTES - 1));
    let min_end = want_end.min(start.saturating_add(MIN_FIRST_BYTES - 1));

    if method == Method::HEAD {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, session.mime.as_str())
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, total.to_string())
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    // Wait until the first part of the requested range exists.
    let deadline = Instant::now() + WAIT_TIMEOUT;
    let mut last_need: Option<Instant> = None;
    let available_end = loop {
        if session.closed.load(Ordering::SeqCst) {
            return simple_response(StatusCode::GONE, "stream closed");
        }
        if let Ok(failed) = session.failed.lock() {
            if let Some(msg) = failed.as_ref() {
                return simple_response(StatusCode::BAD_GATEWAY, msg);
            }
        }

        let (avail, gap) = {
            let Ok(ranges) = session.ranges.lock() else {
                return simple_response(StatusCode::INTERNAL_SERVER_ERROR, "state poisoned");
            };
            (
                contiguous_end(&ranges, start),
                first_gap(&ranges, start, min_end + 1),
            )
        };

        let Some(gap) = gap else {
            break avail;
        };

        if last_need.map_or(true, |t| t.elapsed() >= NEED_RESEND_INTERVAL) {
            eprintln!("[tdstream] need offset {gap}");
            let _ = session.need.send(NeedEvent { offset: gap });
            last_need = Some(Instant::now());
        }
        if Instant::now() >= deadline {
            return simple_response(StatusCode::GATEWAY_TIMEOUT, "timed out waiting for data");
        }
        let _ = tokio::time::timeout(POLL_INTERVAL, session.notify.notified()).await;
    };

    let end_exclusive = available_end.min(want_end + 1);
    let len = (end_exclusive - start) as usize;
    let path = match session.path.lock() {
        Ok(p) => p.clone(),
        Err(_) => return simple_response(StatusCode::INTERNAL_SERVER_ERROR, "state poisoned"),
    };
    let read = tauri::async_runtime::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
        let mut f = std::fs::File::open(&path)?;
        f.seek(SeekFrom::Start(start))?;
        let mut buf = vec![0u8; len];
        f.read_exact(&mut buf)?;
        Ok(buf)
    })
    .await;
    let body = match read {
        Ok(Ok(b)) => b,
        _ => return simple_response(StatusCode::INTERNAL_SERVER_ERROR, "read failed"),
    };

    Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_TYPE, session.mime.as_str())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(
            header::CONTENT_RANGE,
            format!("bytes {}-{}/{}", start, end_exclusive - 1, total),
        )
        .header(header::CONTENT_LENGTH, body.len().to_string())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}


// ── Loopback HTTP server for external player apps (VLC, MX Player, ...) ─────
//
// Unlike the WebView protocol above, external players expect the response to
// cover the whole requested range, so the body is streamed to the socket while
// data keeps arriving instead of being cut off after a few megabytes.

const HTTP_READ_CHUNK: u64 = 1024 * 1024;
const HTTP_STALL_TIMEOUT: Duration = Duration::from_secs(180);

fn sanitize_url_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' })
        .collect();
    if cleaned.is_empty() {
        "video".to_string()
    } else {
        cleaned
    }
}

/// Starts (once) the loopback server and returns the URL external apps can open.
#[tauri::command]
pub async fn media_stream_http_url(app: AppHandle, id: String, name: String) -> Result<String, String> {
    if !valid_stream_id(&id) {
        return Err("Invalid media stream id.".to_string());
    }
    let streams = app.state::<MediaStreams>();
    if streams.get(&id).is_none() {
        return Err("Unknown media stream.".to_string());
    }
    let mut guard = streams.http_port.lock().await;
    let port = match *guard {
        Some(port) => port,
        None => {
            let listener = TcpListener::bind(("127.0.0.1", 0))
                .await
                .map_err(|e| format!("Failed to start local stream server: {e}"))?;
            let port = listener
                .local_addr()
                .map_err(|e| format!("Failed to read stream server address: {e}"))?
                .port();
            *guard = Some(port);
            let server_app = app.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    match listener.accept().await {
                        Ok((socket, _)) => {
                            let conn_app = server_app.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = handle_http_connection(conn_app, socket).await;
                            });
                        }
                        Err(_) => tokio::time::sleep(Duration::from_millis(200)).await,
                    }
                }
            });
            port
        }
    };
    Ok(format!("http://127.0.0.1:{port}/{id}/{}", sanitize_url_name(&name)))
}

async fn write_status_only(socket: &mut TcpStream, status: &str) -> std::io::Result<()> {
    let head = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    socket.write_all(head.as_bytes()).await?;
    socket.shutdown().await
}

async fn handle_http_connection(app: AppHandle, mut socket: TcpStream) -> std::io::Result<()> {
    // Read the request head.
    let mut buf: Vec<u8> = Vec::with_capacity(2048);
    let mut tmp = [0u8; 2048];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > 16 * 1024 {
            return write_status_only(&mut socket, "431 Request Header Fields Too Large").await;
        }
        let n = match tokio::time::timeout(Duration::from_secs(15), socket.read(&mut tmp)).await {
            Ok(Ok(0)) | Err(_) => return Ok(()),
            Ok(Ok(n)) => n,
            Ok(Err(e)) => return Err(e),
        };
        buf.extend_from_slice(&tmp[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    let range_value = lines
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("range"))
        .map(|(_, v)| v.trim().to_string());

    if method != "GET" && method != "HEAD" {
        return write_status_only(&mut socket, "405 Method Not Allowed").await;
    }
    let path = target.split('?').next().unwrap_or("");
    let id = path.trim_start_matches('/').split('/').next().unwrap_or("").to_string();
    if !valid_stream_id(&id) {
        return write_status_only(&mut socket, "404 Not Found").await;
    }
    let Some(session) = app.state::<MediaStreams>().get(&id) else {
        return write_status_only(&mut socket, "404 Not Found").await;
    };
    let total = session.total;

    let parsed = match parse_range(range_value.as_deref(), total) {
        Ok(r) => r,
        Err(()) => {
            let head = format!(
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            socket.write_all(head.as_bytes()).await?;
            return socket.shutdown().await;
        }
    };
    let (start, end, partial) = match parsed {
        Some((s, e)) => (s, e.unwrap_or(total - 1).min(total - 1), true),
        None => (0, total - 1, false),
    };
    let len = end - start + 1;

    let status_line = if partial { "206 Partial Content" } else { "200 OK" };
    let mut head = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: {}\r\nAccept-Ranges: bytes\r\nContent-Length: {len}\r\nConnection: close\r\n",
        session.mime
    );
    if partial {
        head.push_str(&format!("Content-Range: bytes {start}-{end}/{total}\r\n"));
    }
    head.push_str("\r\n");
    socket.write_all(head.as_bytes()).await?;
    if method == "HEAD" {
        return socket.shutdown().await;
    }

    let mut pos = start;
    let mut last_progress = Instant::now();
    let mut last_need: Option<Instant> = None;
    while pos <= end {
        if session.closed.load(Ordering::SeqCst) {
            break;
        }
        if session.failed.lock().map(|f| f.is_some()).unwrap_or(true) {
            break;
        }
        let avail_end = match session.ranges.lock() {
            Ok(r) => contiguous_end(&r, pos),
            Err(_) => break,
        };
        if avail_end <= pos {
            if last_need.map_or(true, |t| t.elapsed() >= NEED_RESEND_INTERVAL) {
                eprintln!("[tdstream/http] need offset {pos}");
                let _ = session.need.send(NeedEvent { offset: pos });
                last_need = Some(Instant::now());
            }
            if last_progress.elapsed() > HTTP_STALL_TIMEOUT {
                break;
            }
            let _ = tokio::time::timeout(POLL_INTERVAL, session.notify.notified()).await;
            continue;
        }
        let chunk_end = avail_end.min(end + 1).min(pos + HTTP_READ_CHUNK);
        let want = (chunk_end - pos) as usize;
        let path = match session.path.lock() {
            Ok(p) => p.clone(),
            Err(_) => break,
        };
        let read = tauri::async_runtime::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
            let mut f = std::fs::File::open(&path)?;
            f.seek(SeekFrom::Start(pos))?;
            let mut data = vec![0u8; want];
            f.read_exact(&mut data)?;
            Ok(data)
        })
        .await;
        let Ok(Ok(data)) = read else { break };
        if socket.write_all(&data).await.is_err() {
            // The player went away (seek or closed).
            return Ok(());
        }
        pos += data.len() as u64;
        last_progress = Instant::now();
    }
    let _ = socket.shutdown().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_range_merges_and_orders() {
        let mut r = Vec::new();
        add_range(&mut r, 10, 20);
        add_range(&mut r, 30, 40);
        assert_eq!(r, vec![(10, 20), (30, 40)]);
        add_range(&mut r, 20, 30);
        assert_eq!(r, vec![(10, 40)]);
        add_range(&mut r, 0, 5);
        assert_eq!(r, vec![(0, 5), (10, 40)]);
        add_range(&mut r, 3, 12);
        assert_eq!(r, vec![(0, 40)]);
        add_range(&mut r, 50, 60);
        add_range(&mut r, 45, 46);
        assert_eq!(r, vec![(0, 40), (45, 46), (50, 60)]);
    }

    #[test]
    fn gaps_and_completion() {
        let r = vec![(0, 10), (20, 30)];
        assert_eq!(contiguous_end(&r, 0), 10);
        assert_eq!(contiguous_end(&r, 5), 10);
        assert_eq!(contiguous_end(&r, 10), 10);
        assert_eq!(first_gap(&r, 0, 30), Some(10));
        assert_eq!(first_gap(&r, 0, 10), None);
        assert_eq!(first_gap(&r, 15, 25), Some(15));
        assert_eq!(first_gap(&r, 20, 30), None);
        assert!(!is_complete(&r, 30));
        assert!(is_complete(&[(0, 30)], 30));
        assert!(!is_complete(&[], 30));
    }

    #[test]
    fn range_header_parsing() {
        assert_eq!(parse_range(None, 100), Ok(None));
        assert_eq!(parse_range(Some("bytes=0-"), 100), Ok(Some((0, None))));
        assert_eq!(parse_range(Some("bytes=10-19"), 100), Ok(Some((10, Some(19)))));
        assert_eq!(parse_range(Some("bytes=-30"), 100), Ok(Some((70, None))));
        assert_eq!(parse_range(Some("bytes=100-"), 100), Err(()));
        assert_eq!(parse_range(Some("bytes=20-10"), 100), Err(()));
        assert_eq!(parse_range(Some("items=1-2"), 100), Ok(None));
    }

    #[test]
    fn stream_id_validation() {
        assert!(valid_stream_id("abc-123_DEF"));
        assert!(!valid_stream_id(""));
        assert!(!valid_stream_id("../etc"));
        assert!(!valid_stream_id("a b"));
    }
}
