import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@/lib/storage/downloadStreamWriter", () => ({
  writeDownloadChunk: vi.fn(),
  finalizeDownloadFile: vi.fn(),
}));

import { buildDocumentsSnapshot } from "../documentsProvider";
import type { TeleFile } from "@/lib/types";

const base = { messageId: 1, channelId: "c", uploadedAt: 1000 };
const file = (o: Partial<TeleFile>): TeleFile =>
  ({ id: "x", name: "a.txt", size: 5, mime: "text/plain", folderPath: "/", ...base, ...o }) as TeleFile;

describe("buildDocumentsSnapshot", () => {
  it("builds folder entries with ancestors and skips trashed files", () => {
    const snap = buildDocumentsSnapshot([
      file({ id: "1", name: "movie.mp4", folderPath: "/Media/2024", size: 10, mime: "video/mp4" }),
      file({ id: "2", name: "root.txt", folderPath: "/" }),
      file({ id: "3", name: "gone.txt", trashed: true }),
      file({ id: "4", name: "Empty", folderPath: "/", mime: "inode/directory", size: 0 }),
    ]);
    const byId = new Map(snap.entries.map((e) => [e.id, e]));
    expect(byId.get("f:1")).toMatchObject({ parent: "d:/Media/2024", dir: 0, size: 10 });
    expect(byId.get("f:2")?.parent).toBe("d:/");
    expect(byId.has("f:3")).toBe(false);
    expect(byId.get("d:/Media/2024")).toMatchObject({ name: "2024", parent: "d:/Media", dir: 1 });
    expect(byId.get("d:/Media")).toMatchObject({ name: "Media", parent: "d:/" });
    expect(byId.get("d:/Empty")).toMatchObject({ name: "Empty", parent: "d:/" });
  });

  it("reports the plaintext size for encrypted files", () => {
    const snap = buildDocumentsSnapshot([
      file({ id: "e", size: 120, enc: { v: 1, s: "k", plainSize: 100 } as any }),
    ]);
    expect(snap.entries.find((e) => e.id === "f:e")?.size).toBe(100);
  });
});
