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

const handler = createMcpHandler((server) => {
  server.registerTool(
    "search",
    {
      title: "Search Zotero Cloud",
      description:
        "Use this when you need to search the user's Zotero Cloud library by title, author, metadata, notes, or indexed full text.",
      inputSchema: z.object({
        query: z.string().min(1).describe("Natural-language or keyword search query"),
      }),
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

      const results = items.map((item) => ({
        id: item.key,
        title: itemTitle(item),
        url: itemUrl(userId, item.key),
      }));

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ results }),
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
        "Use this when you need the metadata and indexed attachment text for a specific Zotero item returned by search.",
      inputSchema: z.object({
        id: z.string().min(1).describe("Zotero item key returned by search"),
      }),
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

      const payload = {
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
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(payload),
          },
        ],
      };
    },
  );
}, {
  serverInfo: {
    name: "Zotero Cloud",
    version: "0.3.0",
  },
});

export { handler as GET, handler as POST };
