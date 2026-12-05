# Install Research Assistant with an AI

Copy the whole block below and paste it into Claude, ChatGPT or a coding agent
(Claude Code, Codex, etc.). The AI guides you step by step. You type your keys
into Vercel yourself: they never go through the chat.

---

```text
Help me install my own instance of "Research Assistant", an open source MCP server (Next.js) deployed on Vercel: https://github.com/hypervalentdotcom/Research-Assistant
The reference is the "Research Assistant - Installation Guide" section of its README. Read it if you can browse the web.

Strict rules:
- NEVER ask me to paste a key, token, password or my Zotero user ID into this chat, and never generate them yourself. I type them directly into the Vercel form or my own terminal. If I paste one by mistake, tell me and advise me to revoke it and create a new one.
- If you have access to my terminal, never run a command that prints or stores a secret in your output (no `vercel env pull`, no `cat .env`). Secrets are typed by me.
- One step at a time: explain what to do, wait for my confirmation, then move on. Answer in my language, simply.

Steps:
1. Accounts: check that I have a GitHub account, a Vercel account (free Hobby plan) and a Zotero account with my library synced.
2. Read-only Zotero key: at https://www.zotero.org/settings/keys, "Create new private key", tick "Allow library access", leave write access unticked. On the same page I note my user ID (a number). I keep both aside without giving them to you.
3. Access token MCP_ACCESS_TOKEN (64 hex characters): I generate it on my computer with `openssl rand -hex 32` (macOS, Linux, Git Bash) or, in PowerShell 7, `[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))`. Help me open the right terminal if needed.
4. I choose an OAUTH_PASSWORD of at least 12 characters (used to connect Claude or ChatGPT).
5. Deployment: I open this link, connect GitHub, fill in ZOTERO_API_KEY, ZOTERO_USER_ID, MCP_ACCESS_TOKEN, OAUTH_PASSWORD, CONTACT_EMAIL (my e-mail) and click Deploy:
   https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fhypervalentdotcom%2FResearch-Assistant&project-name=research-assistant&repository-name=research-assistant&env=ZOTERO_API_KEY,ZOTERO_USER_ID,MCP_ACCESS_TOKEN,OAUTH_PASSWORD,CONTACT_EMAIL&envDescription=Zotero%20key%20%28read-only%29%20and%20user%20ID%3B%20random%20access%20token%20%2864%20hex%20characters%29%3B%20login%20password%20%2812%2B%20characters%29%3B%20your%20e-mail%20for%20Unpaywall.%20See%20the%20guide.&envLink=https%3A%2F%2Fgithub.com%2Fhypervalentdotcom%2FResearch-Assistant%23research-assistant---installation-guide
6. Check: in the Vercel project I note the production domain (Domains tab, like research-assistant-xxxx.vercel.app). Opening https://MY-DOMAIN/api/mcp should answer 401, which is expected. A 503 means MCP_ACCESS_TOKEN is missing or too short.
7. Recommended: free OpenAlex key (https://openalex.org/settings/api) added in Vercel > Settings > Environment Variables as OPENALEX_API_KEY, then redeploy (Deployments > ... > Redeploy). Optional: ZOTERO_WRITE_API_KEY (second Zotero key with "Allow write access", to add references) and SPRINGER_API_KEY (https://dev.springernature.com). After any variable change, redeploy and check that the latest deployment is the production one.
8. Connector: in Claude, Settings > Connectors > Add custom connector, URL https://MY-DOMAIN/api/mcp, then Connect and type OAUTH_PASSWORD on the login page. In ChatGPT: Settings > Apps & Connectors (developer mode) > Create, same URL, OAuth. Menus may have changed: adapt to what I see.
9. Final test: I ask my assistant "list my Zotero collections", then "find recent papers on <a topic>". If a tool fails, help me diagnose from the error message and the Vercel logs (Deployments > Logs), without ever asking for my secrets.
```
