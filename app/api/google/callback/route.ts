import { timingSafeEqual } from "node:crypto";

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

function publicBaseUrl() {
  const configured = process.env.PUBLIC_BASE_URL?.replace(/\/$/, "");
  if (configured) return configured;

  const vercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  if (vercelHost) return `https://${vercelHost.replace(/^https?:\/\//, "").replace(/\/$/, "")}`;

  return "http://localhost:3000";
}

function googleOAuthEnv() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error(
      "Google OAuth is not configured. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to Vercel first.",
    );
  }

  const redirectUri =
    process.env.GOOGLE_REDIRECT_URI || `${publicBaseUrl()}/api/google/callback`;

  return { clientId, clientSecret, redirectUri };
}

function cookieValue(request: Request, name: string) {
  const header = request.headers.get("cookie") || "";
  for (const entry of header.split(";")) {
    const [rawName, ...rawValue] = entry.trim().split("=");
    if (rawName === name) return decodeURIComponent(rawValue.join("="));
  }
  return null;
}

function safeEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character] || character;
  });
}

function html(body: string, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Zotero Cloud – Google Drive setup</title><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:760px;margin:48px auto;padding:0 20px;line-height:1.5;color:#171717}code,textarea{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}textarea{width:100%;min-height:130px;padding:12px;box-sizing:border-box}button{padding:9px 14px;margin-top:8px;cursor:pointer}.box{padding:18px;border:1px solid #ddd;border-radius:12px;background:#fafafa}.warn{font-weight:600}</style></head><body>${body}</body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, max-age=0",
        "Set-Cookie": "zotero_google_oauth_state=; Path=/api/google/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      },
    },
  );
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const providerError = url.searchParams.get("error");
    if (providerError) {
      return html(`<h1>Google Drive authorization cancelled</h1><p>${escapeHtml(providerError)}</p>`, 400);
    }

    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    const expectedState = cookieValue(request, "zotero_google_oauth_state") || "";

    if (!code || !state || !expectedState || !safeEqual(state, expectedState)) {
      return html(
        "<h1>Invalid OAuth callback</h1><p>The authorization state could not be verified. Start again from <code>/api/google/connect</code>.</p>",
        400,
      );
    }

    const { clientId, clientSecret, redirectUri } = googleOAuthEnv();
    const tokenResponse = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
      cache: "no-store",
    });

    const tokenPayload: any = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok) {
      const detail = tokenPayload?.error_description || tokenPayload?.error || `HTTP ${tokenResponse.status}`;
      return html(`<h1>Google OAuth failed</h1><p>${escapeHtml(String(detail))}</p>`, 502);
    }

    const refreshToken = tokenPayload?.refresh_token;
    if (typeof refreshToken !== "string" || !refreshToken) {
      return html(
        "<h1>No refresh token returned</h1><p>Google authorized the account but did not return a refresh token. Go back to <code>/api/google/connect</code> and authorize again. The route requests offline access and forces the consent screen specifically to obtain one.</p>",
        502,
      );
    }

    const escapedToken = escapeHtml(refreshToken);
    return html(`
      <h1>Google Drive authorized</h1>
      <p>The app now has a refresh token for the narrow <code>drive.file</code> scope. It can create and manage files it creates itself; it does not receive blanket access to your existing Drive.</p>
      <div class="box">
        <p class="warn">Treat this value like a password. Do not paste it into ChatGPT or commit it to GitHub.</p>
        <textarea id="token" readonly>${escapedToken}</textarea>
        <button type="button" onclick="navigator.clipboard.writeText(document.getElementById('token').value)">Copy refresh token</button>
      </div>
      <h2>Finish the setup</h2>
      <ol>
        <li>In Vercel, open the <strong>ZoteroCloud</strong> project → Settings → Environment Variables.</li>
        <li>Create <code>GOOGLE_REFRESH_TOKEN</code> and paste the value above.</li>
        <li>Enable it for Production, save, then redeploy.</li>
        <li>Refresh/re-analyze the ZoteroCloud app in ChatGPT so the new <code>save_pdf_to_drive</code> tool is loaded.</li>
      </ol>
      <p>You can close this page after the Vercel variable is saved.</p>
    `);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected OAuth callback error.";
    return html(`<h1>Setup error</h1><p>${escapeHtml(message)}</p>`, 500);
  }
}
