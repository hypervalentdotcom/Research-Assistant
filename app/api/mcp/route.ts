import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import {
  type Work,
  crossrefByDoi,
  europePmcByDoi,
  europePmcFullText,
  europePmcSearch,
  formatAngewandte,
  fromCrossref,
  mergeWorks,
  openAlexByDoi,
  openAlexByIds,
  openAlexCiting,
  openAlexSearch,
  pubchemCid,
  pubchemInfo,
  sourceStatus,
  springerOpenAccessFullText,
  unpaywall,
} from "../../../lib/literature";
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
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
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
        "Use this to produce a formatted bibliography or in-text citations for one or more Zotero items, in any CSL style (default: Angewandte Chemie).",
      inputSchema: z.object({
        ids: z.array(itemKeySchema).min(1).max(50).describe("Zotero item keys, in the desired order"),
        style: z
          .string()
          .regex(/^[a-z0-9-]+$/)
          .default("angewandte-chemie")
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
      const matches = await findDoiInZotero(userId, wanted);

      return jsonResult({
        doi: wanted,
        found: matches.length > 0,
        results: matches.map((item) => itemSummary(userId, item)),
      });
    },
  );

  registerResearchTools(server);
}, {
  serverInfo: {
    name: "Research Assistant",
    version: "0.8.1",
  },
});

// Zotero quick search does not index the DOI field, so DOIs are matched against the library itself.
// One bounded scan (newest first, max 1000 top-level items) is cached for a short time and shared by all
// lookups, to stay far below Zotero's rate limit.
let doiIndexCache: { userId: string; at: number; entries: Map<string, any[]> } | null = null;
let doiIndexPending: Promise<Map<string, any[]>> | null = null;

async function loadDoiIndex(userId: string) {
  if (doiIndexCache && doiIndexCache.userId === userId && Date.now() - doiIndexCache.at < 15_000) return doiIndexCache.entries;
  if (doiIndexPending) return doiIndexPending;
  doiIndexPending = (async () => {
    const entries = new Map<string, any[]>();
    for (let start = 0; start < 1000; start += 100) {
      const params = new URLSearchParams({ sort: "dateAdded", direction: "desc", limit: "100", start: String(start) });
      const items: any[] = await zoteroJson(`/users/${encodeURIComponent(userId)}/items/top?${params.toString()}`);
      for (const item of items) for (const doi of new Set(itemDois(item))) entries.set(doi, [...(entries.get(doi) ?? []), item]);
      if (items.length < 100) break;
    }
    doiIndexCache = { userId, at: Date.now(), entries };
    return entries;
  })().finally(() => {
    doiIndexPending = null;
  });
  return doiIndexPending;
}

async function findDoiInZotero(userId: string, doi: string) {
  const index = await loadDoiIndex(userId);
  return index.get(doi) ?? [];
}

// Marks which works are already in the user's Zotero library (by DOI). Failures leave the flag unset.
async function flagInZotero<T extends { doi?: string }>(works: T[], max = 15) {
  const out = works.map((work) => ({ ...work, in_zotero: undefined as boolean | undefined, zotero_id: undefined as string | undefined }));
  let userId: string;
  try {
    ({ userId } = env());
  } catch {
    return out;
  }
  await Promise.all(
    out.slice(0, max).map(async (work) => {
      if (!work.doi) return;
      try {
        const matches = await findDoiInZotero(userId, work.doi);
        work.in_zotero = matches.length > 0;
        work.zotero_id = matches[0]?.key;
      } catch {
        // Leave unknown.
      }
    }),
  );
  return out;
}

function truncate(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max)}\n\n[… truncated, ${text.length - max} more characters]` : text;
}

const doiSchema = z.string().min(3).max(300).describe("DOI, with or without https://doi.org/ prefix");

// Every item created by zotero_add carries this tag; zotero_trash only touches items whose tag starts with "assistant-".
const ASSISTANT_TAG = "assistant-added";

const writeTool = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
  idempotentHint: true,
};

function zoteroItemFromCrossref(message: any, collectionId?: string, tags: string[] = []) {
  const work = fromCrossref(message);
  const creators = (message?.author ?? []).map((a: any) =>
    a?.family
      ? { creatorType: "author", firstName: a.given || "", lastName: a.family }
      : { creatorType: "author", name: a?.name || "" },
  );
  const date = message?.issued?.["date-parts"]?.[0]?.filter(Boolean).join("-") || (work.year ? String(work.year) : "");
  const base: Record<string, unknown> = {
    title: work.title,
    creators,
    date,
    url: message?.URL || (work.doi ? `https://doi.org/${work.doi}` : ""),
    abstractNote: work.abstract || "",
    tags: tags.map((tag) => ({ tag })),
    collections: collectionId ? [collectionId] : [],
  };
  switch (message?.type) {
    case "book-chapter":
      return { itemType: "bookSection", ...base, bookTitle: work.journal || "", publisher: message?.publisher || "", pages: work.pages || "", ISBN: message?.ISBN?.[0] || "", extra: `DOI: ${work.doi}` };
    case "book":
    case "monograph":
    case "edited-book":
      return { itemType: "book", ...base, publisher: message?.publisher || "", ISBN: message?.ISBN?.[0] || "", extra: `DOI: ${work.doi}` };
    case "proceedings-article":
      return { itemType: "conferencePaper", ...base, proceedingsTitle: work.journal || "", pages: work.pages || "", DOI: work.doi || "" };
    case "posted-content":
      return { itemType: "preprint", ...base, repository: message?.institution?.[0]?.name || message?.publisher || "", DOI: work.doi || "" };
    default:
      return {
        itemType: "journalArticle",
        ...base,
        publicationTitle: work.journal || "",
        journalAbbreviation: work.journal_abbrev || "",
        volume: work.volume || "",
        issue: work.issue || "",
        pages: work.pages || "",
        ISSN: message?.ISSN?.[0] || "",
        DOI: work.doi || "",
      };
  }
}

function registerResearchTools(server: any) {
  server.registerTool(
    "lit_search",
    {
      title: "Search the Scientific Literature",
      description:
        "Use this to search the published literature (OpenAlex and Europe PMC, merged and de-duplicated by DOI). Each result says whether it is already in the user's Zotero library (in_zotero). Use zotero `search` instead to search only the user's own library.",
      inputSchema: z.object({
        query: z.string().min(2).describe("Keywords, e.g. 'enantioselective C–H activation palladium'"),
        from_year: z.number().int().min(1800).max(2100).optional(),
        to_year: z.number().int().min(1800).max(2100).optional(),
        oa_only: z.boolean().default(false).describe("Only open access works"),
        sort: z.enum(["relevance", "cited", "recent"]).default("relevance"),
        limit: z.number().int().min(1).max(25).default(10),
        sources: z
          .array(z.enum(["openalex", "europepmc"]))
          .min(1)
          .default(["openalex", "europepmc"])
          .describe("Europe PMC is strongest for biomedical and medicinal chemistry"),
        check_zotero: z.boolean().default(true),
      }),
      annotations: readOnly,
    },
    async ({ query, from_year, to_year, oa_only, sort, limit, sources, check_zotero }: any) => {
      const errors: string[] = [];
      const lists = await Promise.all(
        (sources as string[]).map((source) =>
          (source === "openalex"
            ? openAlexSearch({ query, from_year, to_year, oa_only, sort, limit })
            : europePmcSearch({ query, from_year, to_year, oa_only, limit })
          ).catch((error: Error) => {
            errors.push(`${source}: ${error.message}`);
            return [];
          }),
        ),
      );
      // Interleave the sources so each contributes to the top results, then merge duplicates.
      const interleaved: Work[] = [];
      for (let i = 0; i < Math.max(0, ...lists.map((list) => list.length)); i++) {
        for (const list of lists) if (list[i]) interleaved.push(list[i]);
      }
      let results = mergeWorks([interleaved]);
      if (sort === "cited") results.sort((a, b) => (b.cited_by ?? 0) - (a.cited_by ?? 0));
      if (sort === "recent") results.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
      results = results.slice(0, limit);
      const trimmed = results.map(({ abstract, ...rest }) => ({
        ...rest,
        abstract: abstract ? truncate(abstract, 600) : undefined,
      }));
      const final = check_zotero ? await flagInZotero(trimmed) : trimmed;
      return jsonResult({ query, count: final.length, results: final, errors });
    },
  );

  server.registerTool(
    "lit_get",
    {
      title: "Get an Article by DOI",
      description:
        "Use this to get the full record of one article from its DOI: metadata (Crossref, OpenAlex, Europe PMC), abstract, citation count, open access status, a reference formatted in Angewandte Chemie style, and whether it is already in Zotero.",
      inputSchema: z.object({ doi: doiSchema }),
      annotations: readOnly,
    },
    async ({ doi }: any) => {
      const wanted = normalizeDoi(doi);
      const errors: string[] = [];
      const guard = <T,>(name: string, promise: Promise<T>) =>
        promise.catch((error: Error) => {
          errors.push(`${name}: ${error.message}`);
          return null;
        });
      const [crossref, openalex, epmc] = await Promise.all([
        guard("crossref", crossrefByDoi(wanted)),
        guard("openalex", openAlexByDoi(wanted)),
        guard("europepmc", europePmcByDoi(wanted)),
      ]);
      const lists: Work[][] = [];
      if (crossref) lists.push([fromCrossref(crossref)]);
      if (openalex) lists.push([openalex.work]);
      if (epmc) lists.push([epmc]);
      if (!lists.length) {
        return { isError: true, content: [{ type: "text" as const, text: `DOI not found: ${wanted}. ${errors.join(" ")}` }] };
      }
      const [work] = mergeWorks(lists);
      const [flagged] = await flagInZotero([work]);
      return jsonResult({
        ...flagged,
        reference_count: openalex?.raw?.referenced_works?.length ?? crossref?.["references-count"],
        publisher: crossref?.publisher,
        citation_angewandte: formatAngewandte(work),
        errors,
      });
    },
  );

  server.registerTool(
    "lit_citations",
    {
      title: "Citations of an Article",
      description:
        "Use this to follow the citation graph of an article (OpenAlex): 'citing' lists later works that cite it, 'references' lists the works it cites. Each result says whether it is already in Zotero.",
      inputSchema: z.object({
        doi: doiSchema,
        direction: z.enum(["citing", "references"]).default("citing"),
        sort: z.enum(["cited", "recent"]).default("cited").describe("Only applies to 'citing'"),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      annotations: readOnly,
    },
    async ({ doi, direction, sort, limit }: any) => {
      const wanted = normalizeDoi(doi);
      const found = await openAlexByDoi(wanted);
      if (!found?.work.openalex_id) {
        return { isError: true, content: [{ type: "text" as const, text: `DOI not found in OpenAlex: ${wanted}` }] };
      }
      let total: number;
      let works: Work[];
      if (direction === "citing") {
        ({ total, works } = await openAlexCiting(found.work.openalex_id, limit, sort));
      } else {
        const ids: string[] = found.raw?.referenced_works ?? [];
        total = ids.length;
        works = await openAlexByIds(ids.slice(0, limit));
      }
      const slim = works.map(({ abstract, ...rest }) => rest);
      return jsonResult({
        doi: wanted,
        title: found.work.title,
        direction,
        total,
        results: await flagInZotero(slim, 25),
      });
    },
  );

  server.registerTool(
    "lit_open_access",
    {
      title: "Find a Legal Open Access Copy",
      description:
        "Use this to find a legal, free version of an article (Unpaywall) and, when the article is open access in Europe PMC or the Springer Nature open access collection, to read its full text.",
      inputSchema: z.object({
        doi: doiSchema,
        include_text: z.boolean().default(false).describe("Also return the open access full text when available"),
        max_chars: z.number().int().min(2000).max(200000).default(60000),
      }),
      annotations: readOnly,
    },
    async ({ doi, include_text, max_chars }: any) => {
      const wanted = normalizeDoi(doi);
      const errors: string[] = [];
      const upw: any = await unpaywall(wanted).catch((error: Error) => {
        errors.push(`unpaywall: ${error.message}`);
        return null;
      });
      const best = upw?.best_oa_location;
      const locations = (upw?.oa_locations ?? []).slice(0, 5).map((loc: any) => ({
        url: loc.url_for_pdf || loc.url,
        pdf: Boolean(loc.url_for_pdf),
        version: loc.version,
        license: loc.license,
        host_type: loc.host_type,
        repository: loc.repository_institution,
      }));

      let full_text: { source: string; license?: string; text: string } | undefined;
      if (include_text) {
        const epmc = await europePmcByDoi(wanted).catch(() => null);
        if (epmc?.pmcid && epmc.is_oa) {
          const text = await europePmcFullText(epmc.pmcid).catch(() => null);
          if (text) full_text = { source: `Europe PMC ${epmc.pmcid}`, text: truncate(text, max_chars) };
        }
        if (!full_text) {
          const springer = await springerOpenAccessFullText(wanted).catch(() => null);
          if (springer) full_text = { source: "Springer Nature Open Access API", license: springer.license, text: truncate(springer.text, max_chars) };
        }
        if (!full_text) errors.push("No open access full text available through Europe PMC or Springer Nature OA.");
      }

      return jsonResult({
        doi: wanted,
        title: upw?.title,
        is_oa: upw?.is_oa ?? false,
        oa_status: upw?.oa_status,
        best: best
          ? { url: best.url_for_pdf || best.url, pdf: Boolean(best.url_for_pdf), version: best.version, license: best.license, host_type: best.host_type }
          : null,
        locations,
        full_text,
        errors,
      });
    },
  );

  server.registerTool(
    "substance_info",
    {
      title: "Substance Information (PubChem)",
      description:
        "Use this to look up a chemical substance in PubChem from a name, CAS number, SMILES, InChIKey or CID: identifiers, formula, masses, computed properties, melting/boiling point and density when reported, GHS hazard statements. GHS data is aggregated by PubChem from several notifiers, so it can list more hazards than one supplier's safety data sheet. For bioactivity use ChEMBL.",
      inputSchema: z.object({
        identifier: z.string().min(1).max(2000),
        kind: z.enum(["auto", "name", "cas", "smiles", "inchikey", "cid"]).default("auto"),
      }),
      annotations: readOnly,
    },
    async ({ identifier, kind }: any) => {
      const found = await pubchemCid(identifier, kind);
      if (!found) {
        return { isError: true, content: [{ type: "text" as const, text: `No PubChem compound found for "${identifier}".` }] };
      }
      return jsonResult({ query: identifier, resolved_as: found.resolved_as, ...(await pubchemInfo(found.cid)) });
    },
  );

  server.registerTool(
    "zotero_add",
    {
      title: "Add Articles to Zotero",
      description:
        "Use this when the user asks to save one or more articles (by DOI) to their Zotero library, optionally into a collection (key from list_collections) and with tags. Metadata comes from Crossref. DOIs already in the library are skipped, never duplicated. Only call it on the user's request.",
      inputSchema: z.object({
        dois: z.array(doiSchema).min(1).max(20),
        collection_id: itemKeySchema.optional().describe("Collection key from list_collections"),
        tags: z.array(z.string().min(1).max(100)).max(10).default([]),
      }),
      annotations: writeTool,
    },
    async ({ dois, collection_id, tags }: any) => {
      const { userId } = env();
      const writeKey = process.env.ZOTERO_WRITE_API_KEY;
      if (!writeKey) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Adding to Zotero is disabled: ZOTERO_WRITE_API_KEY is not set on the server." }],
        };
      }
      const added: any[] = [];
      const skipped: any[] = [];
      const failed: any[] = [];
      const toCreate: { doi: string; item: any }[] = [];

      for (const raw of dois as string[]) {
        const doi = normalizeDoi(raw);
        if (toCreate.some((entry) => entry.doi === doi)) {
          skipped.push({ doi, reason: "duplicate in this request" });
          continue;
        }
        try {
          const existing = await findDoiInZotero(userId, doi);
          if (existing.length) {
            skipped.push({ doi, reason: "already in Zotero", zotero_id: existing[0].key });
            continue;
          }
          const message = await crossrefByDoi(doi);
          if (!message) {
            failed.push({ doi, reason: "DOI not found in Crossref" });
            continue;
          }
          toCreate.push({ doi, item: zoteroItemFromCrossref(message, collection_id, Array.from(new Set([...tags, ASSISTANT_TAG]))) });
        } catch (error: any) {
          failed.push({ doi, reason: error.message });
        }
      }

      if (toCreate.length) {
        const response = await fetch(`${ZOTERO_API}/users/${encodeURIComponent(userId)}/items`, {
          method: "POST",
          headers: {
            ...headers(writeKey),
            "Content-Type": "application/json",
            "Zotero-Write-Token": randomBytes(16).toString("hex"),
          },
          body: JSON.stringify(toCreate.map((entry) => entry.item)),
          cache: "no-store",
        });
        const body: any = await response.json().catch(() => null);
        doiIndexCache = null;
        if (!response.ok || !body) {
          for (const entry of toCreate) failed.push({ doi: entry.doi, reason: `Zotero API ${response.status}` });
        } else {
          toCreate.forEach((entry, index) => {
            const key = body.successful?.[index]?.key ?? body.success?.[index];
            if (key) added.push({ doi: entry.doi, zotero_id: key, title: entry.item.title });
            else failed.push({ doi: entry.doi, reason: JSON.stringify(body.failed?.[index] ?? "unknown error").slice(0, 300) });
          });
        }
      }

      return jsonResult({ added, skipped, failed, collection_id: collection_id ?? null });
    },
  );

  server.registerTool(
    "zotero_trash",
    {
      title: "Move an Assistant-Added Article to the Zotero Trash",
      description:
        "Use this only when the user asks to delete an article that this assistant added (via zotero_add). It moves the item to the Zotero trash (recoverable, never a permanent delete) and refuses any item without a tag starting with 'assistant-' (zotero_add adds 'assistant-added'). Other library items cannot be touched.",
      inputSchema: z.object({ item_id: itemKeySchema.describe("Item key from search or zotero_add") }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
    },
    async ({ item_id }: any) => {
      const { userId } = env();
      const writeKey = process.env.ZOTERO_WRITE_API_KEY;
      const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
      if (!writeKey) return fail("Trashing is disabled: ZOTERO_WRITE_API_KEY is not set on the server.");
      const url = `${ZOTERO_API}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(item_id)}`;
      const got = await fetch(url, { headers: headers(writeKey), cache: "no-store" });
      if (!got.ok) return fail(`Item not found (Zotero API ${got.status}).`);
      const item: any = await got.json().catch(() => null);
      const data = item?.data;
      const version = data?.version ?? item?.version;
      const tags: string[] = Array.isArray(data?.tags) ? data.tags.map((t: any) => String(t?.tag ?? "")) : [];
      if (!data || data.itemType === "attachment" || data.itemType === "note") return fail("Only top-level articles can be trashed.");
      if (!tags.some((t) => t.startsWith("assistant-"))) {
        return fail("Refused: this item has no 'assistant-' tag, so it was not added by the assistant. Delete it in Zotero yourself.");
      }
      const patched = await fetch(url, {
        method: "PATCH",
        headers: { ...headers(writeKey), "Content-Type": "application/json", "If-Unmodified-Since-Version": String(version) },
        body: JSON.stringify({ deleted: 1 }),
        cache: "no-store",
      });
      if (!patched.ok) return fail(`Zotero API ${patched.status} while trashing.`);
      return jsonResult({ trashed: item_id, title: data.title ?? null, recoverable: "Zotero trash" });
    },
  );

  server.registerTool(
    "lit_sources",
    {
      title: "Literature Sources Status",
      description:
        "Use this to see which literature sources are active, which API keys are set, and which licensed databases are disabled and why.",
      inputSchema: z.object({}),
      annotations: readOnly,
    },
    async () => jsonResult(sourceStatus()),
  );
}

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
      'Bearer realm="Research Assistant"',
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
