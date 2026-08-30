# Zotero Cloud MCP

Private MCP connector for a Zotero Cloud library, designed for ChatGPT and deployed on Vercel. Zotero access stays read-only. An optional Google Drive tool can copy a stored Zotero PDF into the user's My Drive.

## Tools

- `search`: searches Zotero metadata, notes, and indexed full text using `qmode=everything`.
- `fetch`: retrieves one Zotero item, its metadata, and indexed full text from child attachments when available.
- `fetch_pdf`: returns the original stored Zotero PDF through a short-lived signed download URL.
- `save_pdf_to_drive`: downloads a stored Zotero PDF server-side and creates a new PDF in the root of My Drive.

`search`, `fetch`, and `fetch_pdf` are read-only. `save_pdf_to_drive` never modifies Zotero; its only write side effect is creating a new Google Drive file.

## Requirements

- Node.js 20+
- A Zotero Web API key with read-only access to the target library
- The numeric Zotero User ID
- Optional for Drive upload: a Google Cloud OAuth 2.0 Web application with the Google Drive API enabled

## Environment variables

Create secrets in Vercel. Never commit them to GitHub.

Required for Zotero:

```text
ZOTERO_API_KEY=your_read_only_key
ZOTERO_USER_ID=your_numeric_user_id
```

Required for direct Google Drive upload:

```text
GOOGLE_CLIENT_ID=your_google_oauth_client_id
GOOGLE_CLIENT_SECRET=your_google_oauth_client_secret
GOOGLE_REFRESH_TOKEN=added_after_the_one_time_oauth_flow
```

Optional:

```text
PUBLIC_BASE_URL=https://your-production-domain.example
GOOGLE_REDIRECT_URI=https://your-production-domain.example/api/google/callback
```

If the optional values are omitted on Vercel, the app derives its production URL automatically and uses `/api/google/callback` as the redirect URI.

## Google Drive authorization

The connector requests only:

```text
https://www.googleapis.com/auth/drive.file
```

This is Google's narrow, non-sensitive per-file Drive scope. It lets the app create and manage files that the app itself creates or that the user explicitly shares with it. It does not grant blanket access to all existing Drive files.

### One-time setup

1. In Google Cloud, enable the Google Drive API.
2. Configure the OAuth consent screen / Google Auth Platform.
3. Create an OAuth 2.0 Client ID of type **Web application**.
4. Add the production callback URL as an authorized redirect URI:

```text
https://YOUR-VERCEL-DOMAIN/api/google/callback
```

5. Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to Vercel and redeploy.
6. Open:

```text
https://YOUR-VERCEL-DOMAIN/api/google/connect
```

7. Approve Google Drive access. The callback page displays a refresh token once.
8. Store that value as the sensitive Vercel environment variable `GOOGLE_REFRESH_TOKEN`, then redeploy.
9. Refresh/re-analyze the custom ZoteroCloud app in ChatGPT so the `save_pdf_to_drive` descriptor is reloaded.

Do not paste the refresh token into ChatGPT or commit it to GitHub.

### OAuth publishing status

Google OAuth projects configured as **External + Testing** issue refresh tokens that normally expire after 7 days when non-identity scopes such as Drive are requested. Testing is fine for the initial setup, but for a durable personal integration move the OAuth app to an appropriate production/published configuration after testing, subject to Google's current OAuth requirements.

## Local development

```bash
npm install
npm run dev
```

The MCP endpoint is:

```text
http://localhost:3000/api/mcp
```

The local Google OAuth redirect URI is:

```text
http://localhost:3000/api/google/callback
```

## Deploy to Vercel from GitHub

1. Import this GitHub repository into Vercel.
2. Keep the framework preset on Next.js / auto-detect.
3. Do not set a custom Output Directory. Use Vercel's automatic Next.js output handling.
4. Add the required environment variables under Project Settings > Environment Variables.
5. Enable them for Production (and Preview if desired).
6. Deploy or redeploy.

The production MCP endpoint will be:

```text
https://YOUR-VERCEL-DOMAIN/api/mcp
```

## Add to ChatGPT

Create or edit the custom MCP app in ChatGPT and use the production `/api/mcp` URL. No additional MCP authentication is required because Zotero and Google API credentials remain server-side Vercel secrets.

Suggested app name: **Zotero Cloud**.

After changing MCP tools or metadata, refresh/re-analyze the app in ChatGPT so it reloads the latest descriptors.

## Security

- Keep the GitHub repository private.
- Keep `ZOTERO_API_KEY`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REFRESH_TOKEN` only in Vercel environment variables.
- Prefer a dedicated Zotero key with read-only library access.
- The Google OAuth flow uses only the non-sensitive `drive.file` scope rather than broad `drive` access.
- The OAuth callback never logs the refresh token and instructs the operator to move it into Vercel immediately.
- Revoke and replace any credential that has been shared in plaintext.
