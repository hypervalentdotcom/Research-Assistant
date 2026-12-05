// Minimal, stateless OAuth 2.1 authorization server for a single-user MCP server.
//
// Every artefact (client_id, authorization code, access/refresh token, login form state)
// is a JSON payload signed with HMAC-SHA256. Nothing is stored: rotating OAUTH_SECRET
// (or MCP_ACCESS_TOKEN when OAUTH_SECRET is unset) revokes every client and token at once.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const SCOPE = "zotero:read";
export const MCP_PATH = "/api/mcp";

const ACCESS_TTL = 60 * 60; // 1 hour
const REFRESH_TTL = 90 * 24 * 60 * 60; // 90 days, renewed on each refresh
const CODE_TTL = 5 * 60;
const FORM_TTL = 10 * 60;

type TokenType = "client" | "code" | "access" | "refresh" | "form";

function rootSecret() {
  const secret = process.env.OAUTH_SECRET || process.env.MCP_ACCESS_TOKEN;
  if (!secret || secret.length < 32) return null;
  return secret;
}

export function oauthConfigured() {
  return rootSecret() !== null && loginPassword() !== null;
}

function signingKey() {
  const secret = rootSecret();
  if (!secret) throw new Error("OAuth is not configured");
  return createHmac("sha256", secret).update("zotero-cloud-oauth-v1").digest();
}

export function loginPassword() {
  const custom = process.env.OAUTH_PASSWORD;
  if (custom && custom.length >= 12) return custom;
  return process.env.MCP_ACCESS_TOKEN && process.env.MCP_ACCESS_TOKEN.length >= 32
    ? process.env.MCP_ACCESS_TOKEN
    : null;
}

export function constantTimeEqual(actual: string, expected: string) {
  const a = createHash("sha256").update(actual).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function b64url(input: Buffer | string) {
  return Buffer.from(input).toString("base64url");
}

export function sign(typ: TokenType, payload: Record<string, unknown>, ttlSeconds?: number) {
  const now = Math.floor(Date.now() / 1000);
  const body: Record<string, unknown> = { ...payload, typ, iat: now };
  if (ttlSeconds) body.exp = now + ttlSeconds;
  const encoded = b64url(JSON.stringify(body));
  const mac = createHmac("sha256", signingKey()).update(`${typ}.${encoded}`).digest();
  return `${encoded}.${b64url(mac)}`;
}

export function verify<T = Record<string, any>>(typ: TokenType, token: string | null | undefined): T | null {
  if (!token || token.length > 8192) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, mac] = parts;
  let expected: Buffer;
  try {
    expected = createHmac("sha256", signingKey()).update(`${typ}.${encoded}`).digest();
  } catch {
    return null;
  }
  const actual = Buffer.from(mac, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const body = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (body.typ !== typ) return null;
    if (typeof body.exp === "number" && body.exp < Math.floor(Date.now() / 1000)) return null;
    return body as T;
  } catch {
    return null;
  }
}

export function origin(request: Request) {
  const configured = process.env.PUBLIC_BASE_URL?.replace(/\/$/, "");
  if (configured) return configured;
  const url = new URL(request.url);
  const proto = request.headers.get("x-forwarded-proto") || url.protocol.replace(":", "");
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || url.host;
  return `${proto}://${host}`;
}

export function resourceUrl(request: Request) {
  return `${origin(request)}${MCP_PATH}`;
}

function sameResource(requested: string, expected: string) {
  return requested.replace(/\/$/, "") === expected;
}

export function resolveResource(request: Request, requested: string | null) {
  const expected = resourceUrl(request);
  if (!requested) return expected;
  return sameResource(requested, expected) ? expected : null;
}

// ---------- Metadata ----------

export function authorizationServerMetadata(request: Request) {
  const base = origin(request);
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    scopes_supported: [SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    code_challenge_methods_supported: ["S256"],
    service_documentation: "https://github.com/hypervalentdotcom/Research-Assistant",
  };
}

export function protectedResourceMetadata(request: Request) {
  return {
    resource: resourceUrl(request),
    authorization_servers: [origin(request)],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Research Assistant",
  };
}

export function resourceMetadataUrl(request: Request) {
  return `${origin(request)}/.well-known/oauth-protected-resource${MCP_PATH}`;
}

// ---------- Clients (dynamic registration, stateless) ----------

export type Client = {
  redirect_uris: string[];
  client_name?: string;
  auth: "none" | "client_secret_post" | "client_secret_basic";
};

export function validRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  // Private-use schemes for native apps (RFC 8252), e.g. com.example.app:/callback
  return /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:$/i.test(url.protocol);
}

export function clientSecretFor(clientId: string) {
  return createHmac("sha256", signingKey()).update(`client-secret.${clientId}`).digest("base64url");
}

export function getClient(clientId: string | null | undefined) {
  return verify<Client>("client", clientId);
}

// ---------- PKCE ----------

export function pkceMatches(verifier: string, challenge: string) {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = createHash("sha256").update(verifier).digest("base64url");
  return constantTimeEqual(computed, challenge);
}

// ---------- Tokens ----------

export function issueCode(fields: {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string;
}) {
  return sign("code", fields, CODE_TTL);
}

export function issueFormState(fields: Record<string, string>) {
  return sign("form", fields, FORM_TTL);
}

export function issueTokens(fields: { client_id: string; scope: string; resource: string }) {
  return {
    access_token: sign("access", { aud: fields.resource, scope: fields.scope, cid: fields.client_id }, ACCESS_TTL),
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: sign("refresh", fields, REFRESH_TTL),
    scope: fields.scope,
  };
}

export function verifyAccessToken(request: Request, token: string) {
  const body = verify<{ aud: string; scope: string }>("access", token);
  if (!body) return false;
  return sameResource(body.aud, resourceUrl(request));
}

// ---------- HTTP helpers ----------

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

export function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders, ...extra },
  });
}

export function oauthError(error: string, description: string, status = 400) {
  return json({ error, error_description: description }, status);
}

export function preflight() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

export async function readForm(request: Request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/json")) {
    const data = await request.json().catch(() => ({}));
    return new URLSearchParams(Object.entries(data ?? {}).map(([k, v]) => [k, String(v)]));
  }
  return new URLSearchParams(await request.text());
}
