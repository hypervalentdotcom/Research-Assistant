# Zotero Cloud MCP

Private, read-only MCP connector for a Zotero Cloud library, designed for ChatGPT and deployed on Vercel.

The production branch intentionally exposes no Google Drive, OAuth, edit, import, delete, or Zotero write operations. The previous Drive experiment is preserved separately on the `drive-experiment` branch.

## Tools

- `search`: searches Zotero metadata, notes, and indexed full text using `qmode=everything`.
- `fetch`: retrieves one Zotero item, its metadata, abstract, and indexed full text from child attachments when available.
- `fetch_pdf`: returns the original stored Zotero PDF through a short-lived signed download URL. This is read-only and optional; it does not upload anywhere.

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

Optional:

```text
PUBLIC_BASE_URL=https://your-production-domain.example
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

## Add to ChatGPT

Create or edit the custom MCP app in ChatGPT (or a custom connector in Claude) and use the production URL with the token:

```text
https://YOUR-VERCEL-DOMAIN/api/mcp?token=YOUR_MCP_ACCESS_TOKEN
```

Clients that support custom headers can send `Authorization: Bearer YOUR_MCP_ACCESS_TOKEN` instead. Any request without a valid token gets 401.

Suggested app name: **Zotero Cloud**.

After changing MCP tools or metadata, refresh/re-analyze the app in ChatGPT so it reloads the latest descriptors.

## Security

- Keep the GitHub repository private.
- Keep `ZOTERO_API_KEY` only in Vercel environment variables.
- Prefer a dedicated Zotero key with read-only library access.
- Revoke and replace any API key that has been shared in plaintext.
- Production `main` is intentionally read-only.
- `/api/mcp` requires `MCP_ACCESS_TOKEN`. Treat the connector URL as a password; rotate the token in Vercel if it leaks. This is a stopgap until OAuth is added.
