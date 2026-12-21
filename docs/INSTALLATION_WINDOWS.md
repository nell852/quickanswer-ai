# Guide d'installation Windows

Ce guide part d'un ordinateur Windows 10/11 sans rien d'installé et arrive à une extension fonctionnelle. Toutes les commandes sont à taper dans **PowerShell**.

> Ouvrir PowerShell : touche **Windows** → tapez `PowerShell` → **Entrée**.
> Dans VS Code : menu **Terminal ▸ Nouveau terminal**.

---

## Étape 1 — Installer Node.js

1. Téléchargez la version **LTS** sur <https://nodejs.org> (20.19 ou plus récente) et installez-la avec les options par défaut.
2. **Fermez puis rouvrez PowerShell**, puis vérifiez :

```powershell
node -v    # doit afficher v20.19.0 ou plus
npm -v
```

> Si PowerShell refuse d'exécuter `npm` (« l'exécution de scripts est désactivée »), lancez une fois :
> ```powershell
> Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
> ```

## Étape 2 — Installer les dépendances du projet

```powershell
cd "$env:USERPROFILE\Desktop\QUIZ\quickanswer-ai"
npm install
```

Une seule commande installe l'extension, le serveur et les types partagés (npm workspaces). Comptez 1 à 3 minutes.

## Étape 3 — Obtenir une clé API (gratuite)

Il en faut **au moins une**. Avec les deux, le serveur passe automatiquement de l'une à l'autre quand un quota gratuit est épuisé.

### Groq (recommandé : très rapide)

1. Allez sur <https://console.groq.com> et créez un compte (Google ou e-mail).
2. Menu **API Keys** → **Create API Key** → donnez un nom (ex. `quickanswer`).
3. Copiez la clé, qui commence par `gsk_…`. Elle ne sera plus affichée ensuite.

### Google Gemini

1. Allez sur <https://aistudio.google.com/apikey> et connectez-vous avec un compte Google.
2. Cliquez sur **Create API key** (choisissez ou créez un projet si demandé).
3. Copiez la clé, qui commence généralement par `AIza…`.

> 🔒 Ne collez jamais ces clés dans l'extension, dans un message ou dans un dépôt Git. Elles vont **uniquement** dans `server\.env`.

## Étape 4 — Configurer le serveur

```powershell
Copy-Item server\.env.example server\.env
notepad server\.env
```

Dans le Bloc-notes, renseignez vos clés puis enregistrez (**Ctrl+S**) :

```ini
GROQ_API_KEY=gsk_votre_cle_groq
GEMINI_API_KEY=AIza_votre_cle_gemini
AI_PROVIDERS=groq,gemini
```

`AI_PROVIDERS` fixe l'ordre de priorité. Mettez `gemini,groq` pour privilégier Gemini. Si vous n'avez qu'une clé, laissez l'autre vide.

## Étape 5 — Compiler

```powershell
npm run build
```

Résultat attendu :

- `server\dist\server.js` : le serveur compilé ;
- `extension\dist\` : l'extension prête à charger, avec le message `Extension prête dans extension/dist`.

## Étape 6 — Lancer le serveur

**Le plus simple : double-cliquez sur `Lancer-QuickAnswer.bat`** (à la racine du dossier `quickanswer-ai`).
Ce fichier vérifie Node.js, crée `server\.env` s'il manque (et l'ouvre dans le Bloc-notes pour y coller vos clés),
installe et compile le projet la première fois, puis démarre le serveur. Une fenêtre noire reste ouverte :
c'est le serveur. Pour l'arrêter, fermez-la (ou `Ctrl+C`).

Ou, dans PowerShell :

```powershell
npm start
```

Vous devez voir une ligne contenant `"msg":"server.started"` avec la liste des fournisseurs, par exemple :

```
{"t":"…","level":"info","msg":"server.started","url":"http://127.0.0.1:3000","providers":["groq:openai/gpt-oss-120b","gemini:gemini-3.5-flash-lite"],…}
```

**Laissez cette fenêtre ouverte** : l'extension a besoin du serveur.

> Pour développer, `npm run dev` lance le serveur en rechargement automatique **et** recompile l'extension à chaque modification.

### Démarrage automatique avec Windows (facultatif)

Pour ne plus y penser, faites démarrer le serveur à l'ouverture de votre session :

1. Clic droit sur `Lancer-QuickAnswer.bat` ▸ **Afficher d'autres options** ▸ **Créer un raccourci**.
2. Appuyez sur `Windows + R`, tapez `shell:startup`, puis `Entrée` : le dossier *Démarrage* s'ouvre.
3. Déplacez le raccourci dans ce dossier.
4. (Optionnel) Clic droit sur le raccourci ▸ **Propriétés** ▸ *Exécuter* : **Réduite**, pour que la fenêtre démarre dans la barre des tâches.

Pour annuler, supprimez le raccourci de ce dossier.

## Étape 7 — Charger l'extension dans Chrome

1. Dans Chrome, ouvrez l'adresse `chrome://extensions`.
2. Activez **Mode développeur** (interrupteur en haut à droite).
3. Cliquez sur **Charger l'extension non empaquetée**.
4. Sélectionnez le dossier `Bureau\QUIZ\quickanswer-ai\extension\dist`. Choisissez bien **`dist`**, pas `extension`.
5. La carte **QuickAnswer AI 1.0.0** apparaît avec l'ID `ejodhobdanckpjdgjplpdbgbacojjioj`.
6. Cliquez sur l'icône puzzle 🧩 de Chrome, puis sur l'épingle 📌 à côté de QuickAnswer AI.

> Cet ID est fixe (clé publique dans le manifest) : c'est lui que le serveur autorise dans `ALLOWED_ORIGINS`.

## Étape 8 — Vérifier que tout fonctionne

### a) Le serveur répond

```powershell
Invoke-RestMethod http://localhost:3000/api/v1/health | ConvertTo-Json -Depth 4
```

Attendu : `"status": "ok"` et vos fournisseurs avec `"configured": true`.

### b) L'IA répond vraiment

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/v1/answer -ContentType 'application/json' `
  -Body '{"requestId":"test1","question":"Quelle est la capitale du Canada ?","choices":["Toronto","Ottawa","Montréal"],"language":"fr"}'
```

Attendu : `answer : Ottawa`, `choiceIndex : 1`, et `provider` (`groq` ou `gemini`). Vous pouvez aussi lancer `npm run test:live -w server`, qui teste chaque clé séparément.

### c) La popup voit le serveur

Cliquez sur l'icône ⚡. La carte serveur doit indiquer **Connecté**, avec chaque fournisseur marqué **Disponible**.

### d) Test complet sur la page de démonstration

1. Ouvrez <http://localhost:3000/demo/>.
2. Cliquez sur l'icône ⚡ puis **Autoriser et activer sur ce site**.
3. Le panneau apparaît en haut à droite : *Question détectée*, puis *Analyse en cours…*, puis la réponse **Canberra**, avec la confiance, le temps de réponse et la bonne proposition surlignée.
4. Cliquez sur **Question suivante →** dans la page : la nouvelle réponse s'affiche seule. Cochez *Enchaînement automatique* pour voir le fonctionnement en continu.

### e) Tests automatisés

```powershell
npm run test        # tests serveur + extension
npm run test:e2e    # Chromium réel + extension + serveur (télécharge Chromium au 1er lancement :
                    #   npx playwright install chromium)
```

## Étape 9 — Utiliser QuickAnswer AI sur votre site de quiz

1. Ouvrez le site de quiz.
2. Cliquez sur ⚡ puis **Autoriser et activer sur ce site**. Chrome demande la permission de lire ce site : acceptez.
3. Désormais, à chaque visite de ce site, le panneau s'ouvre et la surveillance démarre automatiquement. Pour désactiver ce démarrage automatique, utilisez l'interrupteur à côté du site dans la popup.
4. **Quiz affiché dans une iframe** (cadre intégré, fréquent sur les plateformes de formation) : la popup l'indique
   (« Inclut le contenu intégré : … ») et autorise ce domaine en même temps que le site. Si le site était déjà
   autorisé, cliquez sur **Autoriser** à côté de « Quiz intégré non autorisé ». Les réponses s'affichent dans le
   panneau de la page. Pour essayer : http://localhost:3000/demo/cadre.html
5. Si une question n'est pas reconnue, renseignez des **sélecteurs CSS** (voir [CONFIGURATION.md](CONFIGURATION.md#sélecteurs-css-par-site)).

## Mettre à jour après une modification du code

```powershell
npm run build
```

Puis dans `chrome://extensions`, cliquez sur ⟳ (Recharger) sur la carte QuickAnswer AI, et actualisez les onglets ouverts.

---

## Dépannage

| Symptôme | Cause probable | Solution |
|---|---|---|
| Popup : **Serveur injoignable** | Le serveur n'est pas lancé, ou n'est pas sur ce port | `npm start` ; vérifiez l'URL du backend dans la popup (par défaut `http://localhost:3000`) |
| Popup : **Aucun fournisseur IA disponible** | Aucune clé dans `server\.env`, ou clés invalides | Renseignez les clés, relancez `npm start`, regardez les lignes `ai.provider_paused` du journal |
| Panneau : **API indisponible** | Quotas épuisés chez tous les fournisseurs | Attendez (la durée est indiquée dans la popup) ou ajoutez la seconde clé |
| `Configuration invalide (fichier .env)` au démarrage | Valeur mal saisie dans `.env` | Le message indique la variable fautive |
| `server.port_in_use` | Le port 3000 est déjà utilisé | Changez `PORT=3001` dans `.env` **et** l'URL du backend dans la popup |
| Erreur `FORBIDDEN_ORIGIN` | L'ID de l'extension n'est pas dans `ALLOWED_ORIGINS` | Gardez l'ID par défaut ; si vous avez retiré `"key"` du manifest, ajoutez le nouvel ID |
| Le panneau n'apparaît pas | Site non autorisé, ou page ouverte avant l'autorisation | Popup ▸ **Afficher le panneau**, ou actualisez la page |
| « L'extension a été rechargée… » | L'extension a été mise à jour pendant que l'onglet était ouvert | Actualisez la page |
| Une question n'est pas détectée | Mise en page inhabituelle, image, ou iframe dont le domaine n'est pas autorisé | Autoriser le domaine de l'iframe (popup) ; sélecteurs CSS ; voir les limites dans le README |
| `npm` introuvable | Node.js absent du PATH | Rouvrez PowerShell après l'installation de Node.js |
