import { createHmac, timingSafeEqual } from "node:crypto";

const ZOTERO_API = "https://api.zotero.org";

function env() {
  const apiKey = process.env.ZOTERO_API_KEY;
  const userId = process.env.ZOTERO_USER_ID;

  if (!apiKey || !userId) {
    throw new Error("Missing ZOTERO_API_KEY or ZOTERO_USER_ID environment variable.");
  }

  return { apiKey, userId };
}

function expectedSignature(attachmentKey: string, expiresAt: number) {
  const { apiKey } = env();
  return createHmac("sha256", apiKey)
    .update(`${attachmentKey}:${expiresAt}`)
    .digest("hex");
}

function validSignature(actual: string, expected: string) {
  if (!/^[a-f0-9]{64}$/i.test(actual)) return false;
  const actualBuffer = Buffer.from(actual, "hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function safeFilename(value: string) {
  return value.replace(/[\r\n"\\]/g, "_").slice(0, 180) || "zotero.pdf";
}

export async function GET(
  request: Request,
  context: { params: Promise<{ key: string }> },
) {
  try {
    const { key } = await context.params;
    const url = new URL(request.url);
    const exp = Number(url.searchParams.get("exp"));
    const sig = url.searchParams.get("sig") || "";

    if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000)) {
      return new Response("Expired or invalid download link", { status: 403 });
    }

    const expected = expectedSignature(key, exp);
    if (!validSignature(sig, expected)) {
      return new Response("Invalid download signature", { status: 403 });
    }

    const { apiKey, userId } = env();
    const commonHeaders = {
      "Zotero-API-Key": apiKey,
      "Zotero-API-Version": "3",
    };

    const metadataResponse = await fetch(
      `${ZOTERO_API}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(key)}`,
      {
        headers: { ...commonHeaders, Accept: "application/json" },
        cache: "no-store",
      },
    );

    if (!metadataResponse.ok) {
      return new Response("Zotero attachment not found", { status: metadataResponse.status });
    }

    const metadata: any = await metadataResponse.json();
    const data = metadata?.data ?? {};
    const filename = safeFilename(data.filename || `${key}.pdf`);
    const isPdf = data.contentType === "application/pdf" || filename.toLowerCase().endsWith(".pdf");
    const isStored = data.linkMode === "imported_file" || data.linkMode === "imported_url";

    if (data.itemType !== "attachment" || !isPdf || !isStored) {
      return new Response("Attachment is not a stored PDF", { status: 400 });
    }

    const fileResponse = await fetch(
      `${ZOTERO_API}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(key)}/file`,
      {
        headers: commonHeaders,
        cache: "no-store",
        redirect: "follow",
      },
    );

    if (!fileResponse.ok || !fileResponse.body) {
      const detail = await fileResponse.text().catch(() => "");
      return new Response(`Unable to download Zotero PDF: ${detail.slice(0, 300)}`, {
        status: fileResponse.status || 502,
      });
    }

    const responseHeaders = new Headers();
    responseHeaders.set("Content-Type", fileResponse.headers.get("content-type") || "application/pdf");
    responseHeaders.set("Content-Disposition", `attachment; filename="${filename}"`);
    responseHeaders.set("Cache-Control", "private, no-store, max-age=0");

    const contentLength = fileResponse.headers.get("content-length");
    if (contentLength) responseHeaders.set("Content-Length", contentLength);

    const etag = fileResponse.headers.get("etag");
    if (etag) responseHeaders.set("ETag", etag);

    return new Response(fileResponse.body, {
      status: 200,
      headers: responseHeaders,
    });
  } catch (error) {
    console.error("Zotero PDF proxy error", error);
    return new Response("Internal server error", { status: 500 });
  }
}
