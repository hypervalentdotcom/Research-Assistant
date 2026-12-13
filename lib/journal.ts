// Undo journal for Zotero writes, stored as private JSON blobs in Vercel Blob (journal/<op_id>.json).
// Holds only Zotero field values (state before each change), never credentials.
import { del, get, list, put } from "@vercel/blob";
import type { Journal, JournalEntry } from "./zotero-ops";

const PREFIX = "journal/";
const RETENTION_MS = 90 * 24 * 3600 * 1000;

export class BlobJournal implements Journal {
  async save(entry: JournalEntry) {
    await put(`${PREFIX}${entry.op_id}.json`, JSON.stringify(entry), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/json",
    });
    if (Math.random() < 0.05) void this.prune().catch(() => {});
  }

  async load(opId: string) {
    if (!/^op-\d{14}-[0-9a-f]{6}$/.test(opId)) return null;
    const result = await get(`${PREFIX}${opId}.json`, { access: "private", useCache: false }).catch(() => null);
    if (!result?.stream) return null;
    return JSON.parse(await new Response(result.stream).text()) as JournalEntry;
  }

  // Lists recent operations, newest first.
  async recent(limit = 20) {
    const { blobs } = await list({ prefix: PREFIX, limit: 1000 });
    return blobs
      .sort((a, b) => b.uploadedAt.getTime() - a.uploadedAt.getTime())
      .slice(0, limit)
      .map((blob) => blob.pathname.slice(PREFIX.length, -".json".length));
  }

  private async prune() {
    const { blobs } = await list({ prefix: PREFIX, limit: 1000 });
    const old = blobs.filter((blob) => Date.now() - blob.uploadedAt.getTime() > RETENTION_MS).map((blob) => blob.url);
    if (old.length) await del(old);
  }
}

export function journalFromEnv(): Journal | null {
  return process.env.BLOB_READ_WRITE_TOKEN ? new BlobJournal() : null;
}
