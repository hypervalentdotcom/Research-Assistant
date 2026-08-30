import { createHmac, randomUUID } from "node:crypto";
import { createMcpHandler } from "mcp-handler";
import { z } from "zod";

const ZOTERO_API = "https://api.zotero.org";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_DRIVE_UPLOAD_ENDPOINT = "https://www.googleapis.com/upload/drive/v3/files";
const MAX_PDF_BYTES = 100 * 1024 * 1024;

function env() {
  const apiKey = process.env.ZOTERO_API_KEY;
  const userId = process.env.ZOTERO_USER_ID;

  if (!apiKey || !userId) {
    throw new Error("Missing ZOTERO_API_KEY or ZOTERO_USER_ID environment variable.");
  }

  return { apiKey, userId };
}

function googleDriveEnv() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN;

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      `Google Drive is not connected. Configure GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, visit ${publicBaseUrl()}/api/google/connect once, then save the returned refresh token as GOOGLE_REFRESH_TOKEN in Vercel and redeploy.`,
    );
  }

  return { clientId, clientSecret, refreshToken };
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

function safeDriveFilename(value: string) {
  const trimmed = value.replace(/[\r\n]/g, " ").trim().slice(0, 180) || "zotero.pdf";
  return trimmed.toLowerCase().endsWith(".pdf") ? trimmed : `${trimmed}.pdf`;
}

async function downloadStoredPdf(userId: string, attachmentKey: string) {
  const { apiKey } = env();
  const response = await fetch(
    `${ZOTERO_API}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(attachmentKey)}/file`,
    {
      headers: {
        "Zotero-API-Key": apiKey,
        "Zotero-API-Version": "3",
      },
      cache: "no-store",
      redirect: "follow",
    },
  );

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Unable to download Zotero PDF (${response.status}): ${detail.slice(0, 300)}`);
  }

  const declaredSize = Number(response.headers.get("content-length") || 0);
  if (declaredSize > MAX_PDF_BYTES) {
    throw new Error("The Zotero PDF is larger than the 100 MB direct-upload limit.");
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_PDF_BYTES) {
    throw new Error("The Zotero PDF is larger than the 100 MB direct-upload limit.");
  }

  return bytes;
}

async function googleAccessToken() {
  const { clientId, clientSecret, refreshToken } = googleDriveEnv();
  const response = await fetch(GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    cache: "no-store",
  });

  const payload: any = await response.json().catch(() => ({}));
  if (!response.ok || typeof payload?.access_token !== "string") {
    const detail = payload?.error_description || payload?.error || `HTTP ${response.status}`;
    throw new Error(`Google OAuth token refresh failed: ${detail}`);
  }

  return payload.access_token as string;
}

async function uploadPdfToDrive(pdf: Buffer, filename: string) {
  const accessToken = await googleAccessToken();
  const boundary = `zotero_cloud_${randomUUID()}`;
  const metadata = JSON.stringify({ name: filename });
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
        `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
      "utf8",
    ),
    pdf,
    Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
  ]);

  const params = new URLSearchParams({
    uploadType: "multipart",
    fields: "id,name,mimeType,webViewLink,parents",
  });

  const response = await fetch(`${GOOGLE_DRIVE_UPLOAD_ENDPOINT}?${params.toString()}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": `multipart/related; boundary=${boundary}`,
    },
    body,
    cache: "no-store",
  });

  const payload: any = await response.json().catch(() => ({}));
  if (!response.ok || typeof payload?.id !== "string") {
    const detail = payload?.error?.message || payload?.error_description || `HTTP ${response.status}`;
    throw new Error(`Google Drive upload failed: ${detail}`);
  }

  return payload;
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

const savePdfToDriveOutputSchema = z.object({
  id: z.string(),
  attachment_id: z.string(),
  drive_file_id: z.string(),
  file_name: z.string(),
  drive_url: z.string(),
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
        "Use this after search when you need the original stored PDF attachment for a Zotero item as a transferable file.",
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
    "save_pdf_to_drive",
    {
      title: "Save Zotero PDF to Google Drive",
      description:
        "Use this only when the user explicitly asks to copy or save a stored Zotero PDF into their Google Drive. It creates a new PDF file in the root of My Drive and does not modify Zotero.",
      inputSchema: z.object({
        id: z.string().min(1).describe("Zotero parent item key or PDF attachment key"),
        file_name: z
          .string()
          .min(1)
          .max(180)
          .optional()
          .describe("Optional destination PDF filename. Defaults to the Zotero attachment filename."),
      }),
      outputSchema: savePdfToDriveOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
        idempotentHint: false,
      },
    },
    async ({ id, file_name }) => {
      const { userId } = env();
      const attachment: any = await getPdfAttachment(userId, id);

      if (!attachment) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "No stored PDF attachment is available for this Zotero item. Linked local files cannot be uploaded from Zotero Cloud.",
            },
          ],
        };
      }

      const attachmentKey = attachment.key;
      const filename = safeDriveFilename(
        file_name || attachment?.data?.filename || `${attachmentKey}.pdf`,
      );
      const pdf = await downloadStoredPdf(userId, attachmentKey);
      const driveFile = await uploadPdfToDrive(pdf, filename);
      const driveUrl =
        driveFile.webViewLink || `https://drive.google.com/file/d/${encodeURIComponent(driveFile.id)}/view`;

      const structuredContent = {
        id,
        attachment_id: attachmentKey,
        drive_file_id: driveFile.id,
        file_name: driveFile.name || filename,
        drive_url: driveUrl,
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
}, {
  serverInfo: {
    name: "Zotero Cloud",
    version: "0.5.0",
  },
});

export { handler as GET, handler as POST };
