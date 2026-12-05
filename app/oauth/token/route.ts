import {
  SCOPE,
  clientSecretFor,
  constantTimeEqual,
  getClient,
  issueTokens,
  oauthConfigured,
  oauthError,
  json,
  pkceMatches,
  preflight,
  readForm,
  verify,
} from "../../../lib/oauth";

function clientCredentials(request: Request, form: URLSearchParams) {
  const authorization = request.headers.get("authorization") || "";
  const basic = authorization.match(/^Basic\s+(.+)$/i);
  if (basic) {
    const decoded = Buffer.from(basic[1], "base64").toString("utf8");
    const index = decoded.indexOf(":");
    if (index > 0) {
      return {
        id: decodeURIComponent(decoded.slice(0, index)),
        secret: decodeURIComponent(decoded.slice(index + 1)),
      };
    }
  }
  return { id: form.get("client_id"), secret: form.get("client_secret") };
}

export async function POST(request: Request) {
  if (!oauthConfigured()) return oauthError("temporarily_unavailable", "OAuth is not configured", 503);

  const form = await readForm(request);
  const credentials = clientCredentials(request, form);
  const clientId = credentials.id;
  const client = getClient(clientId);
  if (!clientId || !client) return oauthError("invalid_client", "Unknown client", 401);

  if (client.auth !== "none") {
    if (!credentials.secret || !constantTimeEqual(credentials.secret, clientSecretFor(clientId))) {
      return oauthError("invalid_client", "Invalid client secret", 401);
    }
  }

  const grantType = form.get("grant_type");

  if (grantType === "authorization_code") {
    const code = verify<{
      client_id: string;
      redirect_uri: string;
      code_challenge: string;
      scope: string;
      resource: string;
    }>("code", form.get("code"));
    if (!code || code.client_id !== clientId) return oauthError("invalid_grant", "Invalid or expired code");
    if (form.get("redirect_uri") !== code.redirect_uri) return oauthError("invalid_grant", "redirect_uri mismatch");
    if (!pkceMatches(form.get("code_verifier") || "", code.code_challenge)) {
      return oauthError("invalid_grant", "PKCE verification failed");
    }
    const resource = form.get("resource");
    if (resource && resource.replace(/\/$/, "") !== code.resource) {
      return oauthError("invalid_target", "resource does not match the authorization request");
    }
    return json(issueTokens({ client_id: clientId, scope: code.scope, resource: code.resource }));
  }

  if (grantType === "refresh_token") {
    const refresh = verify<{ client_id: string; scope: string; resource: string }>("refresh", form.get("refresh_token"));
    if (!refresh || refresh.client_id !== clientId) return oauthError("invalid_grant", "Invalid or expired refresh token");
    return json(issueTokens({ client_id: clientId, scope: refresh.scope || SCOPE, resource: refresh.resource }));
  }

  return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token");
}

export const OPTIONS = preflight;
