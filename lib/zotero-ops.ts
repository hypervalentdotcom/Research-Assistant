// Write operations on the Zotero library, independent of MCP so they can be unit-tested.
// Rules enforced here (see README "Zotero write tools"):
// - additive by default: tags, collections and relations are merged, never replaced;
// - a non-empty metadata field changes only when listed in `overwrite`, and the old value is returned;
// - every update carries the object's version; on a 412 the object is read again and the change re-planned once;
// - every write that changes something is journaled (state before / version after) so `undo` can restore it;
// - nothing is ever deleted, except undoing the assistant's own creations (items go to the Zotero trash,
//   an assistant-created collection is removed only if still empty).

import { createHash, randomBytes } from "node:crypto";
import {
  type CollectionRow,
  type FieldChange,
  ZoteroClient,
  ZoteroError,
  collectionPath,
  describeStatus,
  findChild,
  isDescendant,
  itemDois,
  mergeKeys,
  mergeTags,
  normalizeDoi,
  planFields,
  splitPath,
  tagNames,
  toCollectionRows,
  unique,
} from "./zotero.ts";

export const ASSISTANT_TAG = "assistant-added";
export const NOTE_TAG = "assistant-note";
const KEY = /^[A-Z0-9]{8}$/;

// ---------- Journal ----------

export type JournalChange = {
  kind: "item" | "collection";
  key: string;
  version_after?: number;
  before: Record<string, unknown>;
  // Values written by the operation (scalar fields) and elements it added (tags, collections, related item URIs).
  // With them, undo works field by field: an unrelated later edit does not block it.
  after?: Record<string, unknown>;
  added?: { tags?: string[]; collections?: string[]; related?: string[] };
};

const ARRAY_FIELDS = new Set(["tags", "collections", "relations"]);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? "") === JSON.stringify(b ?? "");

// Inverse of an item change against the item's current state. Returns the patch and the fields that
// were changed again since (left alone).
export function planItemUndo(change: JournalChange, data: any, userId: string) {
  const patch: Record<string, unknown> = {};
  const kept: string[] = [];
  for (const [field, before] of Object.entries(change.before)) {
    if (ARRAY_FIELDS.has(field)) continue;
    if (same(data?.[field], change.after?.[field])) patch[field] = before;
    else if (!same(data?.[field], before)) kept.push(field);
  }
  const added = change.added ?? {};
  if (added.tags?.length) {
    const tags = (data?.tags ?? []).filter((tag: any) => !added.tags!.includes(String(tag?.tag)));
    if (tags.length !== (data?.tags ?? []).length) patch.tags = tags;
  }
  if (added.collections?.length) {
    const collections = (data?.collections ?? []).filter((key: string) => !added.collections!.includes(key));
    if (collections.length !== (data?.collections ?? []).length) patch.collections = collections;
  }
  if (added.related?.length) {
    const relations = { ...(data?.relations ?? {}) };
    const uris = added.related.map((key) => itemUri(userId, key));
    const list = relationList(relations["dc:relation"]);
    const next = list.filter((uri) => !uris.includes(uri));
    if (next.length !== list.length) {
      if (next.length) relations["dc:relation"] = next;
      else delete relations["dc:relation"];
      patch.relations = relations;
    }
  }
  return { patch, kept };
}
export type JournalEntry = {
  op_id: string;
  at: string;
  tool: string;
  created: { kind: "item" | "collection"; key: string; version_after?: number }[];
  changed: JournalChange[];
  undone_at?: string;
  undo_op_id?: string;
};

export interface Journal {
  save(entry: JournalEntry): Promise<void>;
  load(opId: string): Promise<JournalEntry | null>;
}

export class MemoryJournal implements Journal {
  entries = new Map<string, JournalEntry>();
  async save(entry: JournalEntry) {
    this.entries.set(entry.op_id, structuredClone(entry));
  }
  async load(opId: string) {
    const entry = this.entries.get(opId);
    return entry ? structuredClone(entry) : null;
  }
}

export function newOpId() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `op-${stamp}-${randomBytes(3).toString("hex")}`;
}

async function journalize(journal: Journal | null, entry: JournalEntry) {
  if (!entry.created.length && !entry.changed.length) return null;
  if (!journal) return null;
  await journal.save(entry);
  return entry.op_id;
}

function requireJournal(journal: Journal | null, dryRun: boolean) {
  if (!journal && !dryRun) {
    throw new Error("Modifying existing Zotero objects needs the undo journal (BLOB_READ_WRITE_TOKEN is not set on the server). Use dry_run to preview.");
  }
}

function errorText(error: any) {
  return error instanceof ZoteroError || error instanceof Error ? error.message : String(error);
}

// ---------- Collections ----------

export type CollectionsInput = {
  create?: string[];
  update?: { id: string; name?: string; parent_id?: string | null }[];
  dry_run?: boolean;
};

export async function manageCollections(client: ZoteroClient, journal: Journal | null, input: CollectionsInput) {
  const dryRun = Boolean(input.dry_run);
  const rows = toCollectionRows(await client.getCollections());
  const created: { path: string; id: string }[] = [];
  const existing: { path: string; id: string }[] = [];
  const updated: { id: string; before: string; after: string }[] = [];
  const unchanged: { id: string; path: string }[] = [];
  const errors: { target: string; error: string }[] = [];
  const entry: JournalEntry = { op_id: newOpId(), at: new Date().toISOString(), tool: "zotero_collections", created: [], changed: [] };

  // Creation, level by level, reusing any existing collection with the same name under the same parent.
  for (const rawPath of input.create ?? []) {
    const parts = splitPath(rawPath);
    if (!parts.length) {
      errors.push({ target: rawPath, error: "empty path" });
      continue;
    }
    let parent: string | null = null;
    try {
      for (let depth = 0; depth < parts.length; depth++) {
        const name = parts[depth];
        const path = parts.slice(0, depth + 1).join("/");
        const matches = findChild(rows, parent, name);
        if (matches.length > 1) throw new Error(`ambiguous: ${matches.length} collections named "${path}" (${matches.map((m) => m.key).join(", ")})`);
        if (matches.length === 1) {
          parent = matches[0].key;
          if (depth === parts.length - 1 && !created.some((c) => c.id === parent) && !existing.some((c) => c.id === parent)) existing.push({ path, id: parent });
          continue;
        }
        if (dryRun) {
          const placeholder = `NEW${String(created.length).padStart(5, "0")}`;
          rows.push({ key: placeholder, name, parent });
          created.push({ path, id: "(would be created)" });
          parent = placeholder;
          continue;
        }
        const [outcome] = await client.write("collections", [{ name, parentCollection: parent ?? false }]);
        if (outcome.status !== "ok") throw new Error(outcome.status === "failed" ? outcome.message : "not created");
        rows.push({ key: outcome.key, name, parent, version: outcome.version });
        entry.created.push({ kind: "collection", key: outcome.key, version_after: outcome.version });
        created.push({ path, id: outcome.key });
        parent = outcome.key;
      }
    } catch (error) {
      errors.push({ target: rawPath, error: errorText(error) });
    }
  }

  // Rename / move.
  const updates: { row: CollectionRow; next: { name: string; parent: string | null } }[] = [];
  for (const change of input.update ?? []) {
    const row = rows.find((r) => r.key === change.id);
    if (!row) {
      errors.push({ target: change.id, error: "collection not found" });
      continue;
    }
    const name = change.name?.trim() || row.name;
    const parent = change.parent_id === undefined ? row.parent : change.parent_id;
    if (parent && !rows.some((r) => r.key === parent)) {
      errors.push({ target: change.id, error: `target parent ${parent} not found` });
      continue;
    }
    if (parent && isDescendant(rows, parent, row.key)) {
      errors.push({ target: change.id, error: "cannot move a collection into itself or one of its subcollections" });
      continue;
    }
    if (name === row.name && parent === row.parent) {
      unchanged.push({ id: row.key, path: collectionPath(rows, row.key) });
      continue;
    }
    const clash = findChild(rows, parent, name).filter((r) => r.key !== row.key);
    if (clash.length) {
      errors.push({ target: change.id, error: `a collection "${name}" already exists there (${clash[0].key}); nothing changed` });
      continue;
    }
    updates.push({ row, next: { name, parent } });
  }

  if (updates.length) {
    if (!dryRun) requireJournal(journal, dryRun);
    const before = new Map(updates.map(({ row }) => [row.key, collectionPath(rows, row.key)]));
    if (dryRun) {
      for (const { row, next } of updates) {
        row.name = next.name;
        row.parent = next.parent;
      }
      for (const { row } of updates) updated.push({ id: row.key, before: before.get(row.key)!, after: collectionPath(rows, row.key) });
    } else {
      // Fresh versions, then one batched versioned write.
      const fresh = toCollectionRows(await client.getCollections());
      const objects = updates.map(({ row, next }) => {
        const current = fresh.find((r) => r.key === row.key);
        return { key: row.key, version: current?.version ?? row.version, name: next.name, parentCollection: next.parent ?? false };
      });
      const outcomes = await client.write("collections", objects);
      outcomes.forEach((outcome, i) => {
        const { row, next } = updates[i];
        if (outcome.status === "failed") {
          errors.push({ target: row.key, error: outcome.message });
          return;
        }
        entry.changed.push({ kind: "collection", key: row.key, version_after: outcome.status === "ok" ? outcome.version : undefined, before: { name: row.name, parentCollection: row.parent ?? false } });
        row.name = next.name;
        row.parent = next.parent;
      });
      for (const change of entry.changed) updated.push({ id: change.key, before: before.get(change.key)!, after: collectionPath(rows, change.key) });
    }
  }

  const op_id = dryRun ? null : await journalize(journal, entry);
  return { dry_run: dryRun, op_id, created, existing, updated, unchanged, errors };
}

// Resolves a collection key or "A/B/C" path to a key (existing collections only).
export function resolveCollection(rows: CollectionRow[], ref: string) {
  if (KEY.test(ref) && rows.some((r) => r.key === ref)) return ref;
  const parts = splitPath(ref);
  let parent: string | null = null;
  for (const part of parts) {
    const matches = findChild(rows, parent, part);
    if (matches.length !== 1) return null;
    parent = matches[0].key;
  }
  return parent;
}

// ---------- Item updates ----------

export type ItemChangeInput = {
  id: string;
  fields?: Record<string, unknown>;
  overwrite?: string[];
  add_tags?: string[];
  add_collections?: string[];
  add_related?: string[];
};

type ItemPlan = {
  key: string;
  title: string;
  patch: Record<string, unknown>;
  before: Record<string, unknown>;
  fields_changed: FieldChange[];
  fields_kept: { field: string; current: unknown; proposed: unknown }[];
  invalid_fields: string[];
  tags_added: string[];
  collections_added: string[];
  related_added: string[];
};

function relationList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string" && value) return [value];
  return [];
}

function itemUri(userId: string, key: string) {
  return `http://zotero.org/users/${userId}/items/${key}`;
}

function planItems(client: ZoteroClient, changes: ItemChangeInput[], items: Map<string, any>, collections: CollectionRow[]) {
  const plans = new Map<string, ItemPlan>();
  const errors: { id: string; error: string }[] = [];
  const planFor = (key: string): ItemPlan => {
    let plan = plans.get(key);
    if (!plan) {
      const data = items.get(key)?.data ?? {};
      plan = { key, title: String(data.title ?? data.note?.slice?.(0, 60) ?? ""), patch: {}, before: {}, fields_changed: [], fields_kept: [], invalid_fields: [], tags_added: [], collections_added: [], related_added: [] };
      plans.set(key, plan);
    }
    return plan;
  };

  for (const change of changes) {
    const item = items.get(change.id);
    if (!item || item.data?.deleted) {
      errors.push({ id: change.id, error: item ? "item is in the Zotero trash" : "item not found" });
      continue;
    }
    const data = item.data;
    const plan = planFor(change.id);

    if (change.fields && Object.keys(change.fields).length) {
      const fieldPlan = planFields({ ...data, ...plan.patch }, change.fields, change.overwrite ?? []);
      for (const c of fieldPlan.changed) {
        if (!(c.field in plan.before)) plan.before[c.field] = data[c.field] ?? "";
      }
      Object.assign(plan.patch, fieldPlan.patch);
      plan.fields_changed.push(...fieldPlan.changed);
      plan.fields_kept.push(...fieldPlan.kept);
      plan.invalid_fields.push(...fieldPlan.invalid);
    }

    if (change.add_tags?.length) {
      const { merged, added } = mergeTags((plan.patch.tags as any[]) ?? data.tags, change.add_tags);
      if (added.length) {
        if (!("tags" in plan.before)) plan.before.tags = data.tags ?? [];
        plan.patch.tags = merged;
        plan.tags_added.push(...added);
      }
    }

    if (change.add_collections?.length) {
      const keys: string[] = [];
      for (const ref of change.add_collections) {
        const key = resolveCollection(collections, ref);
        if (key) keys.push(key);
        else errors.push({ id: change.id, error: `collection not found: ${ref} (create it with zotero_collections first)` });
      }
      if (data.parentItem && keys.length) {
        errors.push({ id: change.id, error: "child notes and attachments follow their parent item; add the parent to the collection instead" });
      } else {
        const { merged, added } = mergeKeys((plan.patch.collections as string[]) ?? data.collections, keys);
        if (added.length) {
          if (!("collections" in plan.before)) plan.before.collections = data.collections ?? [];
          plan.patch.collections = merged;
          plan.collections_added.push(...added);
        }
      }
    }

    for (const other of change.add_related ?? []) {
      if (other === change.id) continue;
      const otherItem = items.get(other);
      if (!otherItem || otherItem.data?.deleted) {
        errors.push({ id: change.id, error: `related item not found: ${other}` });
        continue;
      }
      // Zotero shows a relation when either side has it; write both sides like Zotero desktop does.
      for (const [a, b] of [[change.id, other], [other, change.id]] as const) {
        const planA = planFor(a);
        const dataA = items.get(a).data;
        const relations = { ...((planA.patch.relations as any) ?? dataA.relations ?? {}) };
        const list = relationList(relations["dc:relation"]);
        const uri = itemUri(client.userId, b);
        if (list.includes(uri)) continue;
        if (!("relations" in planA.before)) planA.before.relations = dataA.relations ?? {};
        relations["dc:relation"] = [...list, uri];
        planA.patch.relations = relations;
        planA.related_added.push(b);
      }
    }
  }
  return { plans, errors };
}

export async function updateItems(
  client: ZoteroClient,
  journal: Journal | null,
  input: { items: ItemChangeInput[]; dry_run?: boolean },
  tool = "zotero_update_items",
) {
  const dryRun = Boolean(input.dry_run);
  const changes = input.items ?? [];
  const keys = unique(changes.flatMap((c) => [c.id, ...(c.add_related ?? [])]));
  const needsCollections = changes.some((c) => c.add_collections?.length);
  const collections = needsCollections ? toCollectionRows(await client.getCollections()) : [];
  let items = await client.getItems(keys);
  let { plans, errors } = planItems(client, changes, items, collections);

  const updated: any[] = [];
  const unchanged: any[] = [];
  const entry: JournalEntry = { op_id: newOpId(), at: new Date().toISOString(), tool, created: [], changed: [] };
  const report = (plan: ItemPlan) => ({
    id: plan.key,
    title: plan.title,
    ...(plan.fields_changed.length ? { fields_changed: plan.fields_changed } : {}),
    ...(plan.tags_added.length ? { tags_added: plan.tags_added } : {}),
    ...(plan.collections_added.length ? { collections_added: plan.collections_added } : {}),
    ...(plan.related_added.length ? { related_added: plan.related_added } : {}),
    ...(plan.fields_kept.length ? { fields_kept: plan.fields_kept } : {}),
    ...(plan.invalid_fields.length ? { invalid_fields: plan.invalid_fields } : {}),
  });

  let pending = [...plans.values()].filter((plan) => Object.keys(plan.patch).length);
  for (const plan of plans.values()) if (!Object.keys(plan.patch).length) unchanged.push(report(plan));

  if (dryRun || !pending.length) {
    if (dryRun) updated.push(...pending.map(report));
    return { dry_run: dryRun, op_id: null, updated, unchanged, errors };
  }
  requireJournal(journal, dryRun);

  for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
    const objects = pending.map((plan) => ({ key: plan.key, version: items.get(plan.key).version, ...plan.patch }));
    const outcomes = await client.write("items", objects);
    const conflicts: string[] = [];
    outcomes.forEach((outcome, i) => {
      const plan = pending[i];
      if (outcome.status === "failed") {
        if (outcome.code === 412 && attempt === 0) conflicts.push(plan.key);
        else errors.push({ id: plan.key, error: outcome.message });
        return;
      }
      if (outcome.status === "unchanged") {
        unchanged.push(report(plan));
        return;
      }
      const after = Object.fromEntries(Object.keys(plan.before).filter((f) => !ARRAY_FIELDS.has(f)).map((f) => [f, plan.patch[f]]));
      entry.changed.push({
        kind: "item",
        key: plan.key,
        version_after: outcome.version,
        before: plan.before,
        after,
        added: { tags: plan.tags_added, collections: plan.collections_added, related: plan.related_added },
      });
      updated.push(report(plan));
    });
    if (!conflicts.length) break;
    // Someone changed these items meanwhile: read them again and re-plan only them (merges are additive).
    items = await client.getItems(keys);
    const replanned = planItems(client, changes.filter((c) => conflicts.includes(c.id) || (c.add_related ?? []).some((r) => conflicts.includes(r))), items, collections);
    pending = [...replanned.plans.values()].filter((plan) => conflicts.includes(plan.key) && Object.keys(plan.patch).length);
    for (const key of conflicts) if (!pending.some((p) => p.key === key)) unchanged.push({ id: key, note: "already up to date after concurrent change" });
  }

  const op_id = await journalize(journal, entry);
  return { dry_run: false, op_id, updated, unchanged, errors };
}

// ---------- Notes ----------

function escapeHtml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function inline(text: string) {
  return escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*(?!\s)(.+?)\*/g, "$1<em>$2</em>")
    .replace(/`(.+?)`/g, "<code>$1</code>");
}

// Minimal Markdown (headings, bullet / numbered lists, bold, italics, code, paragraphs) to Zotero note HTML.
export function markdownToNoteHtml(markdown: string, title?: string) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const html: string[] = [];
  if (title) html.push(`<h1>${inline(title)}</h1>`);
  let list: "ul" | "ol" | null = null;
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) html.push(`<p>${paragraph.map(inline).join("<br/>")}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (list) html.push(`</${list}>`);
    list = null;
  };
  for (const line of lines) {
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (heading) {
      flush();
      closeList();
      const level = Math.min(heading[1].length + (title ? 1 : 0), 3);
      html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
    } else if (bullet || numbered) {
      flush();
      const kind = bullet ? "ul" : "ol";
      if (list !== kind) {
        closeList();
        html.push(`<${kind}>`);
        list = kind;
      }
      html.push(`<li>${inline((bullet ?? numbered)![1])}</li>`);
    } else if (!line.trim()) {
      flush();
      closeList();
    } else {
      closeList();
      paragraph.push(line);
    }
  }
  flush();
  closeList();
  return `<div data-schema-version="9">${html.join("")}</div>`;
}

export function noteFingerprint(html: string) {
  const text = html
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return createHash("sha256").update(text).digest("hex");
}

export type NoteInput = { parent_id: string; content: string; title?: string; tags?: string[] };

export async function addNotes(client: ZoteroClient, journal: Journal | null, input: { notes: NoteInput[]; dry_run?: boolean }) {
  const dryRun = Boolean(input.dry_run);
  const created: any[] = [];
  const existing: any[] = [];
  const errors: any[] = [];
  const parents = await client.getItems(input.notes.map((n) => n.parent_id));
  const toCreate: { input: NoteInput; object: any }[] = [];
  const childrenCache = new Map<string, Set<string>>();

  for (const note of input.notes) {
    const parent = parents.get(note.parent_id);
    if (!parent || parent.data?.deleted) {
      errors.push({ parent_id: note.parent_id, error: parent ? "parent item is in the trash" : "parent item not found" });
      continue;
    }
    if (["note", "attachment", "annotation"].includes(parent.data?.itemType)) {
      errors.push({ parent_id: note.parent_id, error: "a note must be attached to a regular item, not to a note or attachment" });
      continue;
    }
    const html = markdownToNoteHtml(note.content, note.title);
    const fingerprint = noteFingerprint(html);
    if (!childrenCache.has(note.parent_id)) {
      const children = await client.getAll(`${client.prefix}/items/${note.parent_id}/children?itemType=note`);
      childrenCache.set(note.parent_id, new Set(children.map((child: any) => noteFingerprint(String(child?.data?.note ?? "")))));
    }
    const seen = childrenCache.get(note.parent_id)!;
    if (seen.has(fingerprint)) {
      existing.push({ parent_id: note.parent_id, reason: "an identical note already exists" });
      continue;
    }
    seen.add(fingerprint);
    toCreate.push({ input: note, object: { itemType: "note", parentItem: note.parent_id, note: html, tags: mergeTags([], [...(note.tags ?? []), NOTE_TAG]).merged, collections: [], relations: {} } });
  }

  const entry: JournalEntry = { op_id: newOpId(), at: new Date().toISOString(), tool: "zotero_add_note", created: [], changed: [] };
  if (dryRun) {
    created.push(...toCreate.map(({ input: note }) => ({ parent_id: note.parent_id, title: note.title ?? null, id: "(would be created)" })));
  } else if (toCreate.length) {
    const outcomes = await client.write("items", toCreate.map((c) => c.object));
    outcomes.forEach((outcome, i) => {
      const note = toCreate[i].input;
      if (outcome.status === "ok") {
        entry.created.push({ kind: "item", key: outcome.key, version_after: outcome.version });
        created.push({ parent_id: note.parent_id, title: note.title ?? null, id: outcome.key });
      } else if (outcome.status === "failed") {
        errors.push({ parent_id: note.parent_id, error: outcome.message });
      }
    });
  }
  const op_id = dryRun ? null : await journalize(journal, entry);
  return { dry_run: dryRun, op_id, created, existing, errors };
}

// ---------- DOI index (whole library, incremental) ----------

type DoiIndexState = { userId: string; version: number; at: number; byKey: Map<string, string[]>; byDoi: Map<string, Set<string>> };
let doiIndex: DoiIndexState | null = null;
let doiIndexPending: Promise<DoiIndexState> | null = null;

export function resetDoiIndex() {
  doiIndex = null;
}

// Forces the next lookup to refresh (incrementally) after a write.
export function expireDoiIndex() {
  if (doiIndex) doiIndex.at = 0;
}

function indexItems(state: DoiIndexState, items: any[]) {
  for (const item of items) {
    for (const doi of state.byKey.get(item.key) ?? []) state.byDoi.get(doi)?.delete(item.key);
    if (item?.data?.deleted || ["note", "attachment", "annotation"].includes(item?.data?.itemType)) {
      state.byKey.delete(item.key);
      continue;
    }
    const dois = itemDois(item);
    state.byKey.set(item.key, dois);
    for (const doi of dois) {
      if (!state.byDoi.has(doi)) state.byDoi.set(doi, new Set());
      state.byDoi.get(doi)!.add(item.key);
    }
  }
}

// Full scan once, then only the items changed since the last known library version (`since=`).
export async function loadDoiIndex(client: ZoteroClient, maxAgeMs = 15_000) {
  if (doiIndex && doiIndex.userId === client.userId && Date.now() - doiIndex.at < maxAgeMs) return doiIndex;
  if (doiIndexPending) return doiIndexPending;
  doiIndexPending = (async () => {
    const fresh = !doiIndex || doiIndex.userId !== client.userId;
    const state: DoiIndexState = fresh ? { userId: client.userId, version: 0, at: 0, byKey: new Map(), byDoi: new Map() } : doiIndex!;
    let libraryVersion = state.version;
    for (let start = 0; start < 50_000; start += 100) {
      const since = state.version ? `&since=${state.version}` : "";
      const response = await client.request("GET", `${client.prefix}/items/top?limit=100&start=${start}${since}&includeTrashed=1`);
      const page: any[] = Array.isArray(response.body) ? response.body : [];
      libraryVersion = Math.max(libraryVersion, Number(response.headers.get("Last-Modified-Version")) || 0);
      indexItems(state, page);
      const total = Number(response.headers.get("Total-Results"));
      if (page.length < 100 || (total && start + 100 >= total)) break;
    }
    if (state.version) {
      // Items deleted for good since the last scan.
      const deleted = await client.get(`${client.prefix}/deleted?since=${state.version}`).catch(() => null);
      for (const key of deleted?.items ?? []) {
        for (const doi of state.byKey.get(key) ?? []) state.byDoi.get(doi)?.delete(key);
        state.byKey.delete(key);
      }
    }
    state.version = libraryVersion;
    state.at = Date.now();
    doiIndex = state;
    return state;
  })().finally(() => {
    doiIndexPending = null;
  });
  return doiIndexPending;
}

export async function findByDoi(client: ZoteroClient, doi: string) {
  const index = await loadDoiIndex(client);
  return Array.from(index.byDoi.get(doi) ?? []);
}

export function duplicateDois(client: ZoteroClient) {
  return loadDoiIndex(client).then((index) =>
    [...index.byDoi.entries()].filter(([, keys]) => keys.size > 1).map(([doi, keys]) => ({ doi, ids: Array.from(keys) })),
  );
}

// ---------- Undo ----------

export async function undoOperation(client: ZoteroClient, journal: Journal | null, input: { op_id: string; dry_run?: boolean }) {
  if (!journal) throw new Error("Undo is unavailable: the journal (BLOB_READ_WRITE_TOKEN) is not configured on the server.");
  const dryRun = Boolean(input.dry_run);
  const entry = await journal.load(input.op_id);
  if (!entry) throw new Error(`Unknown operation ${input.op_id}.`);
  if (entry.undone_at) throw new Error(`Operation ${input.op_id} was already undone at ${entry.undone_at} (by ${entry.undo_op_id}).`);

  const restored: any[] = [];
  const trashed: any[] = [];
  const removed: any[] = [];
  const conflicts: any[] = [];
  const errors: any[] = [];
  const undoEntry: JournalEntry = { op_id: newOpId(), at: new Date().toISOString(), tool: "zotero_undo", created: [], changed: [] };

  const itemKeys = [...entry.changed, ...entry.created].filter((c) => c.kind === "item").map((c) => c.key);
  const items = itemKeys.length ? await client.getItems(itemKeys) : new Map();
  const collections = entry.changed.some((c) => c.kind === "collection") || entry.created.some((c) => c.kind === "collection") ? await client.getCollections() : [];
  const collectionByKey = new Map(collections.map((c: any) => [c.key, c]));

  const itemWrites: { key: string; object: any; kind: "restore" | "trash"; before: Record<string, unknown> }[] = [];
  const collectionWrites: { key: string; object: any; before: Record<string, unknown> }[] = [];

  for (const change of entry.changed) {
    const current = change.kind === "item" ? items.get(change.key) : collectionByKey.get(change.key);
    if (!current) {
      errors.push({ id: change.key, error: "no longer exists" });
      continue;
    }
    if (change.kind === "item" && (change.after || change.added)) {
      const { patch, kept } = planItemUndo(change, current.data, client.userId);
      if (kept.length) conflicts.push({ id: change.key, error: `fields changed again since, left as they are: ${kept.join(", ")}` });
      if (!Object.keys(patch).length) continue;
      const currentState = Object.fromEntries(Object.keys(patch).map((field) => [field, current.data?.[field] ?? ""]));
      itemWrites.push({ key: change.key, kind: "restore", object: { key: change.key, version: current.version, ...patch }, before: currentState });
      continue;
    }
    if (change.version_after !== undefined && current.version !== change.version_after) {
      conflicts.push({ id: change.key, error: `changed since this operation (version ${change.version_after} → ${current.version}); not restored, to keep the later change` });
      continue;
    }
    const currentBefore = Object.fromEntries(Object.keys(change.before).map((field) => [field, current.data?.[field] ?? ""]));
    if (change.kind === "item") itemWrites.push({ key: change.key, kind: "restore", object: { key: change.key, version: current.version, ...change.before }, before: currentBefore });
    else collectionWrites.push({ key: change.key, object: { key: change.key, version: current.version, ...change.before }, before: currentBefore });
  }

  for (const creation of entry.created) {
    if (creation.kind === "item") {
      const current = items.get(creation.key);
      if (!current || current.data?.deleted) continue;
      if (creation.version_after !== undefined && current.version !== creation.version_after) {
        conflicts.push({ id: creation.key, error: "modified since it was created; not trashed" });
        continue;
      }
      itemWrites.push({ key: creation.key, kind: "trash", object: { key: creation.key, version: current.version, deleted: 1 }, before: { deleted: 0 } });
    }
  }

  if (dryRun) {
    for (const w of itemWrites) (w.kind === "trash" ? trashed : restored).push({ id: w.key, ...(w.kind === "restore" ? { fields: Object.keys(w.object).filter((k) => k !== "key" && k !== "version") } : {}) });
    for (const w of collectionWrites) restored.push({ id: w.key, kind: "collection" });
    for (const c of entry.created.filter((c) => c.kind === "collection")) removed.push({ id: c.key, kind: "collection", note: "removed only if still empty" });
    return { dry_run: true, op_id: input.op_id, restored, trashed, removed, conflicts, errors };
  }

  if (itemWrites.length) {
    const outcomes = await client.write("items", itemWrites.map((w) => w.object));
    outcomes.forEach((outcome, i) => {
      const w = itemWrites[i];
      if (outcome.status === "failed") return errors.push({ id: w.key, error: outcome.message });
      (w.kind === "trash" ? trashed : restored).push({ id: w.key });
      if (w.kind === "restore") undoEntry.changed.push({ kind: "item", key: w.key, version_after: outcome.status === "ok" ? outcome.version : undefined, before: w.before });
    });
  }
  if (collectionWrites.length) {
    const outcomes = await client.write("collections", collectionWrites.map((w) => w.object));
    outcomes.forEach((outcome, i) => {
      const w = collectionWrites[i];
      if (outcome.status === "failed") return errors.push({ id: w.key, error: outcome.message });
      restored.push({ id: w.key, kind: "collection" });
      undoEntry.changed.push({ kind: "collection", key: w.key, version_after: outcome.status === "ok" ? outcome.version : undefined, before: w.before });
    });
  }

  // Collections the operation created: deepest first, only when still empty.
  const createdCollections = entry.created.filter((c) => c.kind === "collection").reverse();
  for (const creation of createdCollections) {
    const current = collectionByKey.get(creation.key);
    if (!current) continue;
    try {
      const fresh = await client.request("GET", `${client.prefix}/collections/${creation.key}`);
      const meta = fresh.body?.meta ?? {};
      if ((meta.numItems ?? 0) > 0 || (meta.numCollections ?? 0) > 0) {
        conflicts.push({ id: creation.key, error: "collection is no longer empty; kept" });
        continue;
      }
      await client.request("DELETE", `${client.prefix}/collections/${creation.key}`, { headers: { "If-Unmodified-Since-Version": String(fresh.body?.version) } });
      removed.push({ id: creation.key, kind: "collection" });
    } catch (error) {
      errors.push({ id: creation.key, error: errorText(error) });
    }
  }

  entry.undone_at = new Date().toISOString();
  entry.undo_op_id = undoEntry.op_id;
  await journal.save(entry);
  await journalize(journal, undoEntry);
  return { dry_run: false, op_id: input.op_id, undo_op_id: undoEntry.changed.length ? undoEntry.op_id : null, restored, trashed, removed, conflicts, errors };
}

// ---------- PDF attachment ----------

export type PdfCandidate = { url: string; version?: string; license?: string; host_type?: string; source: string };

// Legal open access copies only (Unpaywall), version of record with an explicit licence first.
export function rankPdfCandidates(unpaywallRecord: any): PdfCandidate[] {
  const locations: any[] = unpaywallRecord?.oa_locations ?? [];
  const score = (loc: any) =>
    (loc.version === "publishedVersion" ? 4 : loc.version === "acceptedVersion" ? 2 : 0) + (loc.license ? 2 : 0) + (loc.host_type === "publisher" ? 1 : 0);
  return locations
    .filter((loc) => loc?.url_for_pdf)
    .sort((a, b) => score(b) - score(a))
    .map((loc) => ({ url: loc.url_for_pdf, version: loc.version, license: loc.license ?? undefined, host_type: loc.host_type, source: "unpaywall" }));
}

export type AttachDeps = {
  unpaywall: (doi: string) => Promise<any>;
  // Optional extra legal sources tried first (e.g. PMC Open Access subset).
  extraCandidates?: (doi: string) => Promise<PdfCandidate[]>;
  download: (url: string) => Promise<{ bytes: Uint8Array; contentType: string } | null>;
  uploadFetch?: (url: string, init: RequestInit) => Promise<Response>;
};

export const MAX_PDF_BYTES = 40 * 1024 * 1024;

export function isPdf(bytes: Uint8Array) {
  return bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46; // %PDF
}

export async function attachPdf(client: ZoteroClient, journal: Journal | null, deps: AttachDeps, input: { id: string; dry_run?: boolean }) {
  const dryRun = Boolean(input.dry_run);
  const items = await client.getItems([input.id]);
  const parent = items.get(input.id);
  if (!parent || parent.data?.deleted) return { status: "error", id: input.id, error: "item not found" };
  if (["note", "attachment", "annotation"].includes(parent.data?.itemType)) return { status: "error", id: input.id, error: "attach to a regular item" };

  const children = await client.getAll(`${client.prefix}/items/${input.id}/children?itemType=attachment`);
  const present = children.find((child: any) => !child?.data?.deleted && (child?.data?.contentType === "application/pdf" || /\.pdf$/i.test(String(child?.data?.filename ?? ""))));
  if (present) return { status: "already_present", id: input.id, attachment_id: present.key, filename: present.data?.filename ?? null };

  const doi = itemDois(parent)[0];
  if (!doi) return { status: "error", id: input.id, error: "the item has no DOI; cannot look for a legal open access copy" };
  const [record, extra] = await Promise.all([
    deps.unpaywall(doi).catch(() => null),
    deps.extraCandidates ? deps.extraCandidates(doi).catch(() => [] as PdfCandidate[]) : Promise.resolve([] as PdfCandidate[]),
  ]);
  const candidates = [...extra, ...rankPdfCandidates(record).filter((c) => !extra.some((e) => e.url === c.url))];
  if (!candidates.length) return { status: "not_available", id: input.id, doi, oa_status: record?.oa_status ?? "closed", error: "no legal open access PDF found (Unpaywall)" };
  if (dryRun) return { status: "would_attach", id: input.id, doi, candidates };

  const tried: { url: string; error: string }[] = [];
  for (const candidate of candidates.slice(0, 4)) {
    let file: { bytes: Uint8Array; contentType: string } | null = null;
    try {
      file = await deps.download(candidate.url);
    } catch (error) {
      tried.push({ url: candidate.url, error: errorText(error) });
      continue;
    }
    if (!file || !isPdf(file.bytes)) {
      tried.push({ url: candidate.url, error: "not a PDF (publisher page or bot check)" });
      continue;
    }
    if (file.bytes.length > MAX_PDF_BYTES) {
      tried.push({ url: candidate.url, error: "file larger than 40 MB" });
      continue;
    }
    const filename = `${doi.replace(/[^a-z0-9.-]+/gi, "_")}.pdf`;
    const title = `Full Text PDF (open access${candidate.version ? `, ${candidate.version}` : ""}${candidate.license ? `, ${candidate.license}` : ""})`;
    const [outcome] = await client.write("items", [
      { itemType: "attachment", parentItem: input.id, linkMode: "imported_url", title, url: candidate.url, accessDate: new Date().toISOString().replace(/\.\d+Z$/, "Z"), contentType: "application/pdf", charset: "", filename, tags: [{ tag: ASSISTANT_TAG }], relations: {} },
    ]);
    if (outcome.status !== "ok") return { status: "error", id: input.id, error: outcome.status === "failed" ? outcome.message : "attachment item not created" };
    const entry: JournalEntry = { op_id: newOpId(), at: new Date().toISOString(), tool: "zotero_attach_pdf", created: [{ kind: "item", key: outcome.key }], changed: [] };
    const op_id = await journalize(journal, entry);
    try {
      await uploadFile(client, deps, outcome.key, file.bytes, filename);
    } catch (error) {
      return { status: "error", id: input.id, attachment_id: outcome.key, op_id, error: `attachment created but file upload failed: ${errorText(error)}. Undo with zotero_undo.` };
    }
    return { status: "attached", id: input.id, attachment_id: outcome.key, op_id, source_url: candidate.url, version: candidate.version ?? null, license: candidate.license ?? null, bytes: file.bytes.length };
  }
  return { status: "not_available", id: input.id, doi, error: "open access copies exist but none could be downloaded as a PDF", tried };
}

// Zotero file upload: authorization, POST to the storage URL, then register.
async function uploadFile(client: ZoteroClient, deps: AttachDeps, key: string, bytes: Uint8Array, filename: string) {
  const md5 = createHash("md5").update(bytes).digest("hex");
  const auth = await client.request("POST", `${client.prefix}/items/${key}/file`, {
    form: { md5, filename, filesize: String(bytes.length), mtime: String(Date.now()) },
    headers: { "If-None-Match": "*" },
  });
  if (auth.body?.exists) return;
  const { url, contentType, prefix, suffix, uploadKey } = auth.body ?? {};
  if (!url || !uploadKey) throw new Error(describeStatus(auth.status, "unexpected upload authorization response"));
  const body = Buffer.concat([Buffer.from(String(prefix ?? "")), Buffer.from(bytes), Buffer.from(String(suffix ?? ""))]);
  const upload = await (deps.uploadFetch ?? ((u: string, init: RequestInit) => fetch(u, init)))(url, { method: "POST", headers: { "Content-Type": contentType }, body });
  if (upload.status !== 201 && !upload.ok) throw new Error(`file storage upload failed (${upload.status})`);
  await client.request("POST", `${client.prefix}/items/${key}/file`, { form: { upload: uploadKey }, headers: { "If-None-Match": "*" } });
}

export { normalizeDoi, tagNames };
