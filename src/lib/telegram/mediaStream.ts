import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import { logger } from "@/lib/logger";
import { requireEncryptionKey } from "../secure/e2ee";
import { uint8ToBase64 } from "../storage/downloadStreamWriter";
import type { TeleFileEncryption, TeleFileSegment } from "../types";
import { iteratePlainByteRange, resolveDownloadSegments } from "./downloader";

/** Download position is re-aimed when the player asks for data this far past the cursor. */
const SEEK_AHEAD_BYTES = 8 * 1024 * 1024;
/** Restarts are aligned down to this so Telegram part requests stay tidy. */
const RESTART_ALIGN_BYTES = 256 * 1024;

export interface MediaStreamSource {
  channelId: string;
  messageId: number;
  segments?: TeleFileSegment[];
  enc?: TeleFileEncryption;
  size: number;
  mime: string;
}

export interface MediaStreamHandle {
  /** URL for the `<video>` / `<audio>` element. */
  url: string;
  /** Loopback `http://127.0.0.1` URL that other apps (VLC, MX Player...) can open. */
  httpUrl: (fileName: string) => Promise<string>;
  /** Stops downloading; keeps the file in the preview cache when it finished. */
  close: () => Promise<boolean>;
}

export interface OpenMediaStreamOptions {
  source: MediaStreamSource;
  /** Preview-cache file name (same key the full-download path uses). */
  cacheKey: string;
  /** Where a completed stream is moved so later opens are instant. */
  finalPath: string;
  /** Called once if downloading fails for good. */
  onError?: (err: unknown) => void;
  /** Called once when every byte has been downloaded. */
  onComplete?: () => void;
}

/** True when the file can be served by byte range (size must be known). */
export function canStreamMedia(source: Pick<MediaStreamSource, "size" | "enc">): boolean {
  const total = source.enc?.plainSize ?? source.size;
  return typeof total === "number" && total > 0;
}

function newStreamId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

let rawWriteUnsupported = false;

async function writeStreamChunk(id: string, offset: number, chunk: Uint8Array): Promise<void> {
  if (!rawWriteUnsupported) {
    try {
      await invoke("media_stream_write", chunk, {
        headers: { "x-stream-id": id, "x-offset": String(offset) },
      });
      return;
    } catch (err) {
      // Some Android WebViews cannot send raw binary IPC bodies; use base64 from now on.
      logger.warn("[mediaStream] raw write failed, switching to base64:", err);
      rawWriteUnsupported = true;
    }
  }
  await invoke("media_stream_write_b64", {
    id,
    offset,
    dataB64: uint8ToBase64(chunk),
  });
}

function isAbort(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err as any)?.name === "AbortError"
  );
}

/**
 * Starts streaming a Telegram file into a sparse local file that the native
 * `tdstream://` protocol serves with HTTP range support. Playback can begin as
 * soon as the first part is downloaded and seeking jumps the download ahead.
 */
export async function openMediaStream(opts: OpenMediaStreamOptions): Promise<MediaStreamHandle> {
  const { source } = opts;

  let key: CryptoKey | null = null;
  if (source.enc && source.enc.v === 1) {
    key = await requireEncryptionKey(source.enc.s);
  }

  const { peer, segments, totalSize } = await resolveDownloadSegments(
    source.channelId,
    source.messageId,
    {
      segments: source.segments,
      enc: source.enc,
      plainSize: source.enc?.plainSize ?? source.size,
    }
  );
  if (totalSize <= 0) {
    throw new Error("Unknown media size, cannot stream.");
  }

  const id = newStreamId();
  let closed = false;
  let failed = false;
  let generation = 0;
  let controller: AbortController | null = null;
  let running = false;
  let runStart = 0;
  let cursor = 0;

  const fail = (err: unknown) => {
    if (closed || failed) return;
    failed = true;
    running = false;
    logger.warn("[mediaStream] download failed:", err);
    void invoke("media_stream_fail", {
      id,
      message: String(err instanceof Error ? err.message : err ?? "download failed"),
    }).catch(() => {});
    opts.onError?.(err);
  };

  /** Downloads sequentially from `from` to the end of the file. */
  const pump = async (from: number, signal: AbortSignal, myGeneration: number) => {
    let writeAt = from;
    for await (const chunk of iteratePlainByteRange({
      peer,
      segments,
      enc: source.enc,
      encryptionKey: key,
      plainTotal: totalSize,
      start: from,
      signal,
    })) {
      if (closed || signal.aborted || myGeneration !== generation) return;
      if (chunk.length === 0) continue;
      // Chunks are ~512 KiB already; write each one right away so playback starts early.
      await writeStreamChunk(id, writeAt, chunk);
      writeAt += chunk.length;
      cursor = writeAt;
    }
  };

  const run = async (from: number, c: AbortController, myGeneration: number) => {
    try {
      let pos = from;
      while (!closed && myGeneration === generation) {
        await pump(pos, c.signal, myGeneration);
        if (closed || myGeneration !== generation) return;
        // Reached the end of the file; fill any holes left by earlier seeks.
        const gap = await invoke<number | null>("media_stream_first_gap", { id });
        if (gap === null || gap === undefined) {
          opts.onComplete?.();
          break;
        }
        pos = gap;
        runStart = gap;
        cursor = gap;
      }
      if (myGeneration === generation) running = false;
    } catch (err) {
      if (closed || myGeneration !== generation || isAbort(err)) return;
      fail(err);
    }
  };

  const startFetch = (from: number) => {
    controller?.abort();
    const c = new AbortController();
    controller = c;
    generation += 1;
    runStart = from;
    cursor = from;
    running = true;
    void run(from, c, generation);
  };

  const needChannel = new Channel<{ offset: number }>();
  needChannel.onmessage = (msg) => {
    if (closed || failed) return;
    const offset = Math.max(0, Math.min(totalSize - 1, Number(msg?.offset) || 0));
    // The running download will reach this offset soon enough.
    if (running && offset >= runStart && offset <= cursor + SEEK_AHEAD_BYTES) return;
    startFetch(Math.floor(offset / RESTART_ALIGN_BYTES) * RESTART_ALIGN_BYTES);
  };

  await invoke("media_stream_open", {
    id,
    fileName: opts.cacheKey,
    totalSize,
    mime: source.mime,
    onNeed: needChannel,
  });

  startFetch(0);

  return {
    url: convertFileSrc(id, "tdstream"),
    httpUrl: (fileName: string) =>
      invoke<string>("media_stream_http_url", { id, name: fileName }),
    close: async () => {
      if (closed) return false;
      closed = true;
      controller?.abort();
      try {
        return await invoke<boolean>("media_stream_close", {
          id,
          finalPath: failed ? null : opts.finalPath,
        });
      } catch (err) {
        logger.warn("[mediaStream] close failed:", err);
        return false;
      }
    },
  };
}
