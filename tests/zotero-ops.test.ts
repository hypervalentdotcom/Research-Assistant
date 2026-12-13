import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import {
  MemoryJournal,
  addNotes,
  attachPdf,
  duplicateDois,
  findByDoi,
  manageCollections,
  markdownToNoteHtml,
  rankPdfCandidates,
  resetDoiIndex,
  undoOperation,
  updateItems,
} from "../lib/zotero-ops.ts";
import { ZoteroClient, mergeTags, normalizeDoi, planFields } from "../lib/zotero.ts";
import { FakeZotero } from "./fake-zotero.ts";

let fake: FakeZotero;
let client: ZoteroClient;
let journal: MemoryJournal;

beforeEach(() => {
  fake = new FakeZotero();
  client = new ZoteroClient({ apiKey: "secret-key", userId: "1", base: "https://api.test", fetch: fake.fetch, sleep: async () => {} });
  journal = new MemoryJournal();
  resetDoiIndex();
});

const article = (extra: Record<string, unknown> = {}) => ({ itemType: "journalArticle", title: "A paper", DOI: "", publicationTitle: "", volume: "", pages: "", abstractNote: "", extra: "", url: "", date: "2020", creators: [], ...extra });

describe("DOI normalisation", () => {
  test("canonical forms", () => {
    assert.equal(normalizeDoi("https://doi.org/10.1021/JACS.0C01234"), "10.1021/jacs.0c01234");
    assert.equal(normalizeDoi("doi: 10.1002/anie.202001234."), "10.1002/anie.202001234");
    assert.equal(normalizeDoi("https://dx.doi.org/10.1016%2Fj.tet.2020.131234"), "10.1016/j.tet.2020.131234");
    assert.equal(normalizeDoi("(10.1039/c9sc01234a)".slice(1)), "10.1039/c9sc01234a");
    assert.equal(normalizeDoi("10.1002/(sici)1521-3773(19990315)38:6<784::aid-anie784>3.0.co;2-n"), "10.1002/(sici)1521-3773(19990315)38:6<784::aid-anie784>3.0.co;2-n");
    assert.equal(normalizeDoi("not a doi"), null);
  });

  test("index covers the whole library (not only the 1000 newest) and finds DOIs in extra/url", async () => {
    for (let i = 0; i < 1203; i++) fake.addItem(article({ DOI: `10.1000/x${i}` }));
    fake.addItem(article({ extra: "DOI: 10.5555/IN-EXTRA" }));
    assert.deepEqual((await findByDoi(client, "10.1000/x0")).length, 1);
    assert.equal((await findByDoi(client, "10.5555/in-extra")).length, 1);
  });

  test("incremental refresh sees new, trashed and deleted items; duplicates report", async () => {
    const a = fake.addItem(article({ DOI: "10.1000/a" }));
    await findByDoi(client, "10.1000/a");
    const b = fake.addItem(article({ DOI: "10.1000/A" }));
    resetDoiIndexAge();
    assert.deepEqual((await duplicateDois(client)).map((d) => d.ids.sort()), [[a, b].sort()]);
    fake.touchItem(b, { deleted: 1 });
    resetDoiIndexAge();
    assert.deepEqual(await findByDoi(client, "10.1000/a"), [a]);
    fake.items.delete(a);
    fake.libraryVersion += 1;
    fake.deletedKeys.push({ key: a, version: fake.libraryVersion });
    resetDoiIndexAge();
    assert.deepEqual(await findByDoi(client, "10.1000/a"), []);
  });
});

// The index is cached 15 s; tests move time forward instead of waiting.
function resetDoiIndexAge() {
  const realNow = Date.now;
  const shifted = realNow() + 60_000;
  Date.now = () => shifted;
  setImmediate(() => (Date.now = realNow));
}

describe("merging helpers", () => {
  test("tags are added, existing kept with their type", () => {
    const { merged, added } = mergeTags([{ tag: "old", type: 1 }], ["old", " new ", "new"]);
    assert.deepEqual(merged, [{ tag: "old", type: 1 }, { tag: "new" }]);
    assert.deepEqual(added, ["new"]);
  });

  test("non-empty fields are kept unless overwrite lists them; unknown fields refused", () => {
    const plan = planFields(article({ volume: "12" }), { volume: "13", pages: "1-10", bogus: "x", itemType: "book" });
    assert.deepEqual(plan.patch, { pages: "1-10" });
    assert.deepEqual(plan.kept, [{ field: "volume", current: "12", proposed: "13" }]);
    assert.deepEqual(plan.invalid.sort(), ["bogus", "itemType"]);
    const forced = planFields(article({ volume: "12" }), { volume: "13" }, ["volume"]);
    assert.deepEqual(forced.changed, [{ field: "volume", before: "12", after: "13" }]);
  });
});

describe("collections", () => {
  test("nested creation is idempotent and reuses existing levels", async () => {
    const these = fake.addCollection("Thèse");
    const first = await manageCollections(client, journal, { create: ["Thèse/Chapitre 1/Ligands", "Thèse/Chapitre 1/Catalyse"] });
    assert.deepEqual(first.errors, []);
    assert.deepEqual(first.created.map((c) => c.path), ["Thèse/Chapitre 1", "Thèse/Chapitre 1/Ligands", "Thèse/Chapitre 1/Catalyse"]);
    assert.ok(first.op_id);
    const second = await manageCollections(client, journal, { create: ["thèse/Chapitre 1/Ligands"] });
    assert.equal(second.created.length, 0);
    assert.equal(second.existing.length, 1);
    assert.equal(fake.collections.size, 4);
    assert.equal([...fake.collections.values()].find((c) => c.data.name === "Chapitre 1")!.data.parentCollection, these);
  });

  test("dry run creates nothing", async () => {
    const result = await manageCollections(client, journal, { create: ["A/B/C"], dry_run: true });
    assert.equal(result.created.length, 3);
    assert.equal(fake.collections.size, 0);
    assert.equal(result.op_id, null);
  });

  test("rename and move, refusing cycles and name clashes", async () => {
    const a = fake.addCollection("A");
    const b = fake.addCollection("B", a);
    fake.addCollection("X");
    const cycle = await manageCollections(client, journal, { update: [{ id: a, parent_id: b }] });
    assert.match(cycle.errors[0].error, /itself/);
    const clash = await manageCollections(client, journal, { update: [{ id: b, name: "X", parent_id: null }] });
    assert.match(clash.errors[0].error, /already exists/);
    const moved = await manageCollections(client, journal, { update: [{ id: b, name: "B2", parent_id: null }] });
    assert.deepEqual(moved.updated, [{ id: b, before: "A/B", after: "B2" }]);
    const undo = await undoOperation(client, journal, { op_id: moved.op_id! });
    assert.equal(undo.restored.length, 1);
    assert.equal(fake.collections.get(b)!.data.name, "B");
    assert.equal(fake.collections.get(b)!.data.parentCollection, a);
  });
});

describe("item updates", () => {
  test("classify existing items, keep tags/collections/metadata, journal + undo", async () => {
    const coll = fake.addCollection("Lit");
    const other = fake.addCollection("Old");
    const key = fake.addItem(article({ volume: "5", tags: [{ tag: "mine", type: 0 }], collections: [other] }));
    const result = await updateItems(client, journal, {
      items: [{ id: key, fields: { volume: "6", pages: "1-9" }, add_tags: ["mine", "C–H"], add_collections: ["Lit"] }],
    });
    const data = fake.items.get(key)!.data;
    assert.deepEqual(data.tags, [{ tag: "mine", type: 0 }, { tag: "C–H" }]);
    assert.deepEqual(data.collections, [other, coll]);
    assert.equal(data.volume, "5");
    assert.equal(data.pages, "1-9");
    assert.deepEqual(result.updated[0].fields_kept, [{ field: "volume", current: "5", proposed: "6" }]);

    const again = await updateItems(client, journal, { items: [{ id: key, add_tags: ["mine", "C–H"], add_collections: [coll] }] });
    assert.equal(again.updated.length, 0);
    assert.equal(again.unchanged.length, 1);
    assert.equal(again.op_id, null);

    await undoOperation(client, journal, { op_id: result.op_id! });
    const restored = fake.items.get(key)!.data;
    assert.deepEqual(restored.tags, [{ tag: "mine", type: 0 }]);
    assert.deepEqual(restored.collections, [other]);
    assert.equal(restored.pages, "");
    await assert.rejects(undoOperation(client, journal, { op_id: result.op_id! }), /already undone/);
  });

  test("version conflict: re-read and merge with the concurrent change", async () => {
    const key = fake.addItem(article());
    fake.beforeItemWrite = (f) => f.touchItem(key, { tags: [{ tag: "added-by-oscar" }] });
    const result = await updateItems(client, journal, { items: [{ id: key, add_tags: ["agent"] }] });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(fake.items.get(key)!.data.tags.map((t: any) => t.tag), ["added-by-oscar", "agent"]);
  });

  test("undo refuses to overwrite a later change", async () => {
    const key = fake.addItem(article());
    const result = await updateItems(client, journal, { items: [{ id: key, fields: { pages: "3" } }] });
    fake.touchItem(key, { pages: "3-4" });
    const undo = await undoOperation(client, journal, { op_id: result.op_id! });
    assert.equal(undo.conflicts.length, 1);
    assert.equal(fake.items.get(key)!.data.pages, "3-4");
  });

  test("undo out of order: removes only what the operation added, keeps later edits", async () => {
    const coll = fake.addCollection("Lit");
    const key = fake.addItem(article({ tags: [{ tag: "mine" }] }));
    const first = await updateItems(client, journal, { items: [{ id: key, add_tags: ["a"], add_collections: [coll], fields: { pages: "1-2" } }] });
    await updateItems(client, journal, { items: [{ id: key, add_tags: ["b"] }] });
    fake.touchItem(key, { volume: "7" });
    const undo = await undoOperation(client, journal, { op_id: first.op_id! });
    assert.deepEqual(undo.conflicts, []);
    const data = fake.items.get(key)!.data;
    assert.deepEqual(data.tags.map((t: any) => t.tag), ["mine", "b"]);
    assert.deepEqual(data.collections, []);
    assert.equal(data.pages, "");
    assert.equal(data.volume, "7");
  });

  test("partial batch failure is reported per item", async () => {
    const ok = fake.addItem(article());
    const result = await updateItems(client, journal, { items: [{ id: ok, add_tags: ["t"] }, { id: "ZZZZZZZZ", add_tags: ["t"] }, { id: ok, add_collections: ["Nope"] }] });
    assert.equal(result.updated.length, 1);
    assert.equal(result.errors.length, 2);
  });

  test("more than 50 items are split into batches", async () => {
    const keys = Array.from({ length: 120 }, () => fake.addItem(article()));
    const result = await updateItems(client, journal, { items: keys.map((id) => ({ id, add_tags: ["bulk"] })) });
    assert.equal(result.updated.length, 120);
    assert.equal(fake.requests.filter((r) => r.method === "POST").length, 3);
  });

  test("related items are linked on both sides", async () => {
    const a = fake.addItem(article());
    const b = fake.addItem(article());
    await updateItems(client, journal, { items: [{ id: a, add_related: [b] }] });
    assert.deepEqual(fake.items.get(a)!.data.relations["dc:relation"], [`http://zotero.org/users/1/items/${b}`]);
    assert.deepEqual(fake.items.get(b)!.data.relations["dc:relation"], [`http://zotero.org/users/1/items/${a}`]);
  });

  test("insufficient write permission is reported, nothing journaled", async () => {
    const key = fake.addItem(article());
    fake.permissions.write = false;
    const result = await updateItems(client, journal, { items: [{ id: key, add_tags: ["t"] }] });
    assert.match(result.errors[0].error, /403/);
    assert.equal(journal.entries.size, 0);
  });

  test("modifying without a journal is refused unless dry run", async () => {
    const key = fake.addItem(article());
    await assert.rejects(updateItems(client, null, { items: [{ id: key, add_tags: ["t"] }] }), /journal/);
    const preview = await updateItems(client, null, { items: [{ id: key, add_tags: ["t"] }], dry_run: true });
    assert.deepEqual(preview.updated[0].tags_added, ["t"]);
    assert.deepEqual(fake.items.get(key)!.data.tags, []);
  });

  test("429 with Retry-After is retried", async () => {
    const key = fake.addItem(article());
    fake.rateLimitNext = 2;
    const result = await updateItems(client, journal, { items: [{ id: key, add_tags: ["t"] }] });
    assert.equal(result.updated.length, 1);
  });
});

describe("notes", () => {
  test("adds a note once, refuses notes on notes, undo trashes it", async () => {
    const key = fake.addItem(article());
    const first = await addNotes(client, journal, { notes: [{ parent_id: key, title: "Lecture", content: "## Idée\n- **C–H** activation\n- 2 < 3" }] });
    assert.equal(first.created.length, 1);
    const note = fake.items.get(first.created[0].id)!.data;
    assert.match(note.note, /<h3>Idée<\/h3><ul><li><strong>C–H<\/strong> activation<\/li><li>2 &lt; 3<\/li><\/ul>/);
    assert.deepEqual(note.tags, [{ tag: "assistant-note" }]);
    const second = await addNotes(client, journal, { notes: [{ parent_id: key, title: "Lecture", content: "## Idée\n- **C–H** activation\n- 2 < 3" }] });
    assert.equal(second.existing.length, 1);
    const onNote = await addNotes(client, journal, { notes: [{ parent_id: first.created[0].id, content: "x" }] });
    assert.equal(onNote.errors.length, 1);
    await undoOperation(client, journal, { op_id: first.op_id! });
    assert.equal(fake.items.get(first.created[0].id)!.data.deleted, 1);
  });

  test("notes permission missing → per-note error", async () => {
    const key = fake.addItem(article());
    fake.permissions.notes = false;
    const result = await addNotes(client, journal, { notes: [{ parent_id: key, content: "x" }] });
    assert.match(result.errors[0].error, /403/);
  });

  test("markdown conversion escapes HTML", () => {
    assert.equal(markdownToNoteHtml("<script>"), '<div data-schema-version="9"><p>&lt;script&gt;</p></div>');
  });
});

describe("PDF attachment", () => {
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 1, 2, 3]);
  const record = {
    oa_status: "green",
    oa_locations: [
      { url_for_pdf: "https://repo.test/accepted.pdf", version: "acceptedVersion", host_type: "repository" },
      { url_for_pdf: "https://pub.test/vor.pdf", version: "publishedVersion", license: "cc-by", host_type: "publisher" },
      { url: "https://landing.test", version: "publishedVersion" },
    ],
  };

  test("ranks version of record with licence first, ignores landing pages", () => {
    assert.deepEqual(rankPdfCandidates(record).map((c) => c.url), ["https://pub.test/vor.pdf", "https://repo.test/accepted.pdf"]);
  });

  test("downloads, uploads, registers; second call sees it; undo trashes", async () => {
    const key = fake.addItem(article({ DOI: "10.1000/oa" }));
    const deps = {
      unpaywall: async () => record,
      download: async (url: string) => (url.includes("vor") ? { bytes: pdf, contentType: "application/pdf" } : null),
      uploadFetch: fake.fetch as any,
    };
    const result: any = await attachPdf(client, journal, deps, { id: key });
    assert.equal(result.status, "attached");
    assert.equal(result.license, "cc-by");
    const attachment = fake.items.get(result.attachment_id)!.data;
    assert.equal(attachment.parentItem, key);
    assert.ok(attachment.md5);
    assert.equal(fake.uploads[0].size, "PREFIX".length + pdf.length + "SUFFIX".length);
    const again: any = await attachPdf(client, journal, deps, { id: key });
    assert.equal(again.status, "already_present");
    await undoOperation(client, journal, { op_id: result.op_id });
    assert.equal(fake.items.get(result.attachment_id)!.data.deleted, 1);
  });

  test("extra legal sources (PMC OA) are tried before Unpaywall; Unpaywall failure tolerated", async () => {
    const key = fake.addItem(article({ DOI: "10.1000/pmc" }));
    const tried: string[] = [];
    const result: any = await attachPdf(client, journal, {
      unpaywall: async () => { throw new Error("down"); },
      extraCandidates: async () => [{ url: "https://pmc.test/a.pdf", version: "publishedVersion", license: "CC BY", source: "pmc-oa" }],
      download: async (url: string) => { tried.push(url); return { bytes: pdf, contentType: "binary/octet-stream" }; },
      uploadFetch: fake.fetch as any,
    }, { id: key });
    assert.equal(result.status, "attached");
    assert.deepEqual(tried, ["https://pmc.test/a.pdf"]);
  });

  test("HTML instead of PDF, closed access, no files permission", async () => {
    const key = fake.addItem(article({ DOI: "10.1000/x" }));
    const html = new TextEncoder().encode("<html>");
    const notPdf: any = await attachPdf(client, journal, { unpaywall: async () => record, download: async () => ({ bytes: html, contentType: "text/html" }) }, { id: key });
    assert.equal(notPdf.status, "not_available");
    assert.equal(notPdf.tried.length, 2);
    const closed: any = await attachPdf(client, journal, { unpaywall: async () => ({ oa_status: "closed", oa_locations: [] }), download: async () => null }, { id: key });
    assert.equal(closed.status, "not_available");
    fake.permissions.files = false;
    const denied: any = await attachPdf(client, journal, { unpaywall: async () => record, download: async () => ({ bytes: pdf, contentType: "application/pdf" }), uploadFetch: fake.fetch as any }, { id: key });
    assert.equal(denied.status, "error");
    assert.match(denied.error, /403/);
  });
});

describe("secrets", () => {
  test("the API key never appears in errors", async () => {
    fake.permissions.write = false;
    const key = fake.addItem(article());
    const result = await updateItems(client, journal, { items: [{ id: key, add_tags: ["t"] }] });
    assert.ok(!JSON.stringify(result).includes("secret-key"));
  });
});
