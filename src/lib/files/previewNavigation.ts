import type { TeleFile } from "@/lib/types";

/**
 * Ordered list of files currently shown in the file browser. The preview modal
 * uses it to step to the next / previous image without going back to the list.
 */
let siblings: TeleFile[] = [];

export function setPreviewSiblings(files: TeleFile[]): void {
  siblings = files;
}

export function getPreviewSiblings(): TeleFile[] {
  return siblings;
}

const IMAGE_EXT = new Set([
  "jpg", "jpeg", "png", "gif", "webp", "bmp", "avif", "svg", "heic", "heif", "tif", "tiff", "ico",
]);

export function isNavigableImage(file: Pick<TeleFile, "name" | "mime">): boolean {
  const mime = (file.mime || "").toLowerCase();
  if (mime.startsWith("image/")) return true;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXT.has(ext);
}

/** The image before (`-1`) or after (`+1`) `current` in browser order, or null at the ends. */
export function getAdjacentImage(current: TeleFile, direction: -1 | 1): TeleFile | null {
  const images = siblings.filter((f) => isNavigableImage(f));
  const idx = images.findIndex((f) => f.id === current.id);
  if (idx < 0) return null;
  return images[idx + direction] ?? null;
}
