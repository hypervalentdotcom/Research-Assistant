import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createMcpHandler } from "mcp-handler";
import { z } from "zod";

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
}, {
  serverInfo: {
    name: "Zotero Cloud",
    version: "0.5.1",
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

  if (!sameToken(providedToken(request), expected)) {
    return new Response("Unauthorized", {
      status: 401,
      headers: { "Cache-Control": "no-store" },
    });
  }

  return handler(request);
}

export { protectedHandler as GET, protectedHandler as POST, protectedHandler as DELETE };
