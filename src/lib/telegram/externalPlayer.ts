import { toast } from "sonner";
import { invoke } from "@tauri-apps/api/core";
import { logger } from "@/lib/logger";
import { pushAndroidTransferState } from "@/lib/runtime/androidBackground";
import type { TeleFile } from "@/lib/types";
import { canStreamMedia, openMediaStream, type MediaStreamHandle } from "./mediaStream";

declare global {
  interface Window {
    TeleDriveAndroidPlayer?: {
      openVideoStream?: (url: string, title: string, mime: string) => boolean;
    };
  }
}

/** Only one external stream is kept alive; starting another replaces it. */
let current: MediaStreamHandle | null = null;

function setKeepAlive(active: boolean, title: string): void {
  pushAndroidTransferState({
    active,
    title: "Streaming video",
    body: title,
    progress: 0,
    indeterminate: true,
    kind: "download",
    summaryTitle: "",
    summaryBody: "",
  });
}

export function isExternalPlayerSupported(): boolean {
  return typeof window !== "undefined" && typeof window.TeleDriveAndroidPlayer?.openVideoStream === "function";
}

/**
 * Streams a Telegram video to another app (VLC, MX Player, ...) through a
 * loopback HTTP URL. The download keeps running in the background while that
 * app plays it, and a seek in the player jumps the download ahead.
 */
export async function openFileInExternalPlayer(
  file: TeleFile,
  mime: string
): Promise<boolean> {
  const bridge = window.TeleDriveAndroidPlayer;
  if (!bridge?.openVideoStream) return false;
  if (!canStreamMedia(file)) {
    toast.error("This file can't be streamed (unknown size).");
    return false;
  }

  if (current) {
    const previous = current;
    current = null;
    void previous.close();
  }

  const safeName = file.name.replace(/[/\\?%*:|"<>]/g, "_").trim() || "preview.bin";
  const cacheKey = `${file.id}_${safeName}`;
  try {
    const finalPath = await invoke<string>("get_preview_cache_path", { fileName: cacheKey });
    const handle = await openMediaStream({
      source: {
        channelId: file.channelId,
        messageId: file.messageId,
        segments: file.segments,
        enc: file.enc,
        size: file.size,
        mime,
      },
      cacheKey,
      finalPath,
      onError: (err) => {
        setKeepAlive(false, file.name);
        toast.error(`Streaming stopped: ${String((err as any)?.message ?? err).slice(0, 120)}`);
      },
      // Fully downloaded: the foreground service is no longer needed.
      onComplete: () => setKeepAlive(false, file.name),
    });
    current = handle;
    const url = await handle.httpUrl(safeName);
    setKeepAlive(true, file.name);
    return bridge.openVideoStream(url, file.name, mime);
  } catch (err) {
    logger.warn("[externalPlayer] failed to start stream:", err);
    toast.error(`Could not start streaming: ${String((err as any)?.message ?? err).slice(0, 120)}`);
    return false;
  }
}
