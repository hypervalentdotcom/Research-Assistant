// Authorization endpoint: a single-user login page. The password is OAUTH_PASSWORD,
// or MCP_ACCESS_TOKEN when OAUTH_PASSWORD is unset.
import {
  SCOPE,
  constantTimeEqual,
  getClient,
  issueCode,
  issueFormState,
  loginPassword,
  oauthConfigured,
  origin,
  resolveResource,
  verify,
} from "../../../lib/oauth";

const pageHeaders = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  // No form-action: browsers apply it to the redirect that follows the POST,
  // which would block the hop back to the client's redirect_uri.
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
};

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(body: string, status = 200) {
  return new Response(
    `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Research Assistant · Connexion</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:4rem auto;padding:0 1rem;color:#222}
h1{font-size:1.3rem}input{width:100%;padding:.6rem;font:inherit;box-sizing:border-box;margin:.4rem 0 1rem}
button{padding:.6rem 1.2rem;font:inherit;cursor:pointer}.muted{color:#666;font-size:.9rem}.err{color:#b00020}</style>
</head><body>${body}</body></html>`,
    { status, headers: pageHeaders },
  );
}

function errorPage(message: string, status = 400) {
  return page(`<h1>Research Assistant</h1><p class="err">${escapeHtml(message)}</p>`, status);
}

function redirectWith(redirectUri: string, params: Record<string, string | undefined>) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
  return new Response(null, { status: 302, headers: { Location: url.toString(), "Cache-Control": "no-store" } });
}

type Pending = {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string;
  state?: string;
};

function validate(request: Request, params: URLSearchParams): Response | Pending {
  const clientId = params.get("client_id");
  const client = getClient(clientId);
  if (!clientId || !client) return errorPage("Client inconnu. Reconnecte le connecteur pour qu'il se réenregistre.");

  const redirectUri = params.get("redirect_uri") || (client.redirect_uris.length === 1 ? client.redirect_uris[0] : "");
  if (!client.redirect_uris.includes(redirectUri)) return errorPage("redirect_uri non enregistrée pour ce client.");

  const state = params.get("state") ?? undefined;
  const fail = (error: string, description: string) =>
    redirectWith(redirectUri, { error, error_description: description, state });

  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported");
  const challenge = params.get("code_challenge") || "";
  if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
  }
  const requestedScopes = (params.get("scope") || SCOPE).split(" ").filter(Boolean);
  if (requestedScopes.some((s) => s !== SCOPE)) return fail("invalid_scope", `Only ${SCOPE} is available`);
  const resource = resolveResource(request, params.get("resource"));
  if (!resource) return fail("invalid_target", "Unknown resource");

  return { client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, scope: SCOPE, resource, state };
}

function loginForm(pending: Pending, clientName: string, error?: string) {
  const formState = issueFormState(
    Object.fromEntries(Object.entries(pending).filter(([, v]) => v !== undefined)) as Record<string, string>,
  );
  const host = new URL(pending.redirect_uri).host || pending.redirect_uri;
  return page(
    `<h1>Autoriser l'accès à Research Assistant</h1>
<p><strong>${escapeHtml(clientName)}</strong> demande un accès en lecture seule à ta bibliothèque Zotero.</p>
<p class="muted">Retour vers : ${escapeHtml(host)}</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="form_state" value="${escapeHtml(formState)}">
<label for="password">Mot de passe</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit" name="decision" value="allow">Autoriser</button>
<button type="submit" name="decision" value="deny" formnovalidate>Refuser</button>
</form>`,
    error ? 401 : 200,
  );
}

export function GET(request: Request) {
  if (!oauthConfigured()) return errorPage("OAuth n'est pas configuré sur ce serveur.", 503);
  const result = validate(request, new URL(request.url).searchParams);
  if (result instanceof Response) return result;
  const client = getClient(result.client_id)!;
  return loginForm(result, client.client_name || "Un client MCP");
}

export async function POST(request: Request) {
  if (!oauthConfigured()) return errorPage("OAuth n'est pas configuré sur ce serveur.", 503);
  const form = new URLSearchParams(await request.text());
  const pending = verify<Pending>("form", form.get("form_state"));
  if (!pending) return errorPage("Formulaire expiré. Relance la connexion depuis ton client.");
  const client = getClient(pending.client_id);
  if (!client || !client.redirect_uris.includes(pending.redirect_uri)) return errorPage("Client inconnu.");

  if (form.get("decision") === "deny") {
    return redirectWith(pending.redirect_uri, { error: "access_denied", state: pending.state });
  }

  const expected = loginPassword()!;
  if (!constantTimeEqual((form.get("password") || "").trim(), expected)) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return loginForm(pending, client.client_name || "Un client MCP", "Mot de passe incorrect.");
  }

  const code = issueCode({
    client_id: pending.client_id,
    redirect_uri: pending.redirect_uri,
    code_challenge: pending.code_challenge,
    scope: pending.scope,
    resource: pending.resource,
  });
  return redirectWith(pending.redirect_uri, { code, state: pending.state, iss: origin(request) });
}
