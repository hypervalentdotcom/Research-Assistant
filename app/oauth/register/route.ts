// Dynamic Client Registration (RFC 7591). Stateless: the client_id is a signed
// description of the client, so nothing has to be stored.
import { Client, clientSecretFor, json, oauthConfigured, oauthError, preflight, sign, validRedirectUri } from "../../../lib/oauth";

export async function POST(request: Request) {
  if (!oauthConfigured()) return oauthError("temporarily_unavailable", "OAuth is not configured", 503);

  const body: any = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return oauthError("invalid_client_metadata", "Expected a JSON body");

  const redirectUris = body.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10) {
    return oauthError("invalid_redirect_uri", "redirect_uris must list 1 to 10 URIs");
  }
  if (!redirectUris.every(validRedirectUri)) {
    return oauthError("invalid_redirect_uri", "Only https, loopback http or private-use scheme redirect URIs are allowed");
  }

  const requestedAuth = body.token_endpoint_auth_method ?? "none";
  if (!["none", "client_secret_post", "client_secret_basic"].includes(requestedAuth)) {
    return oauthError("invalid_client_metadata", "Unsupported token_endpoint_auth_method");
  }

  const grantTypes = body.grant_types ?? ["authorization_code", "refresh_token"];
  if (!Array.isArray(grantTypes) || grantTypes.some((g: unknown) => g !== "authorization_code" && g !== "refresh_token")) {
    return oauthError("invalid_client_metadata", "Unsupported grant_types");
  }

  const clientName = typeof body.client_name === "string" ? body.client_name.slice(0, 100) : undefined;
  const client: Client = { redirect_uris: redirectUris, client_name: clientName, auth: requestedAuth };
  const clientId = sign("client", client);

  const response: Record<string, unknown> = {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: redirectUris,
    client_name: clientName,
    token_endpoint_auth_method: requestedAuth,
    grant_types: grantTypes,
    response_types: ["code"],
  };
  if (requestedAuth !== "none") {
    response.client_secret = clientSecretFor(clientId);
    response.client_secret_expires_at = 0;
  }

  return json(response, 201);
}

export const OPTIONS = preflight;
