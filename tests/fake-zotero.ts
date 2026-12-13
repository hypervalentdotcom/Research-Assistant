// In-memory fake of the parts of the Zotero Web API v3 used by lib/zotero-ops.ts.
// Mirrors the documented behaviour: per-object versions, PATCH semantics for POST updates,
// per-index successful/unchanged/failed results, 412 on stale versions, 403 without permission,
// 413 above 50 objects, 429 with Retry-After, Total-Results / Last-Modified-Version headers.

type Obj = { key: string; version: number; data: any };

export class FakeZotero {
  libraryVersion = 0;
  items = new Map<string, Obj>();
  collections = new Map<string, Obj>();
  deletedKeys: { key: string; version: number }[] = [];
  permissions = { library: true, notes: true, write: true, files: true };
  requests: { method: string; path: string }[] = [];
  rateLimitNext = 0;
  // Called before an item write is applied: lets a test simulate a concurrent change.
  beforeItemWrite: ((fake: FakeZotero) => void) | null = null;
  uploads: { url: string; size: number }[] = [];
  private counter = 0;

  newKey(prefix = "K") {
    this.counter += 1;
    return `${prefix}${String(this.counter).padStart(7, "0")}`;
  }

  addItem(data: any, key = this.newKey("I")) {
    this.libraryVersion += 1;
    const obj = { key, version: this.libraryVersion, data: { key, version: this.libraryVersion, tags: [], collections: [], relations: {}, ...data } };
    this.items.set(key, obj);
    return key;
  }

  addCollection(name: string, parent: string | null = null, key = this.newKey("C")) {
    this.libraryVersion += 1;
    this.collections.set(key, { key, version: this.libraryVersion, data: { key, version: this.libraryVersion, name, parentCollection: parent ?? false } });
    return key;
  }

  touchItem(key: string, change: Record<string, unknown>) {
    const obj = this.items.get(key)!;
    this.libraryVersion += 1;
    Object.assign(obj.data, change);
    obj.version = obj.data.version = this.libraryVersion;
  }

  private json(body: unknown, status = 200, headers: Record<string, string> = {}) {
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Last-Modified-Version": String(this.libraryVersion), ...headers },
    });
  }

  private view(obj: Obj, kind: "item" | "collection") {
    const out: any = { key: obj.key, version: obj.version, data: structuredClone(obj.data) };
    if (kind === "collection") {
      out.meta = {
        numItems: [...this.items.values()].filter((i) => !i.data.deleted && (i.data.collections ?? []).includes(obj.key)).length,
        numCollections: [...this.collections.values()].filter((c) => c.data.parentCollection === obj.key).length,
      };
    }
    return out;
  }

  fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = (init.method ?? "GET").toUpperCase();
    this.requests.push({ method, path: url.pathname + url.search });
    if (url.host === "upload.test") {
      this.uploads.push({ url: input, size: (init.body as Buffer).length });
      return new Response(null, { status: 201 });
    }
    if (this.rateLimitNext > 0) {
      this.rateLimitNext -= 1;
      return new Response("Too many requests", { status: 429, headers: { "Retry-After": "1" } });
    }
    const q = url.searchParams;
    const path = url.pathname.replace(/^\/users\/\d+/, "");

    if (url.pathname === "/keys/current") return this.json({ userID: 1, access: { user: this.permissions } });
    if (method !== "GET" && !this.permissions.write) return this.json("Write access denied", 403);

    // ---- reads ----
    if (method === "GET") {
      if (path === "/deleted") {
        const since = Number(q.get("since") ?? 0);
        return this.json({ items: this.deletedKeys.filter((d) => d.version > since).map((d) => d.key), collections: [] });
      }
      if (path === "/collections") return this.page([...this.collections.values()].map((c) => this.view(c, "collection")), q);
      const coll = path.match(/^\/collections\/([A-Z0-9]{8})$/);
      if (coll) {
        const obj = this.collections.get(coll[1]);
        return obj ? this.json(this.view(obj, "collection")) : this.json("Not found", 404);
      }
      const children = path.match(/^\/items\/([A-Z0-9]{8})\/children$/);
      if (children) {
        let rows = [...this.items.values()].filter((i) => i.data.parentItem === children[1] && !i.data.deleted);
        if (q.get("itemType")) rows = rows.filter((i) => i.data.itemType === q.get("itemType"));
        return this.page(rows.map((i) => this.view(i, "item")), q);
      }
      const single = path.match(/^\/items\/([A-Z0-9]{8})$/);
      if (single) {
        const obj = this.items.get(single[1]);
        return obj ? this.json(this.view(obj, "item")) : this.json("Not found", 404);
      }
      if (path === "/items" || path === "/items/top") {
        let rows = [...this.items.values()];
        if (q.get("itemKey")) {
          const keys = q.get("itemKey")!.split(",");
          rows = rows.filter((i) => keys.includes(i.key));
        } else {
          if (q.get("includeTrashed") !== "1") rows = rows.filter((i) => !i.data.deleted);
          if (path === "/items/top") rows = rows.filter((i) => !i.data.parentItem);
          if (q.get("since")) rows = rows.filter((i) => i.version > Number(q.get("since")));
        }
        return this.page(rows.map((i) => this.view(i, "item")), q);
      }
      return this.json("Not found", 404);
    }

    // ---- writes ----
    if (method === "POST" && (path === "/items" || path === "/collections")) {
      const objects: any[] = JSON.parse(String(init.body));
      if (objects.length > 50) return this.json("Too many objects", 413);
      if (path === "/items" && this.beforeItemWrite) {
        const hook = this.beforeItemWrite;
        this.beforeItemWrite = null;
        hook(this);
      }
      const store = path === "/items" ? this.items : this.collections;
      const result: any = { successful: {}, success: {}, unchanged: {}, failed: {} };
      objects.forEach((object, index) => {
        const i = String(index);
        if (path === "/items" && object.itemType === "note" && !this.permissions.notes) {
          result.failed[i] = { key: object.key, code: 403, message: "Notes access denied" };
          return;
        }
        if (object.key && store.has(object.key)) {
          const current = store.get(object.key)!;
          if (object.version !== undefined && object.version !== current.version) {
            result.failed[i] = { key: object.key, code: 412, message: `Item has been modified since specified version (expected ${object.version}, found ${current.version})` };
            return;
          }
          const { key, version, ...changes } = object;
          const next = { ...current.data, ...changes };
          if (JSON.stringify(next) === JSON.stringify(current.data)) {
            result.unchanged[i] = key;
            return;
          }
          this.libraryVersion += 1;
          current.data = { ...next, version: this.libraryVersion };
          current.version = this.libraryVersion;
          result.successful[i] = this.view(current, path === "/items" ? "item" : "collection");
          result.success[i] = key;
          return;
        }
        if (object.key) {
          result.failed[i] = { key: object.key, code: 404, message: "Not found" };
          return;
        }
        if (path === "/items" && object.parentItem && !this.items.has(object.parentItem)) {
          result.failed[i] = { code: 400, message: "Parent item not found" };
          return;
        }
        const key = this.newKey(path === "/items" ? "I" : "C");
        this.libraryVersion += 1;
        const base = path === "/items" ? { tags: [], collections: [], relations: {} } : {};
        store.set(key, { key, version: this.libraryVersion, data: { ...base, ...object, key, version: this.libraryVersion } });
        result.successful[i] = this.view(store.get(key)!, path === "/items" ? "item" : "collection");
        result.success[i] = key;
      });
      return this.json(result);
    }

    const collDelete = path.match(/^\/collections\/([A-Z0-9]{8})$/);
    if (method === "DELETE" && collDelete) {
      const obj = this.collections.get(collDelete[1]);
      if (!obj) return this.json("Not found", 404);
      const expected = (init.headers as any)?.["If-Unmodified-Since-Version"];
      if (expected === undefined) return this.json("Precondition required", 428);
      if (Number(expected) !== obj.version) return this.json("Conflict", 412);
      this.collections.delete(obj.key);
      this.libraryVersion += 1;
      return new Response(null, { status: 204 });
    }

    const file = path.match(/^\/items\/([A-Z0-9]{8})\/file$/);
    if (method === "POST" && file) {
      if (!this.permissions.files) return this.json("File editing denied", 403);
      const form = new URLSearchParams(String(init.body));
      const item = this.items.get(file[1]);
      if (!item) return this.json("Not found", 404);
      if (form.get("upload")) {
        item.data.md5 = item.data.pendingMd5;
        delete item.data.pendingMd5;
        return new Response(null, { status: 204 });
      }
      item.data.pendingMd5 = form.get("md5");
      return this.json({ url: "https://upload.test/s3", contentType: "multipart/form-data; boundary=x", prefix: "PREFIX", suffix: "SUFFIX", uploadKey: "UPLOADKEY" });
    }

    return this.json("Not implemented in fake", 501);
  };

  private page(rows: any[], q: URLSearchParams) {
    const start = Number(q.get("start") ?? 0);
    const limit = Number(q.get("limit") ?? 25);
    return this.json(rows.slice(start, start + limit), 200, { "Total-Results": String(rows.length) });
  }
}
