# Guide de configuration

## 1. Serveur : `server/.env`

Copiez `server/.env.example` en `server/.env`. Toutes les variables sont validées au démarrage : une valeur invalide arrête le serveur avec un message explicite, sans jamais afficher les clés.

### Fournisseurs IA

| Variable | Défaut | Rôle |
|---|---|---|
| `AI_PROVIDERS` | `gemini,groq` | Ordre de priorité. Seuls les fournisseurs dont la clé est renseignée sont utilisés. Gemini est premier : il a été le plus juste au banc d'essai (26/26) et c'est le seul qui lit les images. |
| `GROQ_API_KEY` | *(vide)* | Clé Groq (`gsk_…`) — <https://console.groq.com/keys> |
| `GROQ_MODEL` | `openai/gpt-oss-120b,openai/gpt-oss-20b,qwen/qwen3.8-27b` | Un ou plusieurs modèles Groq séparés par des virgules. Le quota gratuit est **par modèle** (≈ 100 requêtes/jour, 10/min) : quand l'un est épuisé, le suivant prend le relais. |
| `AI_RPM_GEMINI` / `AI_RPM_GROQ` | `12` / `12` | Requêtes maximum par minute vers chaque fournisseur (`0` = illimité). Au-delà, le fournisseur n'est plus sollicité jusqu'à la minute suivante ; si aucun n'a de place, le serveur répond « réessayez dans X s » sans appeler l'IA (aucun 429, aucun token gaspillé). |
| `AI_HEDGE_MS` | `1000` | Si le premier fournisseur n'a pas répondu après ce délai, le suivant est lancé **en parallèle** et la première réponse valide gagne. Plus bas = plus rapide quand Gemini est surchargé, mais plus de quota Groq consommé (700 conseillé). |
| `AI_CONSENSUS` | `true` | **Double avis** : Gemini et Groq répondent en parallèle à chaque question texte. S'ils sont d'accord, la réponse est confirmée ; s'ils divergent, un **arbitre** (GPT-OSS 120B en raisonnement approfondi, ou Gemini avec réflexion) reprend la question avec les deux avis et tranche. Une seule réponse finale est affichée. `false` = un seul avis (plus rapide, moins sûr). |
| `AI_CONSENSUS_WAIT_MS` | `2500` | Temps maximum (depuis le début de la question) pendant lequel on attend le second avis. Si l'un des deux est en panne ou surchargé, l'autre répond seul passé ce délai. |
| `GEMINI_API_KEY` | *(vide)* | Clé Google AI Studio — <https://aistudio.google.com/apikey> |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Modèle Gemini (famille Flash) |
| `GEMINI_THINKING_BUDGET` | `0` | « Réflexion » des modèles 2.5 : `0` = désactivée (le plus rapide), `-1` = dynamique |

**Double avis et arbitrage.** Deux modèles différents qui donnent la même réponse se trompent rarement ensemble. Avec `AI_CONSENSUS=true` : accord = confiance renforcée ; un des deux « ne sait pas » = l'autre répond ; désaccord = arbitrage (≤ 4,5 s). Si l'arbitrage est impossible (quota, panne), l'avis le plus sûr est affiché **en « incertain »**. Les questions à image restent sur Gemini seul (Groq ne voit pas les images). Coût : environ 2 requêtes par question (3 en cas de désaccord), dans les budgets `AI_RPM_*`. Quand un budget est plein pour quelques secondes seulement, le serveur patiente au lieu de refuser la question.

**Routage selon la vitesse.** Le serveur mesure la latence récente de chaque fournisseur. Si le premier de `AI_PROVIDERS` devient lent (plus de 1,2 s, surcharge ou erreurs 503), le plus rapide passe devant et l'autre reste en secours parallèle. L'ordre normal revient tout seul après environ 5 min sans nouvelle mesure. Pour une question à image, le modèle multimodal (Gemini) est relancé en parallèle plutôt que de laisser un modèle sans vision répondre à l'aveugle.

**Comment fonctionne la bascule ?** Pour chaque question, le serveur interroge le premier fournisseur disponible ; s'il tarde plus de `AI_HEDGE_MS`, le suivant est interrogé en parallèle (l'autre requête est annulée dès qu'une réponse valide arrive). Les questions avec image ne partent que vers un fournisseur capable de lire les images (Gemini) ; si aucun ne l'est, la question part sans l'image. En cas d'erreur :

- **quota atteint (HTTP 429)** : il passe au suivant et **met le premier en pause**, pendant la durée indiquée par l'API ou à défaut pendant `AI_QUOTA_COOLDOWN_MS` ;
- **panne, délai dépassé ou réponse JSON invalide** : il passe au suivant. Après 3 échecs consécutifs, le fournisseur est mis en pause 15 s ;
- **clé invalide (401/403)** : le fournisseur est mis en pause 5 min et un message d'erreur apparaît dans le journal ;
- si plus aucun fournisseur n'est disponible, l'extension affiche **API indisponible**, jamais une réponse inventée.

**Changer de modèle** : modifiez `GROQ_MODEL` ou `GEMINI_MODEL`, puis relancez le serveur. Quelques choix utiles :

| Besoin | Groq | Gemini |
|---|---|---|
| Défaut (mesuré en décembre 2026) | `openai/gpt-oss-120b` (~0,6-1 s) | `gemini-3.5-flash-lite` (~0,85 s, 1,5-2 s aux heures chargées) |
| Alternatives rapides | `openai/gpt-oss-20b`, `qwen/qwen3.8-27b` | `gemini-flash-lite-latest` |
| Plus de raisonnement (plus lent) | — | `gemini-3.5-flash` (~5-7 s) |

Les fournisseurs retirent régulièrement d'anciens modèles : `llama-3.3-70b-versatile` et `gemini-2.5-flash` ne sont plus accessibles aux nouveaux comptes. Si le journal affiche `ai.attempt_failed` avec `httpStatus: 404`, le modèle n'existe plus ; consultez <https://console.groq.com/docs/models> et <https://ai.google.dev/gemini-api/docs/models>.

### Délais

| Variable | Défaut | Rôle |
|---|---|---|
| `AI_TIMEOUT_MS` | `10000` | Délai total maximal, toutes tentatives confondues |
| `AI_ATTEMPT_TIMEOUT_MS` | `6000` | Délai d'une tentative avant de basculer sur le fournisseur suivant |
| `AI_QUOTA_COOLDOWN_MS` | `60000` | Pause par défaut d'un fournisseur en quota dépassé |

Côté extension, le **délai maximal** (popup ▸ Serveur) doit rester supérieur à `AI_TIMEOUT_MS`. Défaut : 12 s.

### Sécurité

| Variable | Défaut | Rôle |
|---|---|---|
| `HOST` | `127.0.0.1` | Interface d'écoute. `127.0.0.1` = accessible uniquement depuis cet ordinateur. |
| `PORT` | `3000` | Port HTTP |
| `ALLOWED_ORIGINS` | `chrome-extension://ejodhobdanckpjdgjplpdbgbacojjioj` | Origines autorisées (séparées par des virgules) |
| `ALLOW_NO_ORIGIN` | `true` | Accepte les requêtes sans en-tête `Origin` (curl, PowerShell). Mettez `false` pour n'accepter que l'extension. |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | `60000` / `60` | Nombre maximal de requêtes `/answer` par IP et par fenêtre |

### Cache et divers

| Variable | Défaut | Rôle |
|---|---|---|
| `CACHE_TTL_MS` | `86400000` (24 h) | Durée de vie d'une réponse en cache |
| `CACHE_MAX_ENTRIES` | `1000` | Taille maximale du cache (LRU) |
| `SERVE_DEMO` | `true` | Sert la page de démonstration sur `/demo/` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` ou `error` |

## 2. Extension : popup ⚡

| Réglage | Effet |
|---|---|
| Interrupteur en haut | Active ou désactive QuickAnswer AI partout ; le content script est désenregistré quand il est désactivé |
| **Autoriser et activer sur ce site** | Demande la permission Chrome pour ce domaine, l'ajoute aux sites autorisés et démarre la surveillance |
| **Afficher le panneau** | Réaffiche le panneau s'il a été fermé |
| Démarrage automatique (par site) | Si désactivé, le panneau s'ouvre en pause : cliquez sur ▶ pour démarrer |
| Thème | Clair, Sombre ou Auto (suit Windows) |
| Taille du panneau | S (320 px), M (360 px), L (420 px). Le coin inférieur droit du panneau permet aussi de le redimensionner librement. |
| Langue préférée | Utilisée seulement si la langue de la question n'est pas reconnue. Sinon, l'IA répond dans la langue de la question. |
| URL du backend | Adresse du serveur (par défaut `http://localhost:3000`) |
| Délai maximal | Temps d'attente d'une réponse avant abandon (2 à 60 s) |
| Sélecteurs CSS | Ciblage précis de la question et des propositions pour le site courant |
| Sites autorisés | Liste des domaines, ajout manuel, suppression (révoque aussi la permission) |
| Faire briller la réponse | Dessine un halo animé autour de la bonne proposition **sur la page** (vert-violet si sûr, ambre si incertain). Purement visuel : rien n'est coché ni cliqué. |
| Historique local | 50 dernières questions, stockées uniquement sur cet ordinateur |

Les réglages sont stockés dans `chrome.storage.local` et appliqués **en direct** à tous les onglets.

## 3. Sélecteurs CSS par site

Quand la détection automatique ne reconnaît pas les questions d'un site, indiquez-lui où les trouver :

1. Sur le site, faites un clic droit sur le texte de la question puis **Inspecter**.
2. Repérez un attribut stable, par exemple `<h2 class="question-title">`, ce qui donne le sélecteur `.question-title`.
3. Faites de même pour une proposition, par exemple `<button class="answer-btn">`, ce qui donne `.answer-btn`.
4. Popup ⚡ ▸ **Sélecteurs CSS · votre-site** : saisissez `.question-title` et `.answer-btn`, puis **Enregistrer**.

Avec un sélecteur de question, l'extension prend **le dernier élément visible** correspondant. Sans sélecteur de propositions, celles-ci sont cherchées automatiquement autour de la question.

Exemples :

| Structure du site | Question | Propositions |
|---|---|---|
| `<div id="quiz"><p class="q">…</p><ul><li>…</li></ul></div>` | `#quiz .q` | `#quiz li` |
| `<h3 data-testid="question-text">` + `<button data-testid="answer">` | `[data-testid="question-text"]` | `[data-testid="answer"]` |
| `<label class="opt"><input type="radio">Paris</label>` | *(auto)* | `.opt` |

## 4. Utiliser un autre port ou un serveur distant

**Autre port** : `PORT=3001` dans `server/.env`, puis dans la popup, URL du backend `http://localhost:3001`.

**Serveur distant** (VPS, Render, Railway…) :

1. Déployez le dossier `server/` : `npm install`, `npm run build`, puis `npm start`, avec les variables d'environnement de la plateforme (pas de fichier `.env` sur le serveur public).
2. Réglez `HOST=0.0.0.0` et `NODE_ENV=production`, et gardez `ALLOWED_ORIGINS=chrome-extension://ejodhobdanckpjdgjplpdbgbacojjioj`.
3. Mettez `ALLOW_NO_ORIGIN=false` pour que seule l'extension puisse consommer vos quotas.
4. Utilisez **HTTPS** (reverse proxy ou plateforme), puis saisissez l'URL `https://…` dans la popup.

> Le contrôle d'origine empêche un autre site d'utiliser votre serveur depuis un navigateur, mais ne remplace pas une authentification. Pour un serveur public, ajoutez un reverse proxy avec authentification ou une liste d'adresses IP autorisées.

## 5. Changer l'ID de l'extension

L'ID fixe vient du champ `"key"` de `extension/manifest.json`. Si vous le supprimez, Chrome attribue un ID aléatoire. Copiez alors ce nouvel ID depuis `chrome://extensions` dans `ALLOWED_ORIGINS`, sous la forme `chrome-extension://<nouvel-id>`.
