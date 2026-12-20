import { describe, expect, it, vi } from "vitest";

const { wireBySegment } = vi.hoisted(() => ({
  wireBySegment: new Map<number, Uint8Array>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../storage/downloadStreamWriter", () => ({
  writeDownloadChunk: vi.fn(),
  finalizeDownloadFile: vi.fn(),
  discardDownloadFile: vi.fn(),
}));
vi.mock("../client", () => ({ getClient: () => ({}) }));
vi.mock("../pipelinedDownload", () => ({
  DEFAULT_DOWNLOAD_CONCURRENCY: 4,
  // Serves arbitrary byte ranges of an in-memory "Telegram document" in small chunks.
  iteratePipelinedDownloadParts: async function* (opts: any) {
    const wire = wireBySegment.get(opts.messageId)!;
    const from = opts.startOffset ?? 0;
    const to = Math.min(opts.endOffset ?? wire.length - 1, wire.length - 1);
    for (let pos = from; pos <= to; pos += 70_000) {
      yield wire.slice(pos, Math.min(pos + 70_000, to + 1));
    }
  },
}));

import { iteratePlainByteRange } from "../downloader";
import {
  deriveMasterKeyFromPassphrase,
  E2EE_BLOCK_SIZE,
  StreamEncryptor,
} from "../../secure/e2ee";

function makePlain(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + (i >> 8)) & 0xff;
  return out;
}

function splitIntoSegments(wire: Uint8Array, sizes: number[]) {
  wireBySegment.clear();
  let pos = 0;
  return sizes.map((size, i) => {
    const messageId = 100 + i;
    wireBySegment.set(messageId, wire.slice(pos, pos + size));
    pos += size;
    return { messageId, media: {}, size };
  });
}

async function collect(gen: AsyncGenerator<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const c of gen) {
    parts.push(c);
    total += c.length;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

describe("iteratePlainByteRange", () => {
  it("returns plain bytes from an arbitrary offset across segments", async () => {
    const plain = makePlain(700_000);
    const segments = splitIntoSegments(plain, [300_000, 300_000, 100_000]);
    for (const start of [0, 1, 299_999, 300_000, 350_123, 699_999]) {
      const got = await collect(
        iteratePlainByteRange({ peer: {}, segments, plainTotal: plain.length, start })
      );
      expect(got.length).toBe(plain.length - start);
      expect(got).toEqual(plain.slice(start));
    }
  });

  it("decrypts E2EE files from any plaintext offset, also across segment boundaries", async () => {
    const key = await deriveMasterKeyFromPassphrase(
      "range-test-passphrase",
      new Uint8Array(16).fill(7)
    );
    const plain = makePlain(1_350 * 1024);
    const encryptor = new StreamEncryptor(key, E2EE_BLOCK_SIZE);
    const parts: Uint8Array[] = [encryptor.header];
    for (let off = 0; off < plain.length; off += E2EE_BLOCK_SIZE) {
      parts.push(await encryptor.encryptBlock(plain.subarray(off, off + E2EE_BLOCK_SIZE)));
    }
    const wire = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let pos = 0;
    for (const p of parts) {
      wire.set(p, pos);
      pos += p.length;
    }
    // Segment boundary deliberately inside a frame.
    const segments = splitIntoSegments(wire, [600_000, wire.length - 600_000]);
    const enc = { v: 1 as const, s: "x", plainSize: plain.length };

    for (const start of [0, 5, E2EE_BLOCK_SIZE - 1, E2EE_BLOCK_SIZE, 700_000, plain.length - 1]) {
      const got = await collect(
        iteratePlainByteRange({
          peer: {},
          segments,
          enc,
          encryptionKey: key,
          plainTotal: plain.length,
          start,
        })
      );
      expect(got.length).toBe(plain.length - start);
      expect(got).toEqual(plain.slice(start));
    }
  });
});
