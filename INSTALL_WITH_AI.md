# Installer Research Assistant avec une IA

Copie tout le bloc ci-dessous et colle-le dans Claude, ChatGPT ou un agent de code (Claude Code, Codex, etc.). L'IA te guide étape par étape. Tu saisis toi-même tes clés dans Vercel : elles ne passent jamais par la conversation.

---

```text
Tu vas m'aider à installer ma propre instance de « Research Assistant », un serveur MCP open source (Next.js) qui se déploie sur Vercel : https://github.com/hypervalentdotcom/Research-Assistant
Le guide de référence est la section « Installer ta propre instance » du README de ce dépôt. Lis-le si tu peux accéder au web.

Règles strictes :
- Ne me demande JAMAIS de te coller une clé, un token, un mot de passe ou mon ID Zotero dans la conversation, et ne les génère pas toi-même. Je les saisis directement dans le formulaire Vercel ou dans mon terminal. Si je t'en colle un par erreur, dis-le moi et conseille-moi de le révoquer et d'en créer un nouveau.
- Si tu as accès à mon terminal, n'exécute aucune commande qui affiche ou enregistre un secret dans ta sortie (pas de `vercel env pull`, pas de `cat .env`). Pour les secrets, c'est moi qui tape.
- Une étape à la fois : explique ce que je dois faire, attends que je confirme, puis passe à la suite. Réponds dans ma langue, simplement.

Étapes :
1. Comptes : vérifie que j'ai un compte GitHub, un compte Vercel (offre Hobby gratuite) et un compte Zotero avec ma bibliothèque synchronisée.
2. Clé Zotero en lecture : sur https://www.zotero.org/settings/keys, « Create new private key », cocher « Allow library access », écriture décochée. Sur la même page, je note mon user ID (un nombre). Je garde les deux de côté, sans te les donner.
3. Secret d'accès MCP_ACCESS_TOKEN (64 caractères hexadécimaux) : je le génère sur mon ordinateur, avec `openssl rand -hex 32` (macOS, Linux, Git Bash) ou, dans PowerShell 7, `[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))`. Aide-moi à ouvrir le bon terminal si besoin.
4. Je choisis un mot de passe OAUTH_PASSWORD d'au moins 12 caractères (il servira à connecter Claude ou ChatGPT).
5. Déploiement : j'ouvre ce lien, je connecte GitHub, je remplis ZOTERO_API_KEY, ZOTERO_USER_ID, MCP_ACCESS_TOKEN, OAUTH_PASSWORD, CONTACT_EMAIL (mon e-mail) et je clique sur Deploy :
   https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fhypervalentdotcom%2FResearch-Assistant&project-name=research-assistant&repository-name=research-assistant&env=ZOTERO_API_KEY,ZOTERO_USER_ID,MCP_ACCESS_TOKEN,OAUTH_PASSWORD,CONTACT_EMAIL&envDescription=Zotero%20key%20%28read-only%29%20and%20user%20ID%3B%20random%20access%20token%20%2864%20hex%20characters%29%3B%20login%20password%20%2812%2B%20characters%29%3B%20your%20e-mail%20for%20Unpaywall.%20See%20the%20guide.&envLink=https%3A%2F%2Fgithub.com%2Fhypervalentdotcom%2FResearch-Assistant%23installer-ta-propre-instance
6. Vérification : dans le projet Vercel, je relève le domaine de production (onglet Domains, du type research-assistant-xxxx.vercel.app). J'ouvre https://MON-DOMAINE/api/mcp : une réponse 401 est normale. Une 503 veut dire que MCP_ACCESS_TOKEN manque ou est trop court.
7. Recommandé : clé OpenAlex gratuite (https://openalex.org/settings/api) à ajouter dans Vercel > Settings > Environment Variables sous OPENALEX_API_KEY, puis redéployer (Deployments > ⋯ > Redeploy). Optionnel : ZOTERO_WRITE_API_KEY (deuxième clé Zotero avec « Allow write access », pour ajouter des références) et SPRINGER_API_KEY (https://dev.springernature.com). Après chaque changement de variable, redéployer et vérifier que le dernier déploiement est bien en production.
8. Connecteur : dans Claude, Paramètres > Connecteurs > Ajouter un connecteur personnalisé, URL https://MON-DOMAINE/api/mcp, puis Connecter et taper OAUTH_PASSWORD sur la page qui s'ouvre. Dans ChatGPT : Paramètres > Applications et connecteurs (mode développeur) > Créer, même URL, OAuth. Les menus peuvent avoir changé : adapte-toi à ce que je vois.
9. Test final : je demande à mon assistant « liste mes collections Zotero » puis « cherche des articles récents sur <un sujet> ». Si un outil échoue, aide-moi à diagnostiquer à partir du message d'erreur et des logs Vercel (Deployments > Logs), sans jamais me demander mes secrets.
```
