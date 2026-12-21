import { invoke } from "@tauri-apps/api/core";
import { logger } from "@/lib/logger";
import { normalizeFolderFullPath, normalizeFolderPath } from "@/lib/files/pathUtils";
import { finalizeDownloadFile, writeDownloadChunk } from "@/lib/storage/downloadStreamWriter";
import { pushAndroidTransferState } from "@/lib/runtime/androidBackground";
import { useFileStore } from "@/stores/fileStore";
import { openMediaStream, type MediaStreamHandle } from "@/lib/telegram/mediaStream";
import type { TeleFile } from "@/lib/types";

/**
 * Android "documents provider": exposes the TeleDrive index to the system Files
 * app. The native side (TeleDriveDocumentsProvider.kt) lists from a JSON snapshot
 * written here and asks this module to stream file contents on demand.
 */

interface AndroidDocumentsBridge {
  isSupported(): boolean;
  isEnabled(): boolean;
  setEnabled(enabled: boolean): boolean;
  setIndexPath(path: string): void;
  notifyChanged(): void;
  onOpenResult(requestId: string, url: string, size: number, error: string): void;
}

declare global {
  interface Window {
    TeleDriveAndroidDocuments?: AndroidDocumentsBridge;
    __teledriveDocsOpen?: (requestId: string, fileId: string) => void;
    __teledriveDocsClose?: (requestId: string) => void;
  }
}

const DIR_MIME = "inode/directory";
const SNAPSHOT_NAME = "documents_index.json";
const SNAPSHOT_DEBOUNCE_MS = 2000;
const KEEP_ALIVE_INTERVAL_MS = 20000;

function bridge(): AndroidDocumentsBridge | null {
  if (typeof window === "undefined") return null;
  const b = window.TeleDriveAndroidDocuments;
  return b && typeof b.setEnabled === "function" ? b : null;
}

export function isDocumentsProviderSupported(): boolean {
  const b = bridge();
  return !!b && b.isSupported();
}

interface SnapshotEntry {
  id: string;
  name: string;
  parent: string;
  dir: 0 | 1;
  size: number;
  mime: string;
  mtime: number;
}

/** Flattens the virtual folder tree into the entry list the native provider reads. */
export function buildDocumentsSnapshot(files: TeleFile[]): { v: 1; entries: SnapshotEntry[] } {
  const dirs = new Map<string, { mtime: number }>();
  const entries: SnapshotEntry[] = [];

  const addDirWithAncestors = (path: string, mtime: number) => {
    let current = normalizeFolderPath(path);
    while (current !== "/" && !dirs.has(current)) {
      dirs.set(current, { mtime });
      const idx = current.lastIndexOf("/");
      current = idx <= 0 ? "/" : current.slice(0, idx);
    }
  };

  for (const f of files) {
    if (f.trashed) continue;
    if (f.mime === DIR_MIME) {
      addDirWithAncestors(normalizeFolderFullPath(f.folderPath, f.name), f.uploadedAt || 0);
      continue;
    }
    const parent = normalizeFolderPath(f.folderPath);
    addDirWithAncestors(parent, f.uploadedAt || 0);
    entries.push({
      id: `f:${f.id}`,
      name: f.name,
      parent: `d:${parent}`,
      dir: 0,
      size: f.enc?.plainSize ?? f.size ?? 0,
      mime: f.mime || "application/octet-stream",
      mtime: f.uploadedAt || 0,
    });
  }

  for (const [path, info] of dirs) {
    const idx = path.lastIndexOf("/");
    const parentPath = idx <= 0 ? "/" : path.slice(0, idx);
    entries.push({
      id: `d:${path}`,
      name: path.slice(idx + 1),
      parent: `d:${parentPath}`,
      dir: 1,
      size: 0,
      mime: DIR_MIME,
      mtime: info.mtime,
    });
  }
  return { v: 1, entries };
}

let snapshotPath: string | null = null;

async function writeSnapshot(files: TeleFile[]): Promise<void> {
  const b = bridge();
  if (!b) return;
  if (!snapshotPath) {
    const dir = await invoke<string>("get_app_data_dir");
    snapshotPath = `${dir.replace(/[\\/]+$/, "")}/${SNAPSHOT_NAME}`;
    b.setIndexPath(snapshotPath);
  }
  const bytes = new TextEncoder().encode(JSON.stringify(buildDocumentsSnapshot(files)));
  await writeDownloadChunk(snapshotPath, bytes, false);
  await finalizeDownloadFile(snapshotPath);
  b.notifyChanged();
}

const openHandles = new Map<string, MediaStreamHandle>();

function installOpenHandlers(): () => void {
  const reply = (requestId: string, url: string, size: number, error: string) => {
    try {
      bridge()?.onOpenResult(requestId, url, size, error);
    } catch (err) {
      logger.warn("[documentsProvider] reply failed:", err);
    }
  };

  const inflight = new Set<string>();
  const findFile = async (fileId: string): Promise<TeleFile | undefined> => {
    // After a cold start the index may still be loading: wait a little for it.
    for (let i = 0; i < 50; i++) {
      const found = useFileStore.getState().files.find((f) => f.id === fileId);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 500));
    }
    return undefined;
  };

  window.__teledriveDocsOpen = (requestId, fileId) => {
    // The native side re-sends the request until it gets an answer.
    if (inflight.has(requestId) || openHandles.has(requestId)) return;
    inflight.add(requestId);
    void (async () => {
      try {
        const file = await findFile(fileId);
        if (!file) {
          reply(requestId, "", 0, "File not found in TeleDrive.");
          return;
        }
        const size = file.enc?.plainSize ?? file.size ?? 0;
        if (size <= 0) {
          reply(requestId, "", 0, "");
          return;
        }
        const safeName = file.name.replace(/[/\\?%*:|"<>]/g, "_").trim() || "file.bin";
        const cacheKey = `${file.id}_${safeName}`;
        const finalPath = await invoke<string>("get_preview_cache_path", { fileName: cacheKey });
        const handle = await openMediaStream({
          source: {
            channelId: file.channelId,
            messageId: file.messageId,
            segments: file.segments,
            enc: file.enc,
            size: file.size,
            mime: file.mime || "application/octet-stream",
          },
          cacheKey,
          finalPath,
        });
        openHandles.set(requestId, handle);
        const url = await handle.httpUrl(safeName);
        reply(requestId, url, size, "");
      } catch (err) {
        logger.warn("[documentsProvider] open failed:", err);
        reply(requestId, "", 0, String((err as any)?.message ?? err).slice(0, 160));
      }
    })();
  };

  window.__teledriveDocsClose = (requestId) => {
    const handle = openHandles.get(requestId);
    openHandles.delete(requestId);
    if (handle) void handle.close();
  };

  return () => {
    delete window.__teledriveDocsOpen;
    delete window.__teledriveDocsClose;
    for (const handle of openHandles.values()) void handle.close();
    openHandles.clear();
  };
}

/** Turns the provider on/off natively (shows/hides the TeleDrive root in the Files app). */
export function setDocumentsProviderEnabled(enabled: boolean): boolean {
  const b = bridge();
  if (!b) return false;
  return b.setEnabled(enabled);
}

/**
 * While enabled: keeps the snapshot fresh, answers open requests and keeps the
 * app alive in the background so other apps can read files at any time.
 * Returns a cleanup function.
 */
export function startDocumentsProviderSync(): () => void {
  const b = bridge();
  if (!b) return () => {};
  b.setEnabled(true);
  const removeHandlers = installOpenHandlers();

  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastFiles: TeleFile[] | null = null;
  const schedule = (files: TeleFile[]) => {
    if (files === lastFiles) return;
    lastFiles = files;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      void writeSnapshot(files).catch((err) =>
        logger.warn("[documentsProvider] snapshot failed:", err)
      );
    }, SNAPSHOT_DEBOUNCE_MS);
  };
  schedule(useFileStore.getState().files);
  const unsubscribe = useFileStore.subscribe((state) => schedule(state.files));

  const keepAlive = () =>
    pushAndroidTransferState({
      active: true,
      title: "TeleDrive file access",
      body: "Your files are available in the Files app",
      progress: 0,
      indeterminate: true,
      kind: "files",
      summaryTitle: "",
      summaryBody: "",
    });
  keepAlive();
  const keepAliveTimer = setInterval(keepAlive, KEEP_ALIVE_INTERVAL_MS);

  return () => {
    unsubscribe();
    if (timer) clearTimeout(timer);
    clearInterval(keepAliveTimer);
    removeHandlers();
    pushAndroidTransferState({
      active: false,
      title: "TeleDrive file access",
      body: "",
      progress: 0,
      indeterminate: true,
      kind: "files",
      summaryTitle: "",
      summaryBody: "",
    });
  };
}
