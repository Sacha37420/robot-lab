# Feuille de route — robot-lab

Ce fichier est lu par une machine : `validate-app.sh` refuse de déployer s'il manque ou s'il ne
contient aucun lot au format ci-dessous, et `app-test.sh` lit la commande de test. Garder les titres
tels quels.

App livrée avant l'obligation de feuille de route : le Lot 1 résume l'existant. Les lots suivants
viennent de l'analyse du 2026-10-31 ; la vue d'ensemble est dans `to_do_global.md`, à la racine du
dépôt du lab. Légende : [C] constaté, [D] déduit.

## Commande de test
python manage.py test

## Lot 1 — Existant : robots, enregistrement, assistant IA, exécution, pilotage   ·   statut : livré
**Objectif :** studio de robots de navigation web : enregistrement d'un parcours en vue live,
assistant IA, exécution avec récupération des téléchargements, pilotage autonome. Le navigateur est
isolé dans `engine/` (Node + Playwright). Accès : `developers`.
**Tâches :**
- [x] Les 5 lots d'origine (2026-07-29) ; correctifs du chantier tests (une étape mot de passe ne porte plus de valeur)
**Tests à passer avant de clore le lot :**
- [x] 93 tests backend ; `cloisonnement.spec.ts` identique au gabarit
**Vérifié le :** 2026-10-31 — relevé par lecture (version en service = `e920586`), tests non rejoués.

## Lot 2 — Engine cloisonné   ·   statut : livré
**Objectif :** le navigateur piloté ne peut joindre qu'Internet, jamais un service du lab.
**Constat [C] :** **P1, urgence U1.**
- `Robot.start_url` est un `URLField` sans filtre d'hôte (`backend/api/models.py:50`).
- L'engine fait `page.goto(ticket.start_url)` (`engine/session.js:99`) et relaie souris et clavier.
- Il est sur `dev-net` et `sso-lab_sso-net`, où il résout `code-server`, `lab-mcp` et `dev-postgres`.
- Tout membre de `developers` peut donc ouvrir `http://code-server:8091/` (sans authentification)
  dans la vue live. Cela vaut root sur l'hôte.
- L'engine reçoit aussi `env_file: .env` complet : `SECRET_KEY`, qui est aussi la clé Fernet des clés
  IA (`api/fields.py:11`), et `DB_PASSWORD`. Il ne lit que `ENGINE_INTERNAL_KEY` et les `ROBOT_*`.
**Tâches :**
- [x] `environment:` minimal pour `engine` à la place de `env_file: .env` (`ENGINE_INTERNAL_KEY`, `BACKEND_INTERNAL_URL`, `ROBOT_*` : les seuls `process.env` lus)
- [x] Validation de `start_url` côté Django : `http`/`https` seulement ; refuser un hôte sans point, une IP privée, de boucle locale ou de lien local (`api/url_policy.py`, sérialiseur ; un robot ancien à URL refusée ne reçoit plus de ticket, la base n'est pas réécrite)
- [x] Filtre de destinations dans l'engine (`page.route('**')`) : refuser tout hôte résolu en RFC1918, de boucle locale ou de lien local, ou sans point — y compris après une redirection et pendant la navigation. Deux couches, même filtre (`engine/url-guard.js`) : un proxy de sortie dans l'engine (`engine/egress-proxy.js`), par où passe tout Chromium, qui se connecte à l'adresse vérifiée ; et `context.route`. Constaté : `context.route` ne voit ni les étapes d'une redirection ni les WebSocket — le proxy, oui
- [ ] ~~Mieux encore : un réseau dédié pour l'engine~~ — écarté (chantier « urgences », contrat v1 § 7 : `validate-app.sh` n'accepte que `dev-net` et `sso-net`)
**Tests à passer avant de clore le lot :**
- [x] Test Django : `http://code-server:8091`, `http://10.0.0.1`, `http://localhost` et `http://[::1]` → 400 (`api/tests/test_start_url.py`, avec `[::ffff:127.0.0.1]`, `file:///etc/passwd`, `127.1`, CGNAT…)
- [x] Pile jetable : un `goto` vers `code-server` est bloqué, y compris derrière une redirection 302 — prouvé hors service par `engine/test/chromium.integration.test.js` (vrai Chromium, DNS simulé, aucune adresse du lab ouverte) ; à rejouer dans l'image une fois construite
- [x] `docker exec robot-lab-engine env` ne montre ni `DB_` ni `SECRET` (2026-10-31, après déploiement ; suite `engine/` rejouée dans l image : 24/24)
**Vérifié le :** 2026-10-31 — hors service, non déployé : `bash chantiers/tests/essai.sh robot-lab` → 98 tests OK (dont 5 de `test_start_url.py`) ; `npm test` dans une copie de `engine/` (dépendances du `package.json`) → 19 OK + 5 ignorés faute de navigateur ; même suite avec Playwright 1.60 et son Chromium de l'hôte (`PLAYWRIGHT_MODULE=…`) → 24/24 OK, et 4 échecs attendus quand le filtre est neutralisé (écart provoqué) ; `docker compose config` : `engine` ne reçoit plus que ses six variables. Reste après déploiement : `docker exec robot-lab-engine env` (ni `DB_` ni `SECRET`) et la suite Chromium dans l'image (Playwright 1.48). **Mis en service le 2026-10-31** (chantier « urgences ») : image construite pendant que l'ancienne tournait, `scripts/app-test.sh` vert sur cette image, puis `up -d --no-build` ; test de cloisonnement par `lab-runner` vert après déploiement.

## Lot 3 — Robustesse de l'engine   ·   statut : livré
**Objectif :** l'engine a ses propres tests, et une connexion anonyme ne le bloque pas.
**Tâches :**
- [x] Le verrou `busy` est posé avant la validation du ticket (`engine/server.js:31-37`) : le poser après (`engine/app.js`, ticket vérifié par `engine/ticket.js` avant le verrou)
- [x] Tests de `engine/` (aucun aujourd'hui) : ticket invalide, filtre de destinations, libération du verrou (`cd engine && npm test`, `node --test`)
**Tests à passer avant de clore le lot :**
- [x] Une connexion WebSocket sans ticket valide ne prend pas le verrou ; la suite `engine/` est verte
**Vérifié le :** 2026-10-31 — `npm test` (copie de `engine/`) : 4 tests du verrou verts (ticket invalide ou lent, seconde session refusée, verrou rendu après échec, client parti pendant la vérification). Non déployé. **Mis en service le 2026-10-31** (chantier « urgences ») : image construite pendant que l'ancienne tournait, `scripts/app-test.sh` vert sur cette image, puis `up -d --no-build` ; test de cloisonnement par `lab-runner` vert après déploiement.

## Lot 4 — Pilote IA éprouvé   ·   statut : à faire
**Objectif :** Ⓟ vérifier sur un vrai modèle que les décisions du pilote autonome sont utilisables.
Depuis le chantier modal-ia (2026-12-12), le pilote passe par l'IA Modal de l'utilisateur
(`api/lab_ai.py`, chat avec outils, `qwen3-4b-instruct` sur L4) : il n'y a plus de clé Claude ni
Mistral dans l'app. Jamais fait faute de compte Modal relié.
**Tâches :**
- [ ] Compte Modal relié dans oauth-hub (« Mes clés »), IA de robot-lab activée (« Mes IA »)
- [ ] Trois parcours réels (formulaire, téléchargement, pagination) avec le modèle Modal
**Tests à passer avant de clore le lot :**
- [ ] Les trois parcours aboutissent ; coût relevé (`billing summary` de Modal) ; sans IA activée,
      l'app répond `ai_not_ready` avec le lien de gestion, jamais 500
**Vérifié le :**

## Lot 5 — Gabarit front, documentation et chemin à portes   ·   statut : livré
**Objectif :** même comportement que le gabarit corrigé (T3), un README, un déploiement par le moteur (T1).
**Tâches :**
- [x] Polices en chemin relatif (`frontend/src/styles.scss`, `url("/assets/…")` → `url("assets/…")`)
- [x] `tokenBases()` dans `core/auth.interceptor.ts` (`core/env.ts` : la seule API de l'app — l'engine n'est joint que par WebSocket avec un ticket, jamais avec le jeton ; `core/token-scope.ts`, copie de lab-admin)
- [x] `redirectUri` borné à l'origine et au préfixe de l'app (`core/redirect-uri.ts`, copie de lab-admin ; il était `window.location.href` sans contrôle)
- [x] `pkceMethod: 'S256'` (front) — `--pkce` sur le client reste à poser par l'architecte après déploiement
- [x] Ports publiés liés à `${LAB_BIND_ADDR:-127.0.0.1}` (chantier « failles », I1) — backend 8094, frontend 4212, engine 8095
- [x] `README.md` : architecture backend et engine, ce que l'engine peut joindre, IA par Modal (`lab_ai.py`) — écrit le 2026-12-12 (modal-ia v7)
**Tests à passer avant de clore le lot :**
- [x] `validate-app.sh robot-lab --quality-only` vert ; cloisonnement `ok` par le moteur — 2026-11-08 : `validate-app.sh --quality-only` (copie jetable, `valq.sh`) code 0 ; `scripts/app-status.sh robot-lab` rend `cloisonnement: ok` pour le déploiement `75f78da` du 2026-11-01
**Vérifié le :** 2026-12-12 — README écrit (dernière tâche du lot). Avant : 2026-11-01 — non déployé. Chantier « failles » (secteur E) : image candidate `robot-lab-frontend:candidat` construite (depuis une copie propre du dossier, sans `node_modules`) ; le bundle porte `pkceMethod:"S256"`, les WOFF2 sont référencés en `./media/…` (0 `/assets/fonts`) ; `docker compose config` rend `host_ip: 127.0.0.1` pour 8094, 4212 et 8095 (engine). Les tests du lot demandent le déploiement. Reste le README.

## Lot 6 — Coffre des secrets sous une clé propre (`VAULT_ENCRYPTION_KEY`)   ·   statut : livré
**Objectif :** les secrets chiffrés de l'app (clés IA Claude et Mistral de chaque utilisateur — remplacées le 2026-12-12, modal-ia) ne dépendent plus de `SECRET_KEY` (chantier « failles », F7 → I3).
*(Depuis le 2026-12-12, ces clés IA sont purgées — migration `0008_purger_cles_ia` — et l'IA passe par Modal ; voir lots 7 et 8. `VAULT_ENCRYPTION_KEY` n'est plus lue par aucun modèle mais reste exigée au démarrage : la migration 0007 la lit.)*
**Constat [C] :** `EncryptedTextField` dérivait sa clé Fernet de `SECRET_KEY` et rendait **le texte chiffré** quand le
déchiffrement échouait : faire tourner `SECRET_KEY` détruisait en silence les secrets, une fuite de `SECRET_KEY` les livrait.
**Tâches :**
- [x] `backend/api/fields.py` : chiffrement sous `VAULT_ENCRYPTION_KEY` (`config/settings.py`, sans valeur par défaut) ;
  lecture de l'ancien chiffrement par `MultiFernet` ; valeur indéchiffrable traitée comme absente (journalisée sans sa
  valeur), sauf valeur historique en clair (pas de forme `gAAAAA…`)
- [x] Migration de données `backend/api/migrations/0007_rechiffrer_coffre.py` : rechiffre chaque valeur lisible (ancienne clé ou clair) en SQL brut ; laisse en base
  l'indéchiffrable ; rejouable ; retour arrière = remise sous l'ancienne clé
**Tests à passer avant de clore le lot :**
- [x] `backend/api/tests/test_coffre.py` : chiffré sous la nouvelle clé et pas sous l'ancienne ; ancienne valeur relue puis rechiffrée ; clair
  historique relu puis rechiffré ; valeur corrompue ou d'une autre clé → absente, journal sans la valeur ; rotation de
  `SECRET_KEY` sans perte ; clé absente des réponses de l'API
**Vérifié le :** 2026-11-01 — non déployé. `bash chantiers/tests/essai.sh robot-lab` : 107 tests OK (9 dans `tests/test_coffre.py`). `makemigrations --check` signale une dérive antérieure sans rapport (`id` de `engineticket`, `robot`, `robotrun`), pas le coffre.

## Lot 7 — IA par Modal (chantier modal-ia)   ·   statut : livré
**Objectif :** plus aucune clé d'IA dans l'app ; chaque utilisateur paie avec son propre compte
Modal, par oauth-hub (contrat `chantiers/modal-ia/CONTRAT.md`, I3/I4, v6).
**Tâches :**
- [x] Client commun `api/lab_ai.py` et commande `enregistrer_ia` (copies du gabarit), `backend/lab-ai.json` (`chat`, `qwen3-4b-instruct`)
- [x] Assistant et lancement payés avec le jeton de la personne ; pilote IA payé au nom du lanceur (`RobotRun.owner_sub`, compte de service `robot-lab-admin`) ; garde « run terminé » avant tout appel
- [x] Purge des clés Claude/Mistral (`0008_purger_cles_ia`), retrait du modèle et du choix de fournisseur (`0009_lab_ai`), page Paramétrage retirée
**Tests à passer avant de clore le lot :**
- [x] Réponses `ai_<code>` uniformes, jamais 500 ni fuite ; purge éprouvée par migration (`api/tests/test_ia_du_lab.py`)
**Vérifié le :** 2026-12-12 — PR #3 (150 tests backend, 11 tests engine), en service depuis le 2026-12-12 (`d62f4f9`, tests backend et cloisonnement `ok`).

## Lot 8 — IA lisible côté utilisateur (modal-ia v7)   ·   statut : livré
**Objectif :** l'app dit l'état réel de l'IA (construction, échec, budget) avec le bon lien, avant
l'échec et pendant (contrat modal-ia v7.1, § 9).
**Tâches :**
- [x] `api/lab_ai.py` et `enregistrer_ia.py` recopiés à l'identique (I3 v7), test d'identité `api/tests/test_lab_ai_identite.py`
- [x] Toute erreur d'IA rendue par `LabAIError.as_dict()` (`manage_label`, `state`) ; lancement d'un robot à tâche IA : état transmis (`api/views.py`) ; `GET /api/ai-status/`
- [x] `engine/` relaie le corps `ai_*` de Django tel quel (cinq clés, rien d'ajouté) dans le message `failed` (`ai_error`)
- [x] Frontend : `shared/lab-ai/` (copie du gabarit) ; bandeau `<app-ai-status-banner />` en tête de l'exécution (parcours à tâche IA) et de l'assistant ; `<app-ai-error>` pour toute erreur d'IA ; plus aucun libellé de lien en dur
- [x] `lab-ai.json` : `"title": "Robot Lab"` ; délais `LAB_AI_WAIT_S` / `LAB_AI_TIMEOUT_S` 55 + 55 (sous le timeout de gunicorn)
**Tests à passer avant de clore le lot :**
- [x] Suite backend verte (172 tests : 409 en construction et en échec, budget vers « Mes clés », `/api/ai-status/`) ; engine `node --test` 29/29 ; `ng build` ; `lab-ai.spec.ts` 9/9
**Vérifié le :** 2026-12-12 — hors service (banc `essai.sh`, conteneurs jetables), non déployé. Reste : affichage réel dans un navigateur, avec un vrai oauth-hub.

## Lot 9 — Partage de robots   ·   statut : livré
**Objectif :** donner le droit de lancer un robot à une personne (email) ou à tout le lab, sans le
droit de le modifier ; permettre d'en faire sa propre copie.
**Tâches :**
- [x] Règle d'accès en un seul endroit (`backend/api/access.py`) ; `RobotShare`, `Robot.visibility`, `Robot.owner_name` (migration `0010`)
- [x] Routes `/api/robots/<id>/sharing/`, `/sharing/<share_id>/`, `/duplicate/`, `/api/me/`
- [x] Cloisonnement entre lanceurs : dernier test, assistant, résultat, tickets en attente ; HTML capturé réservé au propriétaire
- [x] Engine : souris et clavier ignorés pendant une exécution ; refus « moteur occupé » expliqué
- [x] Frontend : sections « Mes robots », « Partagés avec moi », « Robots du lab » ; fenêtre « Partager » ; « Dupliquer »
**Tests à passer avant de clore le lot :**
- [x] `api/tests/test_partage.py` ; engine `npm test` ; `ng build` ; parcours `frontend/e2e/parcours/partage.spec.ts`
**Vérifié le :** 2026-12-30 — hors service, non déployé : 208 tests backend (`essai.sh`), 32 tests engine dans l'image (vrai Chromium), `ng build`, 7 parcours et un scénario à deux comptes (propriétaire, membre de `famille`) sur une pile jetable avec un Keycloak simulé.

## Lot 10 — App ouverte à tous les groupes du lab   ·   statut : en cours
**Objectif :** qu'un robot ouvert à tout le lab soit réellement lançable par tous ses membres, sans
leur donner la création de robots.
**Tâches :**
- [x] `ROBOT_LAB_EDITOR_GROUPS` (défaut `developers`) : création, modification, duplication, partage
- [ ] Après fusion, juste avant le déploiement, avec le propriétaire : `--require-group` de `.keycloak-client-opts` (fichier de l'hôte, hors git) porté à la liste d'`oauth-hub`. Jamais avec une version antérieure au Lot 9 : elle laisserait tout le lab créer des robots
- [ ] Un compte réel hors `developers` essayé
**Tests à passer avant de clore le lot :**
- [x] Compte d'un autre groupe : lance, ne crée ni ne modifie ; compte sans groupe : refusé (`test_partage.py`)
- [ ] `cloisonnement.spec.ts` rejoué par le moteur après déploiement
**Vérifié le :** 

## Lot 11 — Demander à l'IA pendant l'enregistrement   ·   statut : livré
**Objectif :** dire à l'IA ce que le robot doit faire sur la page ; ses gestes entrent au parcours et sont rejoués sans elle. IA au choix : Modal, Mistral ou Albert.
**Tâches :**
- [x] Panneau « Demander à l'IA » de l'enregistrement, interruption, données récupérées à l'exécution
- [x] `engine/record-pilot.js`, résumé de page lisible (images, textes, adresses), étape `extract`
- [x] `record_id` dans `/api/internal/ai-step/`, payé par la personne qui enregistre ; migration `0011`
- [x] Sélecteurs capturés vérifiés (ils retrouvent bien l'élément) ; le clic que le navigateur simule quand on valide un formulaire par Entrée n'est plus enregistré en double
**Tests à passer avant de clore le lot :**
- [x] `test_ia_enregistrement.py` ; `engine/test/record.integration.test.js` (vrai Chromium)
- [x] Banc navigateur : clé déposée dans oauth-hub, choix de Mistral, demandes à l'IA, rejeu (Mistral et Keycloak simulés)
- [ ] Ⓟ Demande réelle à Mistral, Albert ou Modal sur un vrai site : qualité des gestes choisis non éprouvée
**Vérifié le :** 2026-12-30 — non déployé ; **oauth-hub (Lot 8) à déployer avant**, il refuserait sinon `alternatives`. 217 tests backend OK.

## Lot 12 — Dire où en est l'IA, et l'attendre   ·   statut : livré
**Objectif :** ne jamais laisser quelqu'un devant une IA qui démarre sans le lui dire (3 à 4 minutes sur Modal, extinction après 2 minutes sans demande).
**Tâches :**
- [x] `GET/POST /api/ai-runtime/` (`api/ai_runtime.py`) : état du modèle, et démarrage sur un geste de la personne (elle paie)
- [x] Enregistrement : état affiché, envoi bloqué tant que l'IA n'est pas prête, bouton « Démarrer l'IA »
- [x] Exécution d'un parcours à tâche IA : l'IA démarre d'abord, l'attente est expliquée, le robot part tout seul ; annulable
- [x] Moteur : un modèle qui démarre est attendu (12 min au plus) au lieu de faire échouer l'étape après 55 s ; `ai_wait` / `ai_ready` à l'écran ; « Arrêter » interrompt l'attente
**Tests à passer avant de clore le lot :**
- [x] `test_ai_runtime.py`, `engine/test/ai-pilot.test.js`, `ai-runtime.spec.ts`
- [x] Banc navigateur (faux Modal qui s'éteint, démarre, plante) : enregistrement, exécution, panne, IA non activée, Mistral
- [ ] Ⓟ Un vrai démarrage sur Modal
**Vérifié le :** 2026-12-30 — non déployé ; **oauth-hub à déployer avant** (l'état suit le choix Mistral/Albert). 223 tests backend, 42 tests moteur.

## Lot 13 — Fichiers gardés dans Storage   ·   statut : livré
**Objectif :** retrouver ce que les robots ont rapporté, au lieu d'un téléchargement unique et immédiat.
**Tâches :**
- [x] `RunFile` (migration `0012`), `api/storage_client.py`, `api/results.py` : espace personnel de la personne, avec son jeton
- [x] Page « Résultats » : exécutions passées, télécharger, supprimer, rangement de ce qui restait
- [x] Moteur : noms en double, adresse qui est un fichier, export préparé en plus de 15 s, arrêt pendant un téléchargement
- [ ] Ⓟ Avant le déploiement : `robot-lab` dans `KEYCLOAK_TRUSTED_CLIENTS` de `storage/.env`, puis `up -d --no-build` de storage
**Tests à passer avant de clore le lot :**
- [x] `test_resultats.py` ; `engine/test/run-files.test.js`, `run.integration.test.js` (vrai Chromium)
- [x] Banc navigateur avec la vraie image de Storage : ranger, télécharger, supprimer ; compte refusé par Storage
**Vérifié le :** 2026-12-31 — hors service, non déployé.

## Lot 14 — Fichiers écrits par le robot   ·   statut : livré
**Objectif :** produire un fichier à une étape du parcours, avec l'IA ou à partir des données récupérées.
**Tâches :**
- [x] Étapes `write_file` et `add_row` (`steps.py`), connues de l'éditeur et de l'assistant ; insertion d'une étape à l'endroit voulu
- [x] `POST /api/internal/write-file/` (`api/ai_writer.py`), payé par la personne qui lance
- [x] `engine/run-outputs.js` : CSV lisible par un tableur, cellules jamais exécutées comme des formules
**Tests à passer avant de clore le lot :**
- [x] `test_fichiers_ia.py` ; `engine/test/run-outputs.test.js` ; parcours `robots.spec.ts` ; banc navigateur (IA simulée)
- [ ] Ⓟ Un fichier écrit par un vrai modèle : qualité non éprouvée
**Vérifié le :** 2026-12-31 — hors service, non déployé.

## Mise en service — chantier « failles » (2026-11-01)
Les mentions « non déployé » ci-dessus datent d'avant cette mise en service. Image construite pendant
que l'ancienne tournait, `scripts/app-test.sh` : 107 tests OK, puis `up -d --no-build` ; ports
publiés sur `127.0.0.1` ; client Keycloak passé en PKCE S256 exigé, URI de retour réduites à celles de
l'app (`create-app-client.sh --pkce --prune-uris`) ; cloisonnement `lab-runner` 3/3 avant et après le durcissement du client, puis de nouveau 3/3 sur Keycloak 26.8.1.
Restent les vérifications en navigateur réel notées dans les lots (images, coffres de clés, envois).
