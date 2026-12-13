# Research Assistant

## Disclaimer

Research Assistant is provided "as is", with no warranty of any kind. It reads
open scholarly databases and your own Zotero library; it is a research shortcut,
not a substitute for checking the original papers before you cite them.

This MCP server was vibe-coded with AI coding agents.

**Feel free to use it, modify it, and share it however you like (MIT licence).**

## Research Assistant - Installation Guide

Each user deploys **their own instance** on Vercel, with their own keys.
Nothing is shared with anyone else. Allow about 15 minutes. You need a
[GitHub](https://github.com/signup) account, a [Vercel](https://vercel.com/signup)
account (free Hobby plan, personal use) and a [Zotero](https://www.zotero.org/user/register)
account with your library synced.

Prefer to be guided by an AI? Paste the content of
[INSTALL_WITH_AI.md](INSTALL_WITH_AI.md) into Claude, ChatGPT or a coding agent.
Never paste your keys into a chat: you type them into Vercel yourself.

1. Create a Zotero key at <https://www.zotero.org/settings/keys> → **Create new
   private key**. Tick **Allow library access**, leave write access unticked.
   The same page shows your numeric **user ID** ("Your user ID for use in API
   calls is …"). Keep both aside.
2. Generate a random access token on your computer: `openssl rand -hex 32`
   (macOS, Linux, Git Bash) or, in PowerShell 7,
   `[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))`.
3. Choose a login password of at least 12 characters. You will type it once
   when you add the connector.
4. Click the button below, connect GitHub, and fill in the five variables:

   [![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fhypervalentdotcom%2FResearch-Assistant&project-name=research-assistant&repository-name=research-assistant&env=ZOTERO_API_KEY,ZOTERO_USER_ID,MCP_ACCESS_TOKEN,OAUTH_PASSWORD,CONTACT_EMAIL&envDescription=Zotero%20key%20%28read-only%29%20and%20user%20ID%3B%20random%20access%20token%20%2864%20hex%20characters%29%3B%20login%20password%20%2812%2B%20characters%29%3B%20your%20e-mail%20for%20Unpaywall.%20See%20the%20guide.&envLink=https%3A%2F%2Fgithub.com%2Fhypervalentdotcom%2FResearch-Assistant%23research-assistant---installation-guide)

   | Variable | Value |
   | --- | --- |
   | `ZOTERO_API_KEY` | the Zotero key from step 1 |
   | `ZOTERO_USER_ID` | your Zotero user ID from step 1 |
   | `MCP_ACCESS_TOKEN` | the token from step 2 |
   | `OAUTH_PASSWORD` | the password from step 3 |
   | `CONTACT_EMAIL` | your e-mail (required by Unpaywall, also sent to Crossref) |

5. When the deployment is done, open the project in Vercel and note its
   production domain (**Domains**, like `research-assistant-xxxx.vercel.app`).
   Opening `https://YOUR-DOMAIN/api/mcp` in a browser should answer 401: that
   is expected, it needs a login.
6. Add the connector in your AI client:
   - **Claude**: Settings → Connectors → **Add custom connector**, URL
     `https://YOUR-DOMAIN/api/mcp`, then **Connect** and type your password on
     the login page that opens.
   - **ChatGPT**: Settings → Apps & Connectors (developer mode) → **Create**,
     same URL, OAuth, same password.
   - Any other MCP client: same URL with OAuth, or the header
     `Authorization: Bearer <MCP_ACCESS_TOKEN>`.

   The login lasts 90 days and renews itself on each use.
7. Recommended: get a free OpenAlex key at <https://openalex.org/settings/api>
   and add it in Vercel (Settings → Environment Variables) as
   `OPENALEX_API_KEY`, then redeploy (Deployments → ⋯ → Redeploy). Without it,
   OpenAlex only allows a tiny shared budget.

Optional variables, added the same way (then redeploy):

| Variable | Use |
| --- | --- |
| `ZOTERO_WRITE_API_KEY` | Second Zotero key **with** write access (tick *Allow library access*, *Allow notes access*, *Allow write access*; file uploads need write access). Enables the `zotero_*` write tools. `lit_sources` shows the key's real permissions. |
| `BLOB_READ_WRITE_TOKEN` | Set automatically when you connect a **private** Vercel Blob store to the project (Storage → Create → Blob → Private). Holds the undo journal; without it, tools that modify existing items or collections refuse to write (dry runs still work). |
| `SPRINGER_API_KEY` | Free key from <https://dev.springernature.com>: full text of Springer Nature open access articles. |
| `OAUTH_SECRET` | Signing key for OAuth tokens, 32+ characters (default: derived from `MCP_ACCESS_TOKEN`). |
| `PUBLIC_BASE_URL` | Your custom domain, if you use one. |

All variables are listed in [.env.example](.env.example).

### How it works:

Ask your assistant in plain language: "find recent papers on photoredox C–H
arylation", "is this DOI already in my Zotero?", "add these three papers to my
collection X", "give me the hazards of 2-bromopyridine". The assistant picks the
right tool, and every literature result tells you whether the paper is already
in your Zotero library.

**NB:** Troubleshooting:

- 503 "MCP endpoint is not configured": `MCP_ACCESS_TOKEN` is missing or
  shorter than 32 characters.
- Zotero tools fail: check `ZOTERO_API_KEY`, `ZOTERO_USER_ID`, and that the
  key has **Allow library access**.
- After any variable change, redeploy and check that the latest deployment is
  the production one.
- Password leaked or forgotten: change `OAUTH_PASSWORD` and
  `MCP_ACCESS_TOKEN` in Vercel, redeploy, reconnect the connector.
- To get updates, merge this repository into your copy (add it as
  `upstream`), or redeploy from scratch.

## Short description

An MCP server that turns Claude, ChatGPT or any MCP client into a literature
assistant: it searches the open scholarly literature (OpenAlex, Europe PMC,
Crossref, Unpaywall, PubChem, Springer Nature open access) and your Zotero
library, links the two, formats citations, and can add references to Zotero.

### Features:

- `lit_search`: OpenAlex + Europe PMC search, merged and de-duplicated by DOI,
  with year range, open access filter and sort (relevance, cited, recent)
- `lit_get`: full record for one DOI (Crossref + OpenAlex + Europe PMC),
  abstract, citation count, open access status, formatted reference
- `lit_citations`: citation graph (citing works or references)
- `lit_open_access`: legal open access copies (Unpaywall) and full text from
  Europe PMC or Springer Nature open access
- `substance_info`: PubChem record from a name, CAS, SMILES, InChIKey or CID:
  identifiers, properties, melting/boiling point, density, GHS statements
- `search` / `fetch`: Zotero metadata, notes and indexed full text
- `fetch_pdf`: the stored Zotero PDF through a short-lived signed link
- `cite`: bibliography or in-text citations in any CSL style (default
  Angewandte Chemie)
- `get_annotations`: your PDF highlights, comments and notes
- `list_collections` / `list_collection_items`: browse collections
- `lookup_doi`: is this DOI already in the library?
- `zotero_add`: add DOIs (or `PMID:`) to Zotero; DOIs already in the library
  are never duplicated but filed in the collection and tagged as asked
- `zotero_collections`: create nested collections from a path (idempotent),
  rename or move collections (refuses clashes and cycles)
- `zotero_update_items`: batch edits: fill empty metadata fields, add tags,
  add to collections, link related items
- `zotero_add_note`: add a Markdown reading note to an item (no duplicates)
- `zotero_attach_pdf`: attach a legal open access PDF (Unpaywall) to an item
- `zotero_undo`: undo a write by its `op_id` (journal kept 90 days)
- `zotero_overview`: most used tags and duplicate DOIs (read-only)
- `zotero_trash`: move an assistant-added article (tag `assistant-added`) to the Zotero trash; refuses anything else
- `lit_sources`: active and disabled sources
- Every literature result is flagged `in_zotero`
- `skills/research-assistant/SKILL.md`: an optional skill (Agent Skills format)
  describing the working method: Zotero first, `in_zotero` flags, Angewandte
  citations, open access full text only, no invented references, confirmation
  before `zotero_add`. Import it in Claude or ChatGPT (skills) next to the
  connector.
- OAuth 2.1 login (PKCE, dynamic client registration), fail-closed without a
  token, no tracking or analytics

Licensed databases are deliberately not wired: Elsevier (Scopus,
ScienceDirect), Wiley TDM and Web of Science terms forbid passing their content
through a third-party LLM; only the CC BY open access part of Springer Nature
is used; SciFinder-n and Reaxys have no API access.

### Zotero write tools: guarantees

- **Nothing is deleted.** Only `zotero_trash` (assistant-added items, to the
  Zotero trash) and `zotero_undo` (the assistant's own creations) remove
  anything.
- **Nothing is overwritten silently.** Tags, collections and related items are
  merged. A metadata field that already has a value is replaced only when the
  call names it in `overwrite`; the old value is returned.
- **Concurrent edits are safe.** Every update carries the object's Zotero
  version; on a conflict (412) the object is read again and the additive change
  re-applied once, otherwise reported.
- **Undo.** Every write returns an `op_id`; the state before is journaled in a
  private Vercel Blob store. `zotero_undo` restores the old field values and
  removes only the tags, collections and links that operation added; a field
  edited again since is left alone, so a later edit is never lost.
- **Idempotent.** Re-running a call creates no duplicates (collections by path,
  articles by normalised DOI over the whole library, notes by content).
- `dry_run` previews any write. Batches are split in groups of 50 (Zotero's
  limit), 429/503 are retried after `Retry-After`, and results list created,
  updated, unchanged / already present items and per-item errors.
- Multi-agent setups: letting only the coordinator write is a rule in the
  agents' instructions, not a technical restriction. Every client connected
  with this server's credentials can call the write tools; to make an agent
  truly read-only, don't set `ZOTERO_WRITE_API_KEY` on its deployment.

## Development

```sh
npm install
cp .env.example .env.local   # fill in your own values, never commit it
npm run dev                  # MCP endpoint: http://localhost:3000/api/mcp
npm test                     # write tools against an in-memory fake Zotero API
```

## Security

- Secrets live only in Vercel environment variables, never in the repository.
- Use a read-only Zotero key; keep the write key separate.
- `/api/mcp` refuses every request without a valid OAuth token or
  `MCP_ACCESS_TOKEN` (legacy `?token=` URL or Bearer header). Treat a
  `?token=` URL as a password and prefer OAuth.
- Revoke and replace any key that was shared in plain text.

## Licence

MIT, see [LICENSE](LICENSE). External services (OpenAlex, Crossref, Europe PMC,
Unpaywall, PubChem, Springer Nature, Zotero) apply their own terms when
accessed.

Tech stack: Next.js (App Router), TypeScript, mcp-handler, Zod, Vercel
Functions.

---

*Last updated: December 5, 2026*
