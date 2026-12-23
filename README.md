# QuickAnswer AI

Extension Chrome (Manifest V3) qui **détecte automatiquement les questions** affichées sur un site que vous avez autorisé, les envoie à une IA (**Groq** et/ou **Google Gemini**) via votre propre serveur, et **affiche la réponse dans un panneau flottant**, sans copier-coller, sans clic et sans prompt.

```
 Page web (site autorisé)          Extension Chrome                      Backend Node.js              IA
┌──────────────────────┐   DOM   ┌──────────────────────────┐  HTTP   ┌──────────────────────┐   ┌────────┐
│ Question + choix     │ ──────▶ │ Content script            │         │ Express + Zod        │──▶│ Groq   │
│ (SPA, QCM, à trous…) │         │  MutationObserver         │         │ cache · rate limit   │   └────────┘
└──────────────────────┘         │  détecteur · anti-doublon │         │ CORS strict · Helmet │   ┌────────┐
                                 │  panneau React (Shadow DOM)│        │ routeur multi-IA     │──▶│ Gemini │
                                 └────────────┬──────────────┘         └──────────▲───────────┘   └────────┘
                                   runtime    │ messaging                         │
                                 ┌────────────▼──────────────┐                    │
                                 │ Service worker             │ ───────────────────┘
                                 │  annulation · cache session│   (la clé IA reste UNIQUEMENT sur le serveur)
                                 └────────────────────────────┘
```

## Sommaire

- [Fonctionnalités](#fonctionnalités)
- [Démarrage rapide (Windows / PowerShell)](#démarrage-rapide-windows--powershell)
- [Documentation détaillée](#documentation-détaillée)
- [Architecture du projet](#architecture-du-projet)
- [Scripts npm](#scripts-npm)
- [Tests](#tests)
- [API du backend](#api-du-backend)
- [Sécurité et vie privée](#sécurité-et-vie-privée)
- [Limites connues](#limites-connues)

## Fonctionnalités

| Domaine | Ce qui est fait |
|---|---|
| **Détection** | `MutationObserver` avec debounce + délai max, analyse **uniquement des sous-arbres modifiés**, heuristique multilingue (fr, en, es, de, it, pt) : point d'interrogation, mots interrogatifs, inversions (« existe-t-il »), consignes (« Citez… »), textes à trous, contexte (classes `question`, propositions voisines). Ignore éléments cachés, champs de saisie, navigation, bandeaux cookies/connexion. |
| **QCM** | Propositions récupérées depuis boutons, `input radio/checkbox` + `label`, `role=option/radio`, classes `answer/choice/option`, listes. Préfixes « A) », « 1. » retirés, boutons « Suivant/Valider » exclus. **QCM à plusieurs réponses** reconnus (cases à cocher ou consigne « plusieurs réponses »). |
| **Lecture de la page** | Le texte autour de la question est lu et envoyé à l'IA : consigne, énoncé, **extrait de code** (retours à la ligne conservés), **tableaux**, texte alternatif des images, titre du quiz (1 800 caractères max, minuteurs et scores filtrés). |
| **Images** | Les images de la question (drapeau, schéma, graphique, propositions illustrées) sont réduites à 768 px et analysées par **Gemini** (multimodal). |
| **Halo sur la page** | La bonne proposition **brille directement sur le site** (halo animé + ✓), aussi dans les iframes. Dessiné au-dessus de la page dans le Shadow DOM : le site n'est pas modifié, rien n'est cliqué. Désactivable dans les paramètres. |
| **Questions qui attendent une réponse** | Seules sont traitées les questions accompagnées de **propositions** (QCM) ou d'un **champ de réponse**. Titres, FAQ, phrases d'article, listes de liens, champs de recherche ou de connexion sont ignorés : une page sans quiz ne déclenche aucune requête. |
| **Rythme posé** | Une question n'est envoyée qu'après être restée affichée ~0,45 s (rien pour les apparitions furtives). Minuteurs, scores et compteurs ne créent jamais de « nouvelle » question. Au plus une demande toutes les 1,2 s et 10 par minute par onglet. Quota atteint : l'extension patiente et réessaie calmement (2 fois) au lieu d'afficher une erreur. Côté serveur, budget par minute et par fournisseur (`AI_RPM_*`) : jamais d'insistance auprès d'une API en quota. |
| **Anti-doublons** | Empreinte (hash) de la question normalisée + propositions ; re-rendus identiques ignorés, clignotements filtrés, questions déjà vues servies instantanément depuis le cache. |
| **IA** | **Double avis** : Gemini et Groq répondent en parallèle et doivent être d'accord ; s'ils divergent, un **arbitre** qui raisonne davantage tranche (une seule réponse finale, jamais de réponse provisoire). Routeur multi-fournisseurs **Gemini + Groq** : ordre configurable, **requêtes parallèles anticipées** (si le premier tarde, le second est lancé et le plus rapide gagne), **rotation de modèles Groq** sur quota, **bascule automatique** sur quota (429), panne ou délai dépassé, **mise en pause** du fournisseur épuisé (économie des quotas gratuits). Sortie JSON validée par **Zod** : jamais de réponse inventée en cas d'erreur. |
| **Performance** | Modèles rapides (GPT-OSS 120B sur Groq avec raisonnement minimal, Gemini 3.5 Flash-Lite), payload minimal, cache serveur + cache du service worker + cache de la page, mutualisation des requêtes identiques, **annulation des requêtes obsolètes** (côté extension ET côté serveur), timeouts configurables. Temps réel affiché. |
| **Interface** | Panneau React + Tailwind + Framer Motion + Lucide, **isolé dans un Shadow DOM**, déplaçable, redimensionnable, réductible en pastille, thèmes clair / sombre / système, police Inter embarquée, 10 états visuels. |
| **Iframes** | Quiz intégrés dans un cadre (LMS, H5P…) détectés : la question est relayée au **panneau de la page principale** (pas de panneau coincé dans le cadre). Si seule l'iframe est autorisée, le panneau s'affiche dans l'iframe. La popup repère les iframes de la page et propose de les autoriser en même temps. |
| **Écran projeté (iPhone / Android)** | Quiz d'une **application mobile** projetée sur le PC (AirPlay, scrcpy…) : capture de la fenêtre ou de l'onglet choisi via le sélecteur de partage de Chrome, détection locale des nouveaux écrans stables (minuteurs ignorés, aucun envoi en double), lecture **et** réponse par une IA qui lit les images en un seul appel, **panneau latéral** (question, propositions A-D, réponse, justification, confiance, temps, historique, temps moyen). Écran illisible : aucune réponse inventée. Application qui bloque la capture : signalée (écran noir) + **saisie manuelle**. Voir [docs/ECRAN-PROJETE.md](docs/ECRAN-PROJETE.md). |
| **Popup** | Autorisation du site courant (permission explicite), sites autorisés, sélecteurs CSS par site, thème, taille, langue, URL du backend, délai, état du serveur et des fournisseurs, effacement de l'historique. |

## Démarrage rapide (Windows / PowerShell)

> Prérequis : **Node.js ≥ 20.19** ([nodejs.org](https://nodejs.org)) et **Google Chrome ≥ 116**.

```powershell
# 1. Se placer dans le projet
cd "$env:USERPROFILE\Desktop\QUIZ\quickanswer-ai"

# 2. Installer les dépendances (extension + serveur, en une fois)
npm install

# 3. Créer le fichier de configuration du serveur
Copy-Item server\.env.example server\.env
notepad server\.env        # collez GROQ_API_KEY et/ou GEMINI_API_KEY, enregistrez

# 4. Compiler l'extension et le serveur
npm run build

# 5. Lancer le serveur
npm start
```

> **Au quotidien**, double-cliquez simplement sur **`Lancer-QuickAnswer.bat`** : il fait les étapes 1 à 5 si besoin
> (installation et compilation la première fois), puis démarre le serveur. Démarrage automatique avec Windows :
> voir [INSTALLATION_WINDOWS.md](docs/INSTALLATION_WINDOWS.md#démarrage-automatique-avec-windows-facultatif).

Puis dans Chrome :

1. Ouvrez `chrome://extensions`, activez **Mode développeur** (en haut à droite).
2. Cliquez sur **Charger l'extension non empaquetée** et choisissez le dossier
   `quickanswer-ai\extension\dist`.
3. Épinglez l'icône ⚡ QuickAnswer AI dans la barre d'outils.
4. Ouvrez la démo **http://localhost:3000/demo/**, cliquez sur l'icône ⚡, puis
   **Autoriser et activer sur ce site**.
5. Le panneau apparaît et la réponse s'affiche toute seule. Cliquez sur « Question suivante » sur la page : la nouvelle réponse arrive automatiquement.

Le guide pas à pas, avec captures des étapes et le dépannage, est dans **[docs/INSTALLATION_WINDOWS.md](docs/INSTALLATION_WINDOWS.md)**.

## Documentation détaillée

| Document | Contenu |
|---|---|
| [docs/INSTALLATION_WINDOWS.md](docs/INSTALLATION_WINDOWS.md) | Installation complète sous Windows, obtention des clés Groq et Gemini, chargement dans Chrome, vérifications, dépannage |
| [docs/ECRAN-PROJETE.md](docs/ECRAN-PROJETE.md) | Mode « écran projeté » : projeter un iPhone ou un Android sous Windows 11, démarrer la capture, réglages, applications protégées, performances mesurées, dépannage |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Toutes les variables `.env`, les paramètres de l'extension, les sélecteurs CSS, le changement de modèle, le déploiement sur un autre port ou serveur |

## Architecture du projet

```
quickanswer-ai/
├── extension/                    Extension Chrome (TypeScript, React, Vite, Tailwind)
│   ├── manifest.json             Manifest V3 (copié dans dist/ au build)
│   ├── public/icons/             Icônes 16/32/48/128 + source SVG
│   ├── scripts/build.mjs         Build en 2 passes (popup + service worker en ESM, content script en IIFE)
│   ├── src/
│   │   ├── background/           service-worker.ts, message-handler.ts, answer-cache.ts, content-scripts.ts
│   │   ├── content/              content-script.tsx, controller.ts, dom-observer.ts, question-detector.ts,
│   │   │                         question-extractor.ts, duplicate-manager.ts, visibility.ts, mount-panel.tsx…
│   │   ├── components/           FloatingPanel, QuestionCard, AnswerCard, HistoryPanel, SettingsPanel,
│   │   │                         StatusIndicator, FloatingButton, ui
│   │   ├── hooks/                useQuestionDetection, useAnswers, useExtensionSettings
│   │   ├── services/             api-client.ts, storage.ts, messaging.ts
│   │   ├── utils/                text-normalizer.ts, question-validator.ts
│   │   ├── styles/globals.css
│   │   └── popup/                popup.html, main.tsx, Popup.tsx
│   └── tests/                    Vitest (jsdom) : détection, messagerie, panneau, stockage, HTTP réel…
├── server/                       Backend (Node.js, Express 5, Zod, Helmet, CORS)
│   ├── .env.example
│   ├── src/
│   │   ├── config/environment.ts
│   │   ├── controllers/answer.controller.ts
│   │   ├── services/             gemini.service.ts, groq.service.ts, ai-router.service.ts,
│   │   │                         question.service.ts, cache.service.ts, feedback.service.ts, ai/
│   │   ├── middleware/           error-handler.ts, rate-limiter.ts, origin-guard.ts
│   │   ├── routes/answer.routes.ts
│   │   ├── validators/answer.schema.ts
│   │   ├── app.ts · server.ts
│   └── tests/                    Vitest + Supertest, test « live » optionnel
├── shared/types/index.ts         Types partagés (API, messages, paramètres)
├── demo/                         Page de quiz dynamique pour tester l'extension
├── e2e/extension.spec.ts         Playwright : Chromium + extension + serveur réels
├── docs/                         Guides d'installation et de configuration
└── package.json                  Monorepo (npm workspaces)
```

**Améliorations par rapport à l'architecture demandée** : ajout de `controller.ts` (orchestration testable séparée du point d'entrée), `panel-store.ts` (état du panneau sans dépendance externe), `mount-panel.tsx` (Shadow DOM), `answer-cache.ts` (cache qui survit aux redémarrages du service worker), `content-scripts.ts` (enregistrement dynamique par site), `ai-router.service.ts` + `groq.service.ts` (multi-fournisseurs), `origin-guard.ts`, `feedback.service.ts`, et un dossier `demo/`.

## Scripts npm

À lancer depuis la racine `quickanswer-ai/` :

| Commande | Effet |
|---|---|
| `npm install` | Installe toutes les dépendances (workspaces) |
| `npm run dev` | Serveur en rechargement automatique **et** extension recompilée à chaque modification (cliquez ensuite sur ⟳ dans `chrome://extensions`) |
| `npm run build` | Compile le serveur (`server/dist`) et l'extension (`extension/dist`, prête à charger dans Chrome) |
| `npm start` | Lance le serveur compilé |
| `npm run test` | Tests unitaires et d'intégration (serveur + extension) |
| `npm run test:e2e` | Compile l'extension puis lance le test Playwright dans Chromium |
| `npm run typecheck` | Vérification TypeScript stricte |
| `npm run test:live -w server` | Appelle **réellement** Groq/Gemini avec vos clés (consomme un peu de quota) |

## Tests

Les 14 points de validation du cahier des charges sont couverts :

| # | Exigence | Fichier |
|---|---|---|
| 1–3 | Question simple, sans « ? », QCM | `extension/tests/detection.test.ts` |
| 4–6 | Question successive, doublons, mutations multiples | `extension/tests/detection.test.ts`, `controller.test.ts` |
| 7 | Content script ↔ service worker | `extension/tests/messaging.test.ts` |
| 8 | Extension ↔ backend (serveur Express réel sur un port local) | `extension/tests/api-client.test.ts` |
| 9 | Réponse Gemini (SDK simulé) + appel réel optionnel | `server/tests/providers.test.ts`, `server/tests/live.test.ts` |
| 10 | Erreurs API (quota, timeout, JSON invalide, panne) | `server/tests/api.test.ts`, `extension/tests/messaging.test.ts` |
| 11–12 | Affichage des réponses, mode sombre | `extension/tests/panel.test.tsx`, `e2e/extension.spec.ts` |
| 13 | Persistance des paramètres | `extension/tests/storage.test.ts` |
| 14 | Redémarrage du service worker | `extension/tests/messaging.test.ts` |

Le test « live » (vraies API) n'est jamais compté comme réussi s'il n'a pas de clé : il est alors marqué *skipped*.

## API du backend

| Méthode | Route | Description |
|---|---|---|
| `POST` | `/api/v1/answer` | `{ requestId, question, choices[], language }` → `{ requestId, answer, confidence, status, language, choiceIndex, provider, model, cached, latencyMs }` |
| `GET` | `/api/v1/health` | État du serveur et de chaque fournisseur (`ok` / `degraded` / `down`, pauses de quota) |
| `GET` | `/api/v1/config` | Configuration non sensible (modèles, ordre, limites) ; jamais de clé |
| `POST` | `/api/v1/screen` | Mode écran projeté : `{ requestId, image: { mime, data }, language }` → `{ status, question, choices, options, answer, answerText, explanation, confidence, processingTimeMs, … }` |
| `POST` | `/api/v1/feedback` | Signalement d'une réponse incorrecte (empreinte de la question, réponse, motif) |

Erreurs : `{ "error": { "code": "AI_UNAVAILABLE", "message": "…" } }` avec les codes `VALIDATION_ERROR`, `RATE_LIMITED`, `FORBIDDEN_ORIGIN`, `NO_PROVIDER`, `AI_UNAVAILABLE`, `AI_TIMEOUT`, `AI_INVALID_RESPONSE`, `PAYLOAD_TOO_LARGE`, `NOT_FOUND`, `INTERNAL_ERROR`.

```powershell
# Exemple d'appel manuel
Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/v1/answer -ContentType 'application/json' `
  -Body '{"requestId":"test1","question":"Quelle est la capitale du Canada ?","choices":["Toronto","Ottawa","Montréal"],"language":"fr"}'
```

## Sécurité et vie privée

- **Clés API uniquement côté serveur** (`server/.env`, ignoré par git). L'extension ne contient aucune clé ; le build est vérifié.
- **Permissions minimales** : `storage`, `scripting`, `activeTab`, plus `sidePanel` et `desktopCapture` pour le mode écran projeté (capture uniquement de la source que vous choisissez dans le sélecteur de Chrome, bandeau « partage en cours » affiché). Les sites sont des **permissions optionnelles demandées une par une** ; aucune lecture de page tant que vous n'avez pas autorisé un site. `localhost` est pré-autorisé pour joindre le backend local et la démo.
- **CORS strict + contrôle d'origine** : seule l'extension (ID fixe `ejodhobdanckpjdgjplpdbgbacojjioj`) est acceptée, plus les outils locaux sans origine (désactivable via `ALLOW_NO_ORIGIN=false`).
- **Validation Zod** de toutes les entrées (serveur, messages du service worker, réponses du serveur, sortie de l'IA). Limite de 3 Mo par requête (images comprises), limitation de débit par IP, en-têtes Helmet.
- **Protection contre l'injection de prompt** : le texte de la page est encapsulé en JSON dans des balises `<donnees>` et l'instruction système interdit de le traiter comme des consignes.
- **Messagerie sécurisée** : le service worker refuse tout expéditeur autre que l'extension, tout message mal formé et toute question venant d'un site non autorisé.
- **Données minimales** : sont envoyés la question, ses propositions, le texte qui l'entoure (sa carte et ce qui la précède, 1 800 caractères max) et ses images éventuelles — jamais la page entière, jamais les champs de saisie ni les mots de passe. L'historique reste en local (`chrome.storage.local`, 50 entrées). Les journaux serveur ne contiennent aucun texte de question. Les signalements ne stockent que l'empreinte de la question.
- **Aucune automatisation** : l'extension ne clique pas, ne coche rien, ne remplit rien et ne valide aucune réponse. Elle affiche la réponse et fait briller la bonne proposition, c'est tout.

> ⚠️ Utilisez QuickAnswer AI uniquement là où c'est autorisé (jeux entre amis, entraînement, sites qui le permettent). Ne l'utilisez pas pour des examens, des certifications ou des concours qui l'interdisent.

## Limites connues

| Limite | Explication | Contournement |
|---|---|---|
| Questions dans des **canvas ou vidéos** | Seules les images `<img>` de la question sont lues ; une image d'un autre domaine sans autorisation CORS ne peut pas être capturée. | La question part alors sans l'image (son texte alternatif reste lu). |
| **Images et lenteur de Gemini** | Seul Gemini lit les images : pas de relais parallèle possible quand il est surchargé (2-3 s). | Les questions texte, elles, basculent sur Groq. |
| Iframes **sans `src`** ou imbriquées dynamiquement | La popup ne repère que les iframes visibles ayant une adresse ; une iframe `about:blank` remplie par script n'est pas lue. | Autorisez le domaine du quiz à la main (popup ▸ Sites autorisés ▸ Ajouter). |
| Mises en page **très atypiques** | L'heuristique peut ne pas reconnaître la question ou prendre un autre texte. | Renseignez les **sélecteurs CSS** du site (popup ▸ Paramètres). |
| **Délai < 2 s non garanti** | Il dépend du réseau et de la charge des API (mesuré : 0,7 à 1,7 s, y compris quand Gemini est surchargé). | Le temps réel est affiché ; un cache rend instantanées les questions déjà vues. |
| **Quotas gratuits** | Groq et Gemini limitent les requêtes par minute et par jour. | Configurez les deux clés : la bascule est automatique. |
| Rechargement de l'extension | Les onglets ouverts perdent leur connexion à l'extension. | Le panneau l'indique ; actualisez la page. |
