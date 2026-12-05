import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import { resourceMetadataUrl, verifyAccessToken } from "../../../lib/oauth";

const ZOTERO_API = "https://api.zotero.org";

function env() {
  const apiKey = process.env.ZOTERO_API_KEY;
  const userId = process.env.ZOTERO_USER_ID;

  if (!apiKey || !userId) {
    throw new Error("Missing ZOTERO_API_KEY or ZOTERO_USER_ID environment variable.");
  }

  return { apiKey, userId };
}

function headers(apiKey: string) {
  return {
    "Zotero-API-Key": apiKey,
    "Zotero-API-Version": "3",
    Accept: "application/json",
  };
}

async function zoteroJson(path: string) {
  const { apiKey } = env();
  const response = await fetch(`${ZOTERO_API}${path}`, {
    headers: headers(apiKey),
    cache: "no-store",
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Zotero API ${response.status}: ${body.slice(0, 500)}`);
  }

  return response.json();
}

function creatorName(creator: any) {
  if (creator?.name) return creator.name;
  return [creator?.firstName, creator?.lastName].filter(Boolean).join(" ");
}

function itemTitle(item: any) {
  return item?.data?.title || item?.data?.caseName || item?.data?.nameOfAct || "Untitled Zotero item";
}

function itemUrl(userId: string, key: string) {
  return `${ZOTERO_API}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(key)}`;
}

function publicBaseUrl() {
  const configured = process.env.PUBLIC_BASE_URL?.replace(/\/$/, "");
  if (configured) return configured;

  const vercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  if (vercelHost) return `https://${vercelHost.replace(/^https?:\/\//, "").replace(/\/$/, "")}`;

  return "http://localhost:3000";
}

function signDownload(attachmentKey: string, expiresAt: number) {
  const { apiKey } = env();
  return createHmac("sha256", apiKey)
    .update(`${attachmentKey}:${expiresAt}`)
    .digest("hex");
}

function isStoredPdf(item: any) {
  const data = item?.data ?? {};
  const filename = String(data.filename || "");
  const isPdf = data.contentType === "application/pdf" || filename.toLowerCase().endsWith(".pdf");
  const isStored = data.linkMode === "imported_file" || data.linkMode === "imported_url";
  return data.itemType === "attachment" && isPdf && isStored;
}

async function getPdfAttachment(userId: string, itemKey: string) {
  const item: any = await zoteroJson(
    `/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(itemKey)}`,
  );

  if (isStoredPdf(item)) return item;

  const children: any[] = await zoteroJson(
    `/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(itemKey)}/children?limit=100`,
  );

  const candidates = children.filter(isStoredPdf);
  candidates.sort((a, b) => {
    const score = (entry: any) => {
      const data = entry?.data ?? {};
      let value = 0;
      if (data.contentType === "application/pdf") value += 4;
      if (data.linkMode === "imported_file") value += 2;
      if (data.filename) value += 1;
      return value;
    };
    return score(b) - score(a);
  });

  return candidates[0] ?? null;
}

async function getItemFullText(userId: string, itemKey: string) {
  const children: any[] = await zoteroJson(
    `/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(itemKey)}/children?limit=100`,
  );

  const attachmentKeys = children
    .filter((child) => child?.data?.itemType === "attachment")
    .map((child) => child?.key)
    .filter(Boolean);

  const chunks: string[] = [];

  for (const attachmentKey of attachmentKeys) {
    try {
      const fulltext: any = await zoteroJson(
        `/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(attachmentKey)}/fulltext`,
      );
      if (typeof fulltext?.content === "string" && fulltext.content.trim()) {
        chunks.push(fulltext.content);
      }
    } catch {
      // Some attachments are not PDFs or do not have indexed full text.
    }
  }

  return chunks.join("\n\n");
}

const searchOutputSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      url: z.string(),
    }),
  ),
});

const fetchOutputSchema = z.object({
  id: z.string(),
  title: z.string(),
  text: z.string(),
  url: z.string(),
  metadata: z.record(z.string(), z.any()).optional(),
});

const fileUriSchema = z.object({
  download_url: z.string(),
  file_id: z.string(),
  mime_type: z.string().optional(),
  file_name: z.string().optional(),
});

const fetchPdfOutputSchema = z.object({
  file_uri: fileUriSchema,
  id: z.string(),
  attachment_id: z.string(),
});

const ITEM_KEY = /^[A-Z0-9]{8}$/;
const itemKeySchema = z.string().regex(ITEM_KEY, "Zotero keys are 8 uppercase letters or digits");
const MAX_ANNOTATION_ATTACHMENTS = 10;

function htmlToText(html: string) {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeDoi(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/^(https?:\/\/)?(dx\.)?doi\.org\//, "")
    .replace(/^doi:\s*/, "");
}

function itemDois(item: any) {
  const data = item?.data ?? {};
  const found: string[] = [];
  if (typeof data.DOI === "string" && data.DOI) found.push(normalizeDoi(data.DOI));
  const extra = typeof data.extra === "string" ? data.extra : "";
  for (const match of extra.matchAll(/DOI:\s*(\S+)/gi)) found.push(normalizeDoi(match[1]));
  if (typeof data.url === "string" && /doi\.org\//i.test(data.url)) found.push(normalizeDoi(data.url));
  return found;
}

function itemSummary(userId: string, item: any) {
  const data = item?.data ?? {};
  return {
    id: item.key,
    title: itemTitle(item),
    itemType: data.itemType,
    creators: Array.isArray(data.creators) ? data.creators.map(creatorName).filter(Boolean) : [],
    date: data.date,
    publicationTitle: data.publicationTitle,
    DOI: data.DOI,
    url: itemUrl(userId, item.key),
  };
}

function jsonResult(structuredContent: Record<string, unknown>) {
  return {
    structuredContent,
    content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
  };
}

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
  idempotentHint: true,
};

const handler = createMcpHandler((server) => {
  server.registerTool(
    "search",
    {
      title: "Search Zotero Cloud",
      description:
        "Use this when you need to search the user's Zotero Cloud library by title, author, metadata, notes, or indexed full-text content of attachments.",
      inputSchema: z.object({
        query: z.string().min(1).describe("Natural-language or keyword search query"),
      }),
      outputSchema: searchOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
        idempotentHint: true,
      },
    },
    async ({ query }) => {
      const { userId } = env();
      const params = new URLSearchParams({
        q: query,
        qmode: "everything",
        limit: "25",
      });

      const items: any[] = await zoteroJson(
        `/users/${encodeURIComponent(userId)}/items/top?${params.toString()}`,
      );

      const structuredContent = {
        results: items.map((item) => ({
          id: item.key,
          title: itemTitle(item),
          url: itemUrl(userId, item.key),
        })),
      };

      return {
        structuredContent,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(structuredContent),
          },
        ],
      };
    },
  );

  server.registerTool(
    "fetch",
    {
      title: "Fetch Zotero Item",
      description:
        "Use this after search when you need the metadata and indexed full text for a specific Zotero item.",
      inputSchema: z.object({
        id: z.string().min(1).describe("Zotero item key returned by search"),
      }),
      outputSchema: fetchOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
        idempotentHint: true,
      },
    },
    async ({ id }) => {
      const { userId } = env();
      const item: any = await zoteroJson(
        `/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(id)}`,
      );

      const text = await getItemFullText(userId, id);
      const data = item?.data ?? {};
      const creators = Array.isArray(data.creators)
        ? data.creators.map(creatorName).filter(Boolean)
        : [];

      const structuredContent = {
        id,
        title: itemTitle(item),
        text,
        url: itemUrl(userId, id),
        metadata: {
          itemType: data.itemType,
          creators,
          date: data.date,
          publicationTitle: data.publicationTitle,
          journalAbbreviation: data.journalAbbreviation,
          volume: data.volume,
          issue: data.issue,
          pages: data.pages,
          DOI: data.DOI,
          abstractNote: data.abstractNote,
          tags: Array.isArray(data.tags) ? data.tags.map((tag: any) => tag?.tag).filter(Boolean) : [],
        },
      };

      return {
        structuredContent,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(structuredContent),
          },
        ],
      };
    },
  );

  server.registerTool(
    "fetch_pdf",
    {
      title: "Fetch Zotero PDF",
      description:
        "Use this after search when you need the original stored PDF attachment for a Zotero item as a read-only downloadable file.",
      inputSchema: z.object({
        id: z.string().min(1).describe("Zotero parent item key or PDF attachment key"),
      }),
      outputSchema: fetchPdfOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
        idempotentHint: true,
      },
    },
    async ({ id }) => {
      const { userId } = env();
      const attachment: any = await getPdfAttachment(userId, id);

      if (!attachment) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "No stored PDF attachment is available for this Zotero item. Linked local files cannot be transferred through Zotero Cloud.",
            },
          ],
        };
      }

      const attachmentKey = attachment.key;
      const filename = attachment?.data?.filename || `${attachmentKey}.pdf`;
      const expiresAt = Math.floor(Date.now() / 1000) + 15 * 60;
      const signature = signDownload(attachmentKey, expiresAt);
      const downloadUrl = `${publicBaseUrl()}/api/file/${encodeURIComponent(attachmentKey)}?exp=${expiresAt}&sig=${signature}`;
      const fileUri = {
        download_url: downloadUrl,
        file_id: `zotero:${attachmentKey}`,
        mime_type: "application/pdf",
        file_name: filename,
      };

      const structuredContent = {
        file_uri: fileUri,
        id,
        attachment_id: attachmentKey,
      };

      return {
        structuredContent,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(structuredContent),
          },
          {
            type: "resource_link" as const,
            uri: downloadUrl,
            name: filename,
            title: filename,
            description: "Original PDF attachment stored in Zotero Cloud",
            mimeType: "application/pdf",
          },
        ],
      };
    },
  );
  server.registerTool(
    "cite",
    {
      title: "Cite Zotero Items",
      description:
        "Use this to produce a formatted bibliography or in-text citations for one or more Zotero items, in any CSL style (default: American Chemical Society).",
      inputSchema: z.object({
        ids: z.array(itemKeySchema).min(1).max(50).describe("Zotero item keys, in the desired order"),
        style: z
          .string()
          .regex(/^[a-z0-9-]+$/)
          .default("american-chemical-society")
          .describe("CSL style id from zotero.org/styles, e.g. american-chemical-society, angewandte-chemie, nature, apa"),
        format: z
          .enum(["bibliography", "citation"])
          .default("bibliography")
          .describe("bibliography: full reference entries; citation: in-text citation markers"),
      }),
      outputSchema: z.object({
        style: z.string(),
        format: z.string(),
        entries: z.array(z.object({ id: z.string(), text: z.string() })),
      }),
      annotations: readOnly,
    },
    async ({ ids, style, format }) => {
      const { userId } = env();
      const include = format === "citation" ? "citation" : "bib";
      const params = new URLSearchParams({
        itemKey: ids.join(","),
        include,
        style,
        linkwrap: "0",
        limit: "50",
      });
      const items: any[] = await zoteroJson(`/users/${encodeURIComponent(userId)}/items?${params.toString()}`);
      const byKey = new Map(items.map((item) => [item.key, item]));
      const entries = ids
        .filter((id) => byKey.has(id))
        .map((id) => {
          const text = htmlToText(String(byKey.get(id)?.[include] ?? ""));
          // Each item is rendered on its own, so drop the meaningless "(1)" / "[1]" / "1." prefix.
          return { id, text: include === "bib" ? text.replace(/^(\(\d+\)|\[\d+\]|\d+\.)\s+/, "") : text };
        });

      return jsonResult({ style, format, entries });
    },
  );

  server.registerTool(
    "get_annotations",
    {
      title: "Get Zotero Annotations and Notes",
      description:
        "Use this to read the user's own highlights, comments and notes on a Zotero item: PDF annotations (highlighted text, comment, page) and child notes.",
      inputSchema: z.object({
        id: itemKeySchema.describe("Zotero parent item key returned by search"),
      }),
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        notes: z.array(z.object({ id: z.string(), text: z.string() })),
        annotations: z.array(
          z.object({
            id: z.string(),
            attachment_id: z.string(),
            type: z.string().optional(),
            page: z.string().optional(),
            text: z.string().optional(),
            comment: z.string().optional(),
            color: z.string().optional(),
            tags: z.array(z.string()),
          }),
        ),
      }),
      annotations: readOnly,
    },
    async ({ id }) => {
      const { userId } = env();
      const base = `/users/${encodeURIComponent(userId)}/items`;
      const item: any = await zoteroJson(`${base}/${id}`);
      const children: any[] = await zoteroJson(`${base}/${id}/children?limit=100`);

      const notes = children
        .filter((child) => child?.data?.itemType === "note")
        .map((child) => ({ id: child.key, text: htmlToText(String(child.data.note || "")) }));

      const attachments = children
        .filter((child) => child?.data?.itemType === "attachment")
        .slice(0, MAX_ANNOTATION_ATTACHMENTS);

      const annotations: any[] = [];
      for (const attachment of attachments) {
        const rows: any[] = await zoteroJson(
          `${base}/${attachment.key}/children?itemType=annotation&limit=100`,
        ).catch(() => []);
        for (const row of rows) {
          const data = row?.data ?? {};
          if (data.itemType !== "annotation") continue;
          annotations.push({
            id: row.key,
            attachment_id: attachment.key,
            type: data.annotationType,
            page: data.annotationPageLabel,
            text: data.annotationText || undefined,
            comment: data.annotationComment || undefined,
            color: data.annotationColor,
            tags: Array.isArray(data.tags) ? data.tags.map((tag: any) => tag?.tag).filter(Boolean) : [],
          });
        }
      }

      annotations.sort((a, b) => (Number(a.page) || 0) - (Number(b.page) || 0));

      return jsonResult({ id, title: itemTitle(item), notes, annotations });
    },
  );

  server.registerTool(
    "list_collections",
    {
      title: "List Zotero Collections",
      description: "Use this to see the user's Zotero collections (folders), with their parent and item count.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        collections: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            parent_id: z.string().optional(),
            item_count: z.number().optional(),
          }),
        ),
      }),
      annotations: readOnly,
    },
    async () => {
      const { userId } = env();
      const collections: any[] = [];
      for (let start = 0; start < 1000; start += 100) {
        const page: any[] = await zoteroJson(
          `/users/${encodeURIComponent(userId)}/collections?limit=100&start=${start}&sort=title`,
        );
        collections.push(...page);
        if (page.length < 100) break;
      }

      return jsonResult({
        collections: collections.map((collection) => ({
          id: collection.key,
          name: collection?.data?.name ?? "",
          parent_id: collection?.data?.parentCollection || undefined,
          item_count: collection?.meta?.numItems,
        })),
      });
    },
  );

  server.registerTool(
    "list_collection_items",
    {
      title: "List Items in a Zotero Collection",
      description:
        "Use this after list_collections to list the top-level items of one collection, most recently added first.",
      inputSchema: z.object({
        collection_id: itemKeySchema.describe("Collection key returned by list_collections"),
        limit: z.number().int().min(1).max(100).default(50),
        start: z.number().int().min(0).default(0).describe("Offset for paging"),
      }),
      outputSchema: z.object({
        collection_id: z.string(),
        results: z.array(z.record(z.string(), z.any())),
      }),
      annotations: readOnly,
    },
    async ({ collection_id, limit, start }) => {
      const { userId } = env();
      const params = new URLSearchParams({
        limit: String(limit),
        start: String(start),
        sort: "dateAdded",
        direction: "desc",
      });
      const items: any[] = await zoteroJson(
        `/users/${encodeURIComponent(userId)}/collections/${collection_id}/items/top?${params.toString()}`,
      );

      return jsonResult({ collection_id, results: items.map((item) => itemSummary(userId, item)) });
    },
  );

  server.registerTool(
    "lookup_doi",
    {
      title: "Look Up a DOI in Zotero",
      description:
        "Use this to check whether an article (by DOI) is already in the user's Zotero library, before suggesting to add it.",
      inputSchema: z.object({
        doi: z.string().min(3).max(300).describe("DOI, with or without https://doi.org/ prefix"),
      }),
      outputSchema: z.object({
        doi: z.string(),
        found: z.boolean(),
        results: z.array(z.record(z.string(), z.any())),
      }),
      annotations: readOnly,
    },
    async ({ doi }) => {
      const { userId } = env();
      const wanted = normalizeDoi(doi);
      const params = new URLSearchParams({ q: wanted, qmode: "everything", limit: "25" });
      const items: any[] = await zoteroJson(
        `/users/${encodeURIComponent(userId)}/items/top?${params.toString()}`,
      );
      const matches = items.filter((item) => itemDois(item).includes(wanted));

      return jsonResult({
        doi: wanted,
        found: matches.length > 0,
        results: matches.map((item) => itemSummary(userId, item)),
      });
    },
  );

}, {
  serverInfo: {
    name: "Zotero Cloud",
    version: "0.7.0",
  },
});

function providedToken(request: Request) {
  const fromQuery = new URL(request.url).searchParams.get("token");
  if (fromQuery) return fromQuery;
  const authorization = request.headers.get("authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function sameToken(actual: string, expected: string) {
  // Hash both sides so the comparison is constant-time regardless of length.
  const a = createHash("sha256").update(actual).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

async function protectedHandler(request: Request) {
  const expected = process.env.MCP_ACCESS_TOKEN;

  // Fail closed: without a configured token the endpoint stays shut.
  if (!expected || expected.length < 32) {
    return new Response("MCP endpoint is not configured", { status: 503 });
  }

  const token = providedToken(request);
  const fromHeader = !new URL(request.url).searchParams.has("token");
  // Two accepted credentials: the static MCP_ACCESS_TOKEN (legacy ?token= / Bearer),
  // or an OAuth 2.1 access token issued by /oauth/token for this resource (header only).
  const authorized = token !== "" && (sameToken(token, expected) || (fromHeader && verifyAccessToken(request, token)));

  if (!authorized) {
    const challenge = [
      'Bearer realm="Zotero Cloud"',
      `resource_metadata="${resourceMetadataUrl(request)}"`,
      'scope="zotero:read"',
      ...(token ? ['error="invalid_token"'] : []),
    ].join(", ");
    return new Response("Unauthorized", {
      status: 401,
      headers: { "Cache-Control": "no-store", "WWW-Authenticate": challenge },
    });
  }

  return handler(request);
}

export { protectedHandler as GET, protectedHandler as POST, protectedHandler as DELETE };
