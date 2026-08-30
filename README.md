# Zotero Cloud MCP

Private, read-only MCP connector for a Zotero Cloud library, designed for ChatGPT and deployed on Vercel.

## Tools

- `search`: searches Zotero metadata, notes, and indexed full text using `qmode=everything`.
- `fetch`: retrieves one Zotero item, its metadata, and indexed full text from child attachments when available.

The connector does not expose any write, edit, delete, or import tool.

## Requirements

- Node.js 20+
- A Zotero Web API key with read-only access to the target library
- The numeric Zotero User ID

## Environment variables

Create these variables in Vercel. Never commit them to GitHub.

```text
ZOTERO_API_KEY=your_read_only_key
ZOTERO_USER_ID=your_numeric_user_id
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
3. Do not set a custom Output Directory. Use Vercel's automatic Next.js output handling.
4. Add `ZOTERO_API_KEY` and `ZOTERO_USER_ID` under Project Settings > Environment Variables.
5. Enable the variables for Production (and Preview if desired).
6. Deploy or redeploy.

The production MCP endpoint will be:

```text
https://YOUR-VERCEL-DOMAIN/api/mcp
```

## Add to ChatGPT

Create or edit the custom MCP app in ChatGPT and use the production `/api/mcp` URL. No additional MCP authentication is required because the Zotero API key remains a server-side Vercel secret.

Suggested app name: **Zotero Cloud**.

## Security

- Keep the GitHub repository private.
- Keep `ZOTERO_API_KEY` only in Vercel environment variables.
- Prefer a dedicated Zotero key with read-only library access.
- Revoke and replace any API key that has been shared in plaintext.
