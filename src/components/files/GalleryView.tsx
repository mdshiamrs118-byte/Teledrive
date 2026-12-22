import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ImageIcon, Play, ZoomIn, ZoomOut } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TeleFile } from "@/lib/types";
import { getCachedThumbnailUrl, requestFileThumbnails } from "@/lib/files/thumbnails";
import { getFileCategory } from "@/lib/files/fileUtils";
import { getAspect, setAspect } from "@/lib/files/galleryAspect";
import { useUIStore } from "@/stores/uiStore";
import { cn } from "@/lib/utils";

export const GALLERY_MIN_COLUMNS = 1;
export const GALLERY_MAX_COLUMNS = 6;
const PAGE_SIZE = 60;

function isVideoFile(file: TeleFile): boolean {
  return getFileCategory(file.name, file.mime) === "Videos";
}

function estimateAspect(file: TeleFile): number {
  return getAspect(file.id) ?? (isVideoFile(file) ? 16 / 9 : 1);
}

interface TileProps {
  file: TeleFile;
  thumbSrc?: string;
  root: Element | null;
  radiusClass: string;
  onOpen: (file: TeleFile) => void;
}

const GalleryTile = React.memo(function GalleryTile({
  file,
  thumbSrc,
  root,
  radiusClass,
  onOpen,
}: TileProps) {
  const isVideo = isVideoFile(file);
  const [aspect, setAspectState] = useState<number>(() => estimateAspect(file));
  const [inView, setInView] = useState(false);
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);

  // Only keep the decoded image while the tile is near the viewport, so
  // scrolling through thousands of items does not exhaust memory.
  useEffect(() => {
    const el = ref.current;
    if (!el || !root || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => setInView(entry.isIntersecting),
      { root, rootMargin: "1400px 0px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [root]);

  return (
    <button
      ref={ref}
      type="button"
      onClick={() => onOpen(file)}
      aria-label={file.name}
      className={cn(
        "relative block w-full overflow-hidden bg-slate-200 dark:bg-[#1a1c1f] cursor-pointer active:opacity-75 transition-opacity outline-none focus-visible:ring-2 focus-visible:ring-[#0B57D0]/60",
        radiusClass
      )}
      style={{ aspectRatio: String(aspect) }}
    >
      {thumbSrc && inView && !failed ? (
        <img
          src={thumbSrc}
          alt=""
          decoding="async"
          draggable={false}
          className="absolute inset-0 h-full w-full object-cover"
          onLoad={(e) => {
            const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
            if (w > 0 && h > 0) {
              const ratio = w / h;
              if (Math.abs(ratio - aspect) > 0.01) setAspectState(ratio);
              setAspect(file.id, ratio);
            }
          }}
          onError={() => setFailed(true)}
        />
      ) : (
        !thumbSrc || failed ? (
          <div className="absolute inset-0 flex items-center justify-center text-slate-400 dark:text-slate-500">
            {isVideo ? <Play className="h-6 w-6" /> : <ImageIcon className="h-6 w-6" />}
          </div>
        ) : null
      )}
      {isVideo && (
        <span className="absolute bottom-1.5 left-1.5 rounded-full bg-black/55 p-1 text-white pointer-events-none">
          <Play className="h-3 w-3 fill-white" />
        </span>
      )}
    </button>
  );
});

interface GalleryViewProps {
  /** Images and videos, already filtered and sorted (newest first). */
  files: TeleFile[];
  onOpen: (file: TeleFile) => void;
}

export function GalleryView({ files, onOpen }: GalleryViewProps) {
  const { t } = useTranslation("files");
  const columns = useUIStore((s) => s.galleryColumns);
  const setColumns = useUIStore((s) => s.setGalleryColumns);

  const [renderLimit, setRenderLimit] = useState(PAGE_SIZE);
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const [container, setContainer] = useState<HTMLDivElement | null>(null);

  const columnsRef = useRef(columns);
  columnsRef.current = columns;

  // ── Masonry: every item keeps its column once placed, so nothing jumps while scrolling.
  const colOfRef = useRef(new Map<string, number>());
  const heightsRef = useRef<number[]>([]);
  const layoutColumnsRef = useRef(columns);
  if (layoutColumnsRef.current !== columns) {
    layoutColumnsRef.current = columns;
    colOfRef.current = new Map();
    heightsRef.current = [];
  }
  if (heightsRef.current.length !== columns) {
    heightsRef.current = Array<number>(columns).fill(0);
  }

  const visible = useMemo(() => files.slice(0, renderLimit), [files, renderLimit]);
  const columnItems: TeleFile[][] = Array.from({ length: columns }, () => []);
  for (const file of visible) {
    let col = colOfRef.current.get(file.id);
    if (col === undefined) {
      let min = 0;
      for (let i = 1; i < columns; i++) {
        if (heightsRef.current[i] < heightsRef.current[min]) min = i;
      }
      col = min;
      colOfRef.current.set(file.id, col);
      heightsRef.current[col] += 1 / estimateAspect(file);
    }
    columnItems[col].push(file);
  }

  // ── Thumbnails for everything rendered so far (deduplicated by the loader).
  useEffect(() => {
    if (visible.length === 0) return;
    const pending = new Map<string, string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const entries = Array.from(pending.entries());
      pending.clear();
      if (entries.length === 0) return;
      setThumbUrls((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const [id, url] of entries) {
          if (next[id] !== url) {
            next[id] = url;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };
    const cancel = requestFileThumbnails(visible, (id, url) => {
      pending.set(id, url);
      if (!timer) timer = setTimeout(flush, 60);
    });
    return () => {
      if (timer) clearTimeout(timer);
      cancel();
    };
  }, [visible]);

  // ── Infinite scroll.
  const loadMoreIfNeeded = useCallback(() => {
    const el = container;
    if (!el) return;
    if (el.scrollTop + el.clientHeight > el.scrollHeight - 1400) {
      setRenderLimit((limit) => (limit < files.length ? limit + PAGE_SIZE : limit));
    }
  }, [container, files.length]);

  useEffect(() => {
    // Fill the screen when the content is shorter than the viewport (many small columns).
    loadMoreIfNeeded();
  }, [loadMoreIfNeeded, renderLimit, columns, thumbUrls]);

  // ── Keep the scroll position when the column count changes.
  const scrollRatioRef = useRef(0);
  const changeColumns = useCallback(
    (next: number) => {
      const clamped = Math.min(GALLERY_MAX_COLUMNS, Math.max(GALLERY_MIN_COLUMNS, next));
      if (clamped === columnsRef.current) return;
      if (container && container.scrollHeight > 0) {
        scrollRatioRef.current = container.scrollTop / container.scrollHeight;
      }
      setColumns(clamped);
    },
    [container, setColumns]
  );
  useLayoutEffect(() => {
    if (container && scrollRatioRef.current > 0) {
      container.scrollTop = scrollRatioRef.current * container.scrollHeight;
    }
    scrollRatioRef.current = 0;
  }, [columns, container]);

  // ── Pinch to zoom: spread = fewer, bigger columns; pinch = more, smaller columns.
  const pinchRef = useRef<{ startDistance: number; startColumns: number } | null>(null);
  const touchDistance = (touches: React.TouchList) => {
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return Math.hypot(dx, dy);
  };
  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      pinchRef.current = {
        startDistance: touchDistance(e.touches),
        startColumns: columnsRef.current,
      };
    }
  };
  const handleTouchMove = (e: React.TouchEvent) => {
    const pinch = pinchRef.current;
    if (!pinch || e.touches.length !== 2 || pinch.startDistance <= 0) return;
    const scale = touchDistance(e.touches) / pinch.startDistance;
    changeColumns(Math.round(pinch.startColumns / scale));
  };
  const handleTouchEnd = (e: React.TouchEvent) => {
    if (e.touches.length < 2) pinchRef.current = null;
  };

  // Ctrl + mouse wheel (desktop) changes the columns too.
  useEffect(() => {
    if (!container) return;
    let accumulated = 0;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      accumulated += e.deltaY;
      if (Math.abs(accumulated) >= 60) {
        changeColumns(columnsRef.current + (accumulated > 0 ? 1 : -1));
        accumulated = 0;
      }
    };
    container.addEventListener("wheel", onWheel, { passive: false });
    return () => container.removeEventListener("wheel", onWheel);
  }, [container, changeColumns]);

  const radiusClass = columns >= 5 ? "rounded-md" : columns >= 3 ? "rounded-lg" : "rounded-xl";
  const gapClass = columns >= 5 ? "gap-0.5" : "gap-1.5";

  if (files.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center text-sm text-muted-foreground">
        {t("browser.gallery.empty", "No photos or videos yet")}
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex items-center justify-between px-1 pb-1.5 text-xs text-[#444746] dark:text-[#c4c7c5] shrink-0">
        <span>
          {t("browser.gallery.count", "{{count}} photos & videos", { count: files.length })}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => changeColumns(columns + 1)}
            disabled={columns >= GALLERY_MAX_COLUMNS}
            aria-label={t("browser.gallery.moreColumns", "Smaller thumbnails")}
            className="h-8 w-8 rounded-full inline-flex items-center justify-center hover:bg-[#e9eef6] dark:hover:bg-[#1f2124] disabled:opacity-40 cursor-pointer"
          >
            <ZoomOut className="h-4 w-4" />
          </button>
          <span className="tabular-nums w-4 text-center">{columns}</span>
          <button
            type="button"
            onClick={() => changeColumns(columns - 1)}
            disabled={columns <= GALLERY_MIN_COLUMNS}
            aria-label={t("browser.gallery.fewerColumns", "Larger thumbnails")}
            className="h-8 w-8 rounded-full inline-flex items-center justify-center hover:bg-[#e9eef6] dark:hover:bg-[#1f2124] disabled:opacity-40 cursor-pointer"
          >
            <ZoomIn className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div
        ref={setContainer}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden pb-24 md:pb-4 select-none"
        style={{ touchAction: "pan-y" }}
        onScroll={loadMoreIfNeeded}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
      >
        <div className={cn("flex items-start", gapClass)}>
          {columnItems.map((items, colIndex) => (
            <div key={colIndex} className={cn("flex-1 min-w-0 flex flex-col", gapClass)}>
              {items.map((file) => (
                <GalleryTile
                  key={file.id}
                  file={file}
                  thumbSrc={file.thumbnailUrl || thumbUrls[file.id] || getCachedThumbnailUrl(file)}
                  root={container}
                  radiusClass={radiusClass}
                  onOpen={onOpen}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
