# Research Assistant (MCP)

Assistant de recherche bibliographique pour Claude, ChatGPT ou tout client MCP. Il cherche dans la littérature ouverte (OpenAlex, Europe PMC, Crossref, Unpaywall, PubChem, Springer Nature open access) et dans ta bibliothèque Zotero, relie les deux, et peut ajouter des références à Zotero. Chacun déploie **sa propre instance** sur Vercel, avec ses propres clés : rien n'est partagé.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fhypervalentdotcom%2FResearch-Assistant&project-name=research-assistant&repository-name=research-assistant&env=ZOTERO_API_KEY,ZOTERO_USER_ID,MCP_ACCESS_TOKEN,OAUTH_PASSWORD,CONTACT_EMAIL&envDescription=Zotero%20key%20%28read-only%29%20and%20user%20ID%3B%20random%20access%20token%20%2864%20hex%20characters%29%3B%20login%20password%20%2812%2B%20characters%29%3B%20your%20e-mail%20for%20Unpaywall.%20See%20the%20guide.&envLink=https%3A%2F%2Fgithub.com%2Fhypervalentdotcom%2FResearch-Assistant%23installer-ta-propre-instance)

## Installer ta propre instance

Compte une quinzaine de minutes. Il te faut un compte [GitHub](https://github.com/signup), un compte [Vercel](https://vercel.com/signup) (offre Hobby gratuite, usage personnel) et un compte [Zotero](https://www.zotero.org/user/register) avec ta bibliothèque synchronisée.

> Tu préfères être guidé par une IA ? Colle le contenu de [INSTALL_WITH_AI.md](INSTALL_WITH_AI.md) dans Claude, ChatGPT ou un agent de code. Ne colle jamais tes clés dans une conversation : tu les saisis toi-même dans Vercel.

### 1. Préparer les clés

| Variable | Où l'obtenir |
| --- | --- |
| `ZOTERO_API_KEY` | [zotero.org/settings/keys](https://www.zotero.org/settings/keys) > *Create new private key*. Coche *Allow library access*, laisse l'écriture décochée. |
| `ZOTERO_USER_ID` | Même page : « Your user ID for use in API calls is … » (un nombre). |
| `MCP_ACCESS_TOKEN` | Un secret aléatoire de 64 caractères, généré sur ton ordinateur : `openssl rand -hex 32` (macOS, Linux, Git Bash) ou, dans PowerShell 7, `[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))`. |
| `OAUTH_PASSWORD` | Un mot de passe de ton choix (12 caractères minimum). Tu le taperas une fois en ajoutant le connecteur. |
| `CONTACT_EMAIL` | Ton e-mail (exigé par Unpaywall, envoyé aussi à Crossref). |

Optionnelles, à ajouter plus tard dans Vercel (*Settings > Environment Variables*, puis redéployer) :

| Variable | Rôle |
| --- | --- |
| `OPENALEX_API_KEY` | Clé gratuite sur [openalex.org/settings/api](https://openalex.org/settings/api). Sans elle, quota partagé très faible : recommandée. |
| `ZOTERO_WRITE_API_KEY` | Deuxième clé Zotero, **avec** *Allow write access*. Active l'outil `zotero_add` (ajout de références, jamais de modification ni de suppression). |
| `SPRINGER_API_KEY` | Clé gratuite sur [dev.springernature.com](https://dev.springernature.com) : texte intégral des articles Springer Nature en open access. |

Le fichier [.env.example](.env.example) liste toutes les variables.

### 2. Déployer

1. Clique sur le bouton **Deploy with Vercel** ci-dessus et connecte ton compte GitHub. Vercel copie le dépôt dans ton compte.
2. Remplis les cinq variables demandées, puis *Deploy*.
3. À la fin, ouvre le projet dans Vercel et note son domaine de production (*Domains*, du type `research-assistant-xxxx.vercel.app`). N'utilise pas l'URL propre à un déploiement, elle peut être protégée par Vercel.
4. Vérifie : `https://TON-DOMAINE/api/mcp` ouvert dans un navigateur doit répondre 401 (c'est normal, il faut s'authentifier).

### 3. Ajouter le connecteur

- **Claude** (web ou desktop) : *Paramètres > Connecteurs > Ajouter un connecteur personnalisé*, nom `Research Assistant`, URL `https://TON-DOMAINE/api/mcp`. Clique sur *Connecter* : une page de connexion s'ouvre, tape ton `OAUTH_PASSWORD`.
- **ChatGPT** : *Paramètres > Applications et connecteurs* (mode développeur activé) > *Créer*, même URL, authentification OAuth, puis même mot de passe.
- Autre client MCP : même URL avec OAuth, ou en dernier recours l'en-tête `Authorization: Bearer <MCP_ACCESS_TOKEN>`.

La connexion est valable 90 jours et se renouvelle seule à chaque usage.

### 4. Mettre à jour

Ton dépôt est une copie indépendante. Pour récupérer les nouveautés, ajoute ce dépôt comme *upstream* et fusionne, ou supprime ton dépôt et recommence le déploiement (les variables restent dans le projet Vercel si tu le reconnectes au nouveau dépôt).

### En cas de souci

- 503 « MCP endpoint is not configured » : `MCP_ACCESS_TOKEN` manque ou fait moins de 32 caractères.
- Les outils Zotero échouent : vérifie `ZOTERO_API_KEY` et `ZOTERO_USER_ID`, et que la clé a bien *Allow library access*.
- Après tout changement de variable dans Vercel, redéploie (*Deployments > ⋯ > Redeploy*) puis vérifie que le dernier déploiement est bien en production.
- Mot de passe oublié ou fuite : change `OAUTH_PASSWORD` (et `MCP_ACCESS_TOKEN`) dans Vercel puis redéploie ; reconnecte le connecteur.

---

The rest of this README is the technical reference (English).

The only write operation is `zotero_add` (creates items, never edits or deletes), and it stays disabled unless `ZOTERO_WRITE_API_KEY` is set.

## Literature tools (open APIs only)

- `lit_search`: searches OpenAlex and Europe PMC, merged and de-duplicated by DOI, with year range, open-access filter and sort (relevance, cited, recent). Each result says whether it is already in Zotero (`in_zotero`).
- `lit_get`: full record for one DOI (Crossref + OpenAlex + Europe PMC), abstract, citation count, open access status, reference in Angewandte Chemie style, `in_zotero`.
- `lit_citations`: citation graph from OpenAlex, `citing` (later works) or `references` (works it cites), flagged with `in_zotero`.
- `lit_open_access`: legal open access copies from Unpaywall, and the full text when the article is open access in Europe PMC or the Springer Nature open access collection (CC BY).
- `substance_info`: PubChem record from a name, CAS, SMILES, InChIKey or CID: identifiers, masses, properties, melting/boiling point, density, GHS hazard statements.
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

Use the [Deploy button](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fhypervalentdotcom%2FResearch-Assistant&project-name=research-assistant&repository-name=research-assistant&env=ZOTERO_API_KEY,ZOTERO_USER_ID,MCP_ACCESS_TOKEN,OAUTH_PASSWORD,CONTACT_EMAIL&envDescription=Zotero%20key%20%28read-only%29%20and%20user%20ID%3B%20random%20access%20token%20%2864%20hex%20characters%29%3B%20login%20password%20%2812%2B%20characters%29%3B%20your%20e-mail%20for%20Unpaywall.%20See%20the%20guide.&envLink=https%3A%2F%2Fgithub.com%2Fhypervalentdotcom%2FResearch-Assistant%23installer-ta-propre-instance), or import the repository into Vercel manually (framework preset Next.js, no custom output directory), add the required variables (`ZOTERO_API_KEY`, `ZOTERO_USER_ID`, `MCP_ACCESS_TOKEN`, `OAUTH_PASSWORD`, `CONTACT_EMAIL`) for Production, and deploy. The MCP endpoint is:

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

- Secrets live only in Vercel environment variables, never in the repository. Each user deploys their own instance with their own keys.
- Prefer a dedicated Zotero key with read-only library access.
- Revoke and replace any API key that has been shared in plaintext.
- Production `main` only writes to Zotero through `zotero_add`, and only when `ZOTERO_WRITE_API_KEY` is set. Use a separate key for it, so the main key can stay read-only.
- `/api/mcp` requires `MCP_ACCESS_TOKEN`. Treat a `?token=` connector URL as a password; rotate the token in Vercel if it leaks. Prefer OAuth.
