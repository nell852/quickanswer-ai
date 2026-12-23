# Mode « écran projeté » — quiz d'une application iPhone ou Android

Ce mode analyse un quiz qui tourne dans une **application mobile**, affichée sur le PC par une projection d'écran.
L'extension capture la fenêtre (ou l'onglet) que **vous** choisissez. Elle détecte chaque nouvelle question, et le serveur local la fait lire et résoudre par l'IA.
La réponse s'affiche dans le **panneau latéral** de Chrome. Rien n'est jamais touché sur le téléphone : c'est vous qui répondez.

---

## 1. Ce qui est possible, ce qui ne l'est pas

| | |
|---|---|
| ✅ **Fenêtre Windows** de projection (AirPlay pour iPhone, scrcpy pour Android) | Capturée via le sélecteur de partage officiel de Chrome (`getDisplayMedia`). C'est la méthode recommandée. |
| ✅ **Onglet Chrome** qui affiche le téléphone (miroir web, vidéo, canvas) | Même sélecteur, rubrique « Onglet Chrome ». |
| ✅ **Écran entier** | Possible, mais moins précis (le téléphone n'occupe qu'une partie de l'image) : choisissez plutôt la fenêtre. |
| ❌ Capture silencieuse ou sans votre choix | Impossible : Chrome exige votre clic et affiche un bandeau « partage en cours ». |
| ❌ Applications qui **bloquent la capture** | Elles apparaissent **noires** dans la projection. L'extension le signale et ne contourne **aucune** protection. Utilisez alors la **saisie manuelle** (§ 6). |
| ❌ Surbrillance sur le téléphone | La réponse s'affiche dans le panneau latéral ; c'est vous qui touchez la bonne réponse. |

**Pas d'OCR séparé.** La capture part directement vers un modèle d'IA qui sait lire les images (Claude, Grok ou Gemini selon `server/.env`). Il lit la question et les propositions, puis répond en **un seul appel**. C'est plus rapide qu'une chaîne OCR + IA, et plus fiable sur les polices stylisées, les accents et les images (drapeaux, logos).

**Rien n'est inventé.** Si le texte est coupé, flou ou masqué, le panneau affiche « Reconnaissance insuffisante » et ne propose aucune réponse.

---

## 2. Prérequis

- Windows 11, Google Chrome 116 ou plus récent.
- QuickAnswer AI installé (voir [INSTALLATION_WINDOWS.md](INSTALLATION_WINDOWS.md)).
- Une clé d'IA capable de lire les images dans `server/.env` : `ANTHROPIC_API_KEY` (Claude), `XAI_API_KEY` (Grok) ou `GEMINI_API_KEY` (Gemini).
  - Groq ne lit pas les images : il n'est jamais utilisé dans ce mode.
- Un logiciel de projection (étape 3).

---

## 3. Projeter le téléphone sur le PC

### iPhone (AirPlay)

Windows ne sait pas recevoir AirPlay tout seul : il faut un **récepteur AirPlay** pour Windows.
- **Exemples :** LonelyScreen, AirServer, 5KPlayer, UxPlay (logiciel libre).
- **Licence et prix :** à vérifier sur le site de chaque éditeur, beaucoup sont payants avec un essai gratuit.

1. Installez le récepteur et lancez-le. Autorisez-le dans le pare-feu Windows si la question est posée.
2. Mettez l'iPhone et le PC sur le **même réseau Wi-Fi**.
3. Sur l'iPhone, ouvrez le **Centre de contrôle**, puis **Recopie de l'écran**, et choisissez le nom du PC.
4. Une fenêtre affiche l'écran de l'iPhone. Gardez l'iPhone **en portrait** et agrandissez la fenêtre si le texte est petit.

### Android (scrcpy, recommandé)

scrcpy est gratuit et libre (projet Genymobile/scrcpy sur GitHub). Il fonctionne en USB avec très peu de retard.

1. Sur le téléphone, ouvrez **Paramètres → À propos → Numéro de build** et touchez-le 7 fois pour activer les options développeur.
2. Dans **Options pour les développeurs**, activez le **Débogage USB**.
3. Téléchargez l'archive Windows de scrcpy, décompressez-la et branchez le téléphone en USB. Acceptez l'autorisation affichée sur le téléphone.
4. Lancez `scrcpy.exe`. Une fenêtre affiche l'écran du téléphone. Exemple de lancement avec un titre fixe :

   ```powershell
   .\scrcpy.exe --window-title "Telephone" --max-size 1600
   ```

Autre possibilité : **Lien avec Windows** (Phone Link) affiche l'écran de certains téléphones Android compatibles.

### Conseils pour la fenêtre de projection

- **Ne la réduisez pas** dans la barre des tâches : une fenêtre réduite ne produit plus d'image. Elle peut rester derrière d'autres fenêtres.
- Plus elle est grande, plus le texte est net. Visez au moins 700 px de haut.

---

## 4. Démarrer

1. Lancez le serveur : double-cliquez sur **`Lancer-QuickAnswer.bat`**.
2. Rechargez l'extension : `chrome://extensions` → bouton ↻ sur QuickAnswer AI (une fois, après une mise à jour).
3. Cliquez sur l'icône QuickAnswer, puis sur **« Ouvrir le mode écran projeté »**. Le panneau latéral s'ouvre à droite.
4. Vérifiez en haut du panneau : **« Serveur local connecté · Claude »** (ou Grok, Gemini…).
5. Cliquez sur **« Démarrer l'analyse »**. La fenêtre de partage de Chrome s'ouvre :
   - rubrique **Fenêtre** : choisissez la fenêtre AirPlay ou scrcpy ;
   - ou rubrique **Onglet Chrome** : choisissez l'onglet qui affiche le téléphone.
6. Cliquez sur **Partager**. Le panneau affiche **« Capture active »** avec un point rouge.

Lancez votre quiz sur le téléphone : chaque nouvelle question s'affiche dans le panneau quelques secondes après son apparition.

Pour arrêter, cliquez sur **« Arrêter »** dans le panneau ou sur « Arrêter le partage » dans le bandeau de Chrome. Fermer le panneau arrête aussi la capture.

---

## 5. Lire le panneau

| Zone | Contenu |
|---|---|
| En-tête | Statut du serveur local et IA active |
| Source | Fenêtre ou onglet capturé, indicateur **Capture active**, état : *surveillance*, *l'écran bouge*, *analyse*, *écran noir* |
| Question détectée | Question lue, propositions **A, B, C, D**, la bonne surlignée en vert ✓ |
| Réponse proposée | Lettre + texte, **justification courte**, **confiance**, **temps** (écran stabilisé → réponse affichée, et part de l'IA), IA utilisée |
| Image envoyée | Aperçu de la capture réellement envoyée (pour vérifier le cadrage) |
| Historique | 30 dernières questions, réponse, temps, **temps moyen** |
| Paramètres | Fréquence, sensibilité, qualité d'image |

Encadré **orange** = l'IA n'est pas certaine : vérifiez avant de répondre.

### Paramètres

| Réglage | Effet | Conseil |
|---|---|---|
| Fréquence d'analyse (2 / 4 / **6** par s) | Nombre d'images comparées **en local** chaque seconde (aucun envoi) | 6/s : détection la plus rapide |
| Sensibilité (Faible / **Normale** / Forte) | Seuil de changement qui déclenche une nouvelle analyse | *Forte* si une question ne change que de quelques mots ; *Faible* si des animations déclenchent des analyses inutiles |
| Qualité d'image (**Standard** 1280 px / Haute 1600 px) | Taille de la capture envoyée | *Haute* pour un petit texte ou un écran entier partagé |

---

## 6. Applications qui bloquent la capture

Certaines applications (quiz avec gains, banque, vidéo protégée) interdisent la capture de leur écran. La projection est alors **noire**.
Le panneau affiche **« Écran noir »** et n'envoie rien.

QuickAnswer AI **ne contourne pas** cette protection. Utilisez la **saisie manuelle** du panneau :

```
Quelle est la capitale du Canada ?
Toronto
Ottawa
Montréal
```

- 1re ligne : la question ; puis une proposition par ligne (les préfixes « A. », « 1) » sont retirés).
- **Ctrl+Entrée** ou **Répondre**. La réponse s'affiche de la même façon, avec la bonne proposition surlignée.

Un écran noir peut aussi venir d'un téléphone en veille ou d'une fenêtre de projection réduite.

---

## 7. Performances mesurées

Mesures faites sur ce PC le 23/12/2026. Il s'agit de la démo `demo/telephone.html` capturée dans Chromium, avec le serveur local et une vraie IA. 5 questions : capitale, négation, drapeau, calcul, littérature.

| Mesure | Résultat |
|---|---|
| Réponses justes | **5 / 5** (et 6/6 sur le banc de captures, écran de chargement compris) |
| Apparition de la question → réponse affichée | **2,5 à 3,2 s** |
| dont détection locale (écran stable) | ≈ 0,7 à 1 s, transition de la question comprise |
| dont IA (lecture + réponse, Grok `grok-4.20-non-reasoning`) | 1,4 à 2,4 s |
| Taille d'une capture envoyée | 35 à 50 ko (JPEG, ≈ 585 × 1266 px) |
| Envois pour un écran immobile (minuteur qui défile) | **1 seul** |

- Ces mesures ont été faites avec **Grok**, car le crédit Anthropic était épuisé à ce moment-là. Le délai avec Claude Opus sur une capture d'écran **n'a pas encore été mesuré**.
- L'objectif de moins de 5 s est tenu dans ces conditions. Il dépend du réseau, de la charge du fournisseur d'IA et de la netteté de la projection.

**Coût :** chaque écran nouveau et stable déclenche un appel d'IA. Cela inclut les écrans de transition (« Question suivante… »), que l'IA classe « sans question ». En pratique, comptez environ 2 appels par question. Une capture identique n'est jamais analysée deux fois (cache du serveur).

---

## 8. Confidentialité

- La capture ne commence qu'après **votre choix** dans la fenêtre de partage de Chrome. Elle ne concerne **que** la source choisie, et Chrome affiche un bandeau tant qu'elle dure.
- Les images comparées 6 fois par seconde restent **dans le panneau** (miniatures de 64 px en mémoire). Seuls les nouveaux écrans stables partent vers **votre serveur local**, puis vers le **seul fournisseur d'IA configuré** dans `server/.env`.
- Aucune capture n'est enregistrée sur le disque. Le serveur ne garde en mémoire que le résultat, 100 entrées au plus, pour éviter un double appel. L'historique du panneau reste dans `chrome.storage.local`.
- La clé d'API reste dans `server/.env` : l'extension ne la voit jamais.

---

## 9. Dépannage

| Symptôme | Cause probable / solution |
|---|---|
| « Serveur local injoignable » | Lancez `Lancer-QuickAnswer.bat`. Vérifiez l'URL du serveur dans la popup (par défaut `http://localhost:3000`). |
| Le bouton « Ouvrir le mode écran projeté » ne fait rien | Chrome trop ancien (116 minimum) ou extension non rechargée après la mise à jour. |
| Mon téléphone n'apparaît pas dans la fenêtre de partage | La fenêtre de projection est réduite : restaurez-la. Sinon, choisissez « Écran entier ». |
| « Écran noir » | Application protégée → saisie manuelle. Ou téléphone en veille, ou fenêtre réduite. |
| « Reconnaissance insuffisante » | Texte trop petit ou flou : agrandissez la fenêtre, passez en qualité *Haute*, capturez la fenêtre plutôt que l'écran entier. |
| Une nouvelle question n'est pas détectée | Sensibilité sur *Forte*. Ouvrez « Image envoyée » pour vérifier le cadrage. |
| Analyses trop fréquentes (animations, publicités animées) | Sensibilité sur *Faible*. |
| Réponses lentes | Regardez la part « IA » du temps affiché. Si elle est élevée, le fournisseur est chargé ; l'ordre des IA se règle dans `server/.env` (`AI_PROVIDERS`). |
| Toujours « Grok » au lieu de « Claude » | Claude est en pause (crédit épuisé, quota). Le serveur l'indique dans ses journaux (`ai.attempt_failed`). |

---

## 10. Pour les développeurs

### Fichiers

| Fichier | Rôle |
|---|---|
| `extension/src/sidepanel/SidePanel.tsx` | Interface du panneau latéral |
| `extension/src/screen/capture.ts` | `getDisplayMedia` (repli `chrome.desktopCapture`), lecture des images, recadrage, JPEG |
| `extension/src/screen/frame-analyzer.ts` | Miniatures, détection de changement, écran noir, recadrage automatique (logique pure) |
| `extension/src/screen/session.ts` | Boucle de surveillance : stabilité, envoi unique, annulation, nouvelle lecture si illisible |
| `extension/src/sidepanel/manual-entry.ts` | Saisie manuelle |
| `server/src/services/screen.service.ts` | `POST /api/v1/screen` : appel IA multimodal, format de sortie, cache |
| `server/src/services/ai/prompt.ts` | `SCREEN_INSTRUCTION` (consigne de lecture d'écran) et `parseScreenOutput` |
| `demo/telephone.html` | Faux téléphone de quiz pour les tests |

Permissions ajoutées au manifeste :
- `sidePanel` : le panneau latéral ;
- `desktopCapture` : repli du sélecteur de partage, toujours soumis à votre choix.

### API

`POST /api/v1/screen`

```json
{ "requestId": "scr-1", "image": { "mime": "image/jpeg", "data": "<base64>" }, "language": "auto" }
```

Réponse :

```json
{
  "requestId": "scr-1",
  "status": "answered",
  "question": "Quelle est la capitale du Canada ?",
  "choices": ["Toronto", "Vancouver", "Ottawa", "Montréal"],
  "options": { "A": "Toronto", "B": "Vancouver", "C": "Ottawa", "D": "Montréal" },
  "answer": "C",
  "answerText": "Ottawa",
  "choiceIndices": [2],
  "explanation": "Ottawa est la capitale du Canada depuis 1867.",
  "confidence": 1,
  "answerStatus": "success",
  "provider": "xai",
  "model": "grok-4.20-non-reasoning",
  "cached": false,
  "processingTimeMs": 1449
}
```

`status` prend l'une de ces valeurs :
- `answered` : question lue et réponse proposée ;
- `no_question` : aucune question à l'écran ;
- `unreadable` : lecture insuffisante, avec une réponse vide.

### Tests

```powershell
npm test                                   # serveur + extension (dont server/tests/screen.test.ts, extension/tests/screen.test.ts)
npx playwright test e2e/screen.spec.ts     # vrai Chromium : capture d'onglet → serveur → panneau
```

| Vérification | Test |
|---|---|
| Capture d'un onglet | `e2e/screen.spec.ts` (vrai `getDisplayMedia`, JPEG reçu par le serveur) |
| Reconnaissance (lecture de la sortie IA, illisible, sans question) | `server/tests/screen.test.ts` |
| Détection d'une nouvelle question, minuteur ignoré, transitions, écran noir | `extension/tests/screen.test.ts` |
| Transmission au serveur et retour de la réponse | `extension/tests/screen.test.ts` (client), `server/tests/screen.test.ts` (route), `e2e/screen.spec.ts` |
| Latence globale | `e2e/screen.spec.ts` (affiche les temps), mesure avec la vraie IA décrite au § 7 |
