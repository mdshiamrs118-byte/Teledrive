/**
 * Remembers each gallery item's real aspect ratio (width / height) so the
 * masonry layout can reserve the right amount of space before thumbnails load
 * and does not jump around the next time the gallery is opened.
 */
const STORAGE_KEY = "teledrive.galleryAspect.v1";
const MAX_ENTRIES = 6000;

let cache: Map<string, number> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function load(): Map<string, number> {
  if (cache) return cache;
  cache = new Map();
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, number>;
      for (const [id, ratio] of Object.entries(parsed)) {
        if (typeof ratio === "number" && ratio > 0) cache.set(id, ratio);
      }
    }
  } catch {
    /* ignore corrupt or unavailable storage */
  }
  return cache;
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const map = load();
      // Keep only the most recently learned entries.
      const entries = Array.from(map.entries()).slice(-MAX_ENTRIES);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch {
      /* storage full or unavailable */
    }
  }, 1500);
}

export function getAspect(id: string): number | undefined {
  return load().get(id);
}

export function setAspect(id: string, ratio: number): void {
  if (!Number.isFinite(ratio) || ratio <= 0) return;
  const clamped = Math.min(6, Math.max(0.16, ratio));
  const map = load();
  const prev = map.get(id);
  if (prev !== undefined && Math.abs(prev - clamped) < 0.005) return;
  map.delete(id);
  map.set(id, clamped);
  scheduleSave();
}
