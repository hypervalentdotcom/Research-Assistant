# Research Assistant (MCP)

Private MCP research assistant deployed on Vercel: it searches the open scholarly literature and the user's Zotero Cloud library, links the two, and can add references to Zotero.

The only write operations are `zotero_add` (creates items, tagged `assistant-added`) and `zotero_trash` (moves to the Zotero trash only items carrying an `assistant-` tag, never a permanent delete), and it stays disabled unless `ZOTERO_WRITE_API_KEY` is set. No Google Drive features. The previous Drive experiment is preserved separately on the `drive-experiment` branch.

## Literature tools (open APIs only)

- `lit_search`: searches OpenAlex and Europe PMC, merged and de-duplicated by DOI, with year range, open-access filter and sort (relevance, cited, recent). Each result says whether it is already in Zotero (`in_zotero`).
- `lit_get`: full record for one DOI (Crossref + OpenAlex + Europe PMC), abstract, citation count, open access status, reference in Angewandte Chemie style, `in_zotero`.
- `lit_citations`: citation graph from OpenAlex, `citing` (later works) or `references` (works it cites), flagged with `in_zotero`.
- `lit_open_access`: legal open access copies from Unpaywall, and the full text when the article is open access in Europe PMC or the Springer Nature open access collection (CC BY).
- `substance_info`: PubChem record from a name, CAS, SMILES, InChIKey or CID: identifiers, masses, properties, melting/boiling point, density, GHS hazard statements.
- `zotero_trash`: moves an article added by the assistant (tag `assistant-*`) to the Zotero trash; refuses anything else.
- `zotero_add`: adds DOIs to the Zotero library (metadata from Crossref), optionally in a collection and with tags. Skips DOIs already present.
- `lit_sources`: active sources, keys set, and disabled sources with the reason.

Licensed databases are deliberately not wired: Elsevier (Scopus, ScienceDirect), Wiley TDM and Web of Science terms forbid passing their content through a third-party LLM; Springer Nature subscribed content is unclear (only the CC BY open access API is used); NIST WebBook has no API; SciFinder-n and Reaxys have no API access yet. They appear as disabled slots in `lit_sources`.

## Zotero tools

- `search`: searches Zotero metadata, notes, and indexed full text using `qmode=everything`.
- `fetch`: retrieves one Zotero item, its metadata, abstract, and indexed full text from child attachments when available.
- `fetch_pdf`: returns the original stored Zotero PDF through a short-lived signed download URL. This is read-only and optional; it does not upload anywhere.
- `cite`: formatted bibliography entries or in-text citations for up to 50 items, in any CSL style (default `angewandte-chemie`).
- `get_annotations`: the user's PDF annotations (highlighted text, comment, page, colour) and child notes for an item.
- `list_collections` / `list_collection_items`: browse collections and their items, most recently added first.
- `lookup_doi`: checks whether a DOI is already in the library (matches the DOI field, `Extra`, or a doi.org URL).

For normal research/context use, ChatGPT should use `search` first and then `fetch` on the relevant item. `fetch` is the tool that provides the article text context when Zotero has indexed the attachment.

## Requirements

- Node.js 20+
- A Zotero Web API key with read-only access to the target library
- The numeric Zotero User ID

## Environment variables

Create these variables in Vercel. Never commit them to GitHub.

```text
ZOTERO_API_KEY=your_read_only_key
ZOTERO_USER_ID=your_numeric_user_id
MCP_ACCESS_TOKEN=at_least_32_random_characters
```

Generate the access token with `openssl rand -hex 32`. Without it, `/api/mcp` answers 503 (fail closed).

Optional for OAuth:

```text
OAUTH_PASSWORD=login_password_at_least_12_chars   # default: MCP_ACCESS_TOKEN
OAUTH_SECRET=at_least_32_random_characters        # default: derived from MCP_ACCESS_TOKEN
```

Optional:

```text
PUBLIC_BASE_URL=https://your-production-domain.example
```

Literature tools:

```text
CONTACT_EMAIL=you@example.org          # required by Unpaywall, also sent to Crossref (polite pool)
OPENALEX_API_KEY=...                   # free key from openalex.org/settings/api ($1/day budget; without it a tiny shared budget)
SPRINGER_API_KEY=...                   # optional, free key from dev.springernature.com (open access full text)
ZOTERO_WRITE_API_KEY=...               # optional, Zotero key with write access, enables zotero_add
```

## Local development

```bash
npm install
npm run dev
```

The MCP endpoint is:

```text
http://localhost:3000/api/mcp
```

## Deploy to Vercel from GitHub

1. Import this GitHub repository into Vercel.
2. Keep the framework preset on Next.js / auto-detect.
3. Do not set a custom Output Directory.
4. Add `ZOTERO_API_KEY` and `ZOTERO_USER_ID` under Project Settings > Environment Variables.
5. Enable them for Production (and Preview if desired).
6. Deploy or redeploy.

The production MCP endpoint is expected at:

```text
https://YOUR-VERCEL-DOMAIN/api/mcp
```

## Connect a client

### OAuth (recommended)

Add the plain URL, without token, as a custom connector in Claude or ChatGPT:

```text
https://YOUR-VERCEL-DOMAIN/api/mcp
```

The client discovers the OAuth server, registers itself and opens a login page. The password is `OAUTH_PASSWORD` if set, otherwise `MCP_ACCESS_TOKEN`. Access tokens last 1 hour and are renewed silently with a refresh token (90 days, renewed on each use), so the login is a one-time step.

Endpoints (MCP authorization spec, OAuth 2.1 with PKCE S256 and dynamic client registration):

- `/.well-known/oauth-protected-resource/api/mcp` (RFC 9728)
- `/.well-known/oauth-authorization-server` (RFC 8414), also served at `/.well-known/openid-configuration`
- `/oauth/register` (RFC 7591), `/oauth/authorize`, `/oauth/token`

The server is stateless: clients, codes and tokens are HMAC-signed with a key derived from `OAUTH_SECRET`, or from `MCP_ACCESS_TOKEN` when unset. Rotating that secret revokes every OAuth client and token at once. OAuth access tokens are only accepted in the `Authorization` header.

### Static token (legacy, still supported)

```text
https://YOUR-VERCEL-DOMAIN/api/mcp?token=YOUR_MCP_ACCESS_TOKEN
```

or `Authorization: Bearer YOUR_MCP_ACCESS_TOKEN`. Any request without a valid credential gets 401 with a `WWW-Authenticate` header pointing to the OAuth metadata.

Suggested app name: **Research Assistant**.

After changing MCP tools or metadata, refresh/re-analyze the app in ChatGPT so it reloads the latest descriptors.

## Security

- Keep the GitHub repository private.
- Keep `ZOTERO_API_KEY` only in Vercel environment variables.
- Prefer a dedicated Zotero key with read-only library access.
- Revoke and replace any API key that has been shared in plaintext.
- Production `main` only writes to Zotero through `zotero_add` and `zotero_trash` (the latter limited to `assistant-` tagged items), and only when `ZOTERO_WRITE_API_KEY` is set. Use a separate key for it, so the main key can stay read-only.
- `/api/mcp` requires `MCP_ACCESS_TOKEN`. Treat a `?token=` connector URL as a password; rotate the token in Vercel if it leaks. Prefer OAuth.
