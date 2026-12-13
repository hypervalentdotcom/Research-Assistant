// Zotero Web API v3 client used by the write tools.
// Self-contained (node builtins only) so it can be unit-tested with `node --test` against a fake server.
//
// What it handles, per https://www.zotero.org/support/dev/web_api/v3/{basics,write_requests,file_upload}:
// - 429 / 503 with Retry-After and the Backoff header (bounded retries, bounded wait);
// - pagination through Total-Results / start / limit;
// - batched writes of at most 50 objects, with the per-index successful / unchanged / failed result;
// - optimistic concurrency: every update carries the object's version, a 412 means someone changed it.

import { randomBytes } from "node:crypto";

export const ZOTERO_API = "https://api.zotero.org";
export const BATCH_SIZE = 50;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type ZoteroClientOptions = {
  apiKey: string;
  userId: string;
  base?: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  maxWaitMs?: number;
};

export class ZoteroError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type ApiResponse = { status: number; headers: Headers; body: any };

export type WriteOutcome =
  | { index: number; status: "ok"; key: string; version?: number; object?: any }
  | { index: number; status: "unchanged"; key: string }
  | { index: number; status: "failed"; key?: string; code: number; message: string };

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ZoteroClient {
  readonly userId: string;
  private apiKey: string;
  private base: string;
  private fetchImpl: FetchLike;
  private sleep: (ms: number) => Promise<void>;
  private maxRetries: number;
  private maxWaitMs: number;
  private backoffUntil = 0;

  constructor(options: ZoteroClientOptions) {
    this.apiKey = options.apiKey;
    this.userId = options.userId;
    this.base = (options.base ?? ZOTERO_API).replace(/\/$/, "");
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? defaultSleep;
    this.maxRetries = options.maxRetries ?? 3;
    this.maxWaitMs = options.maxWaitMs ?? 20_000;
  }

  get prefix() {
    return `/users/${encodeURIComponent(this.userId)}`;
  }

  // One HTTP call with retries on 429/503 and network errors. Never logs or returns the API key.
  async request(
    method: string,
    path: string,
    options: { json?: unknown; form?: Record<string, string>; headers?: Record<string, string>; okStatuses?: number[] } = {},
  ): Promise<ApiResponse> {
    const headers: Record<string, string> = {
      "Zotero-API-Key": this.apiKey,
      "Zotero-API-Version": "3",
      Accept: "application/json",
      ...options.headers,
    };
    let body: string | undefined;
    if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.json);
    } else if (options.form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(options.form).toString();
    }

    for (let attempt = 0; ; attempt++) {
      const wait = this.backoffUntil - Date.now();
      if (wait > 0) await this.sleep(Math.min(wait, this.maxWaitMs));

      let response: Response;
      try {
        response = await this.fetchImpl(`${this.base}${path}`, { method, headers, body, cache: "no-store" } as RequestInit);
      } catch (error: any) {
        if (attempt >= this.maxRetries) throw new ZoteroError(0, `Zotero API unreachable: ${error?.message ?? error}`);
        await this.sleep(500 * 2 ** attempt);
        continue;
      }

      const backoff = Number(response.headers.get("Backoff"));
      if (backoff > 0) this.backoffUntil = Date.now() + backoff * 1000;

      if ((response.status === 429 || response.status === 503) && attempt < this.maxRetries) {
        const retryAfter = Number(response.headers.get("Retry-After"));
        const delay = retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt;
        if (delay > this.maxWaitMs) {
          throw new ZoteroError(response.status, `Zotero API rate limit: retry after ${Math.ceil(delay / 1000)} s.`);
        }
        await this.sleep(delay);
        continue;
      }

      const text = await response.text();
      let parsed: any = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }
      const ok = response.ok || (options.okStatuses ?? []).includes(response.status);
      if (!ok) throw new ZoteroError(response.status, describeStatus(response.status, typeof parsed === "string" ? parsed : JSON.stringify(parsed)));
      return { status: response.status, headers: response.headers, body: parsed };
    }
  }

  async get(path: string) {
    return (await this.request("GET", path)).body;
  }

  // Follows start/limit pagination up to `max` objects.
  async getAll(path: string, max = 10_000) {
    const out: any[] = [];
    const separator = path.includes("?") ? "&" : "?";
    for (let start = 0; start < max; start += 100) {
      const response = await this.request("GET", `${path}${separator}limit=100&start=${start}`);
      const page: any[] = Array.isArray(response.body) ? response.body : [];
      out.push(...page);
      const total = Number(response.headers.get("Total-Results"));
      if (page.length < 100 || (total && out.length >= total)) break;
    }
    return out;
  }

  // Items by key, 50 per request.
  async getItems(keys: string[]) {
    const byKey = new Map<string, any>();
    for (const chunk of chunks(unique(keys), BATCH_SIZE)) {
      const page: any[] = await this.get(`${this.prefix}/items?itemKey=${chunk.join(",")}&limit=${BATCH_SIZE}`);
      for (const item of page ?? []) byKey.set(item.key, item);
    }
    return byKey;
  }

  async getCollections() {
    return this.getAll(`${this.prefix}/collections?sort=title`);
  }

  // Create or update objects in batches of 50. Updates must carry key + version (PATCH semantics).
  async write(kind: "items" | "collections", objects: any[]): Promise<WriteOutcome[]> {
    const outcomes: WriteOutcome[] = [];
    let offset = 0;
    for (const chunk of chunks(objects, BATCH_SIZE)) {
      const versioned = chunk.every((object) => object.key && object.version !== undefined);
      const headers: Record<string, string> = versioned ? {} : { "Zotero-Write-Token": randomBytes(16).toString("hex") };
      try {
        const { body } = await this.request("POST", `${this.prefix}/${kind}`, { json: chunk, headers });
        chunk.forEach((object, i) => outcomes.push(readOutcome(body, i, offset + i, object)));
      } catch (error: any) {
        const code = error instanceof ZoteroError ? error.status : 0;
        chunk.forEach((object, i) => outcomes.push({ index: offset + i, status: "failed", key: object.key, code, message: error.message }));
      }
      offset += chunk.length;
    }
    return outcomes;
  }

  async permissions(): Promise<KeyPermissions> {
    const body = await this.get(`/keys/current`);
    const user = body?.access?.user ?? {};
    return {
      userId: String(body?.userID ?? ""),
      library: Boolean(user.library),
      notes: Boolean(user.notes),
      write: Boolean(user.write),
      files: Boolean(user.files),
    };
  }
}

export type KeyPermissions = { userId: string; library: boolean; notes: boolean; write: boolean; files: boolean };

function readOutcome(body: any, i: number, index: number, object: any): WriteOutcome {
  const id = String(i);
  const saved = body?.successful?.[id];
  if (saved) return { index, status: "ok", key: saved.key ?? body?.success?.[id], version: saved.version, object: saved };
  if (body?.success?.[id]) return { index, status: "ok", key: body.success[id] };
  if (body?.unchanged?.[id]) return { index, status: "unchanged", key: body.unchanged[id] };
  const failed = body?.failed?.[id];
  return {
    index,
    status: "failed",
    key: failed?.key ?? object?.key,
    code: Number(failed?.code ?? 0),
    message: describeStatus(Number(failed?.code ?? 0), String(failed?.message ?? "no result for this object")),
  };
}

export function describeStatus(status: number, detail = "") {
  const hint: Record<number, string> = {
    0: "",
    400: "invalid field or value",
    403: "the Zotero API key lacks this permission (check zotero.org/settings/keys)",
    404: "not found",
    409: "library locked, retry later",
    412: "version conflict: the object changed since it was read",
    413: "too large or storage quota exceeded",
    428: "precondition header missing",
    429: "rate limited",
  };
  const parts = [`Zotero API ${status}`];
  if (hint[status]) parts.push(hint[status]);
  if (detail) parts.push(detail.slice(0, 300));
  return parts.join(": ");
}

export function chunks<T>(items: T[], size: number) {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function unique<T>(items: T[]) {
  return Array.from(new Set(items));
}

// ---------- DOI ----------

// Canonical DOI form for de-duplication: lower case, no resolver prefix, no URL encoding, no trailing punctuation.
// Returns null when the value is not a DOI.
export function normalizeDoi(value: string): string | null {
  let doi = String(value ?? "").trim();
  try {
    doi = decodeURIComponent(doi);
  } catch {
    // Keep as is.
  }
  doi = doi
    .toLowerCase()
    .replace(/^(https?:\/\/)?(www\.)?(dx\.)?doi\.org\//, "")
    .replace(/^doi:\s*/, "")
    .replace(/^info:doi\//, "")
    .trim()
    .replace(/[.,;:]+$/, "");
  if (doi.endsWith(")") && (doi.match(/\(/g)?.length ?? 0) < (doi.match(/\)/g)?.length ?? 0)) doi = doi.slice(0, -1);
  return /^10\.\d{4,9}\/\S+$/.test(doi) ? doi : null;
}

export function itemDois(item: any) {
  const data = item?.data ?? item ?? {};
  const found = new Set<string>();
  const add = (raw: string) => {
    const doi = normalizeDoi(raw);
    if (doi) found.add(doi);
  };
  if (typeof data.DOI === "string" && data.DOI) add(data.DOI);
  const extra = typeof data.extra === "string" ? data.extra : "";
  for (const match of extra.matchAll(/DOI:\s*(\S+)/gi)) add(match[1]);
  if (typeof data.url === "string" && /doi\.org\//i.test(data.url)) add(data.url);
  return Array.from(found);
}

// ---------- Merging (never silently overwrite) ----------

export function tagNames(data: any): string[] {
  return Array.isArray(data?.tags) ? data.tags.map((tag: any) => String(tag?.tag ?? "")).filter(Boolean) : [];
}

// Adds tags, keeping existing ones (with their type). Case-sensitive like Zotero, but trims whitespace.
export function mergeTags(existing: any[] | undefined, add: string[]) {
  const current = Array.isArray(existing) ? existing : [];
  const names = new Set(current.map((tag) => String(tag?.tag ?? "")));
  const added: string[] = [];
  const merged = [...current];
  for (const raw of add) {
    const tag = raw.trim();
    if (!tag || names.has(tag)) continue;
    names.add(tag);
    added.push(tag);
    merged.push({ tag });
  }
  return { merged, added };
}

export function mergeKeys(existing: string[] | undefined, add: string[]) {
  const current = Array.isArray(existing) ? existing : [];
  const added = unique(add).filter((key) => !current.includes(key));
  return { merged: [...current, ...added], added };
}

// Fields an agent may never set through update tools.
const PROTECTED_FIELDS = new Set(["key", "version", "itemType", "dateAdded", "dateModified", "parentItem", "tags", "collections", "relations", "deleted", "linkMode", "md5", "mtime", "filename", "contentType", "note"]);

export type FieldChange = { field: string; before: unknown; after: unknown };
export type FieldPlan = { patch: Record<string, unknown>; changed: FieldChange[]; kept: { field: string; current: unknown; proposed: unknown }[]; invalid: string[] };

const isEmpty = (value: unknown) =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

// Fills empty fields; replaces a non-empty field only when it is listed in `overwrite`.
// A field that does not exist for the item type is reported as invalid, never written.
export function planFields(data: any, fields: Record<string, unknown>, overwrite: string[] = []): FieldPlan {
  const plan: FieldPlan = { patch: {}, changed: [], kept: [], invalid: [] };
  for (const [field, proposed] of Object.entries(fields ?? {})) {
    if (PROTECTED_FIELDS.has(field)) {
      plan.invalid.push(field);
      continue;
    }
    if (field !== "creators" && !(field in (data ?? {}))) {
      plan.invalid.push(field);
      continue;
    }
    if (field === "creators" && !Array.isArray(proposed)) {
      plan.invalid.push(field);
      continue;
    }
    const current = data?.[field];
    if (JSON.stringify(current) === JSON.stringify(proposed)) continue;
    if (!isEmpty(current) && !overwrite.includes(field)) {
      plan.kept.push({ field, current, proposed });
      continue;
    }
    plan.patch[field] = proposed;
    plan.changed.push({ field, before: current ?? "", after: proposed });
  }
  return plan;
}

// ---------- Collections ----------

export type CollectionRow = { key: string; name: string; parent: string | null; version?: number };

export function toCollectionRows(raw: any[]): CollectionRow[] {
  return raw.map((collection) => ({
    key: collection.key,
    name: String(collection?.data?.name ?? ""),
    parent: collection?.data?.parentCollection || null,
    version: collection?.version ?? collection?.data?.version,
  }));
}

const sameName = (a: string, b: string) => a.trim().localeCompare(b.trim(), undefined, { sensitivity: "accent" }) === 0;

export function findChild(rows: CollectionRow[], parent: string | null, name: string) {
  return rows.filter((row) => row.parent === parent && sameName(row.name, name));
}

export function splitPath(path: string) {
  return path
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function collectionPath(rows: CollectionRow[], key: string) {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const parts: string[] = [];
  let current = byKey.get(key);
  for (let guard = 0; current && guard < 50; guard++) {
    parts.unshift(current.name);
    current = current.parent ? byKey.get(current.parent) : undefined;
  }
  return parts.join("/");
}

export function isDescendant(rows: CollectionRow[], candidate: string, ancestor: string) {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  let current = byKey.get(candidate);
  for (let guard = 0; current && guard < 50; guard++) {
    if (current.key === ancestor) return true;
    current = current.parent ? byKey.get(current.parent) : undefined;
  }
  return false;
}
