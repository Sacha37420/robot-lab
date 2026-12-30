# Robot Lab

Studio de robots de navigation web du lab : on enregistre un parcours dans une vue live, on le
retouche (éditeur, assistant IA), puis on le rejoue — téléchargements compris — ou on confie une
étape à un pilote IA (« tâche IA »). Un robot peut être partagé. Feuille de route :
`FEUILLE_DE_ROUTE.md`.

## Architecture

| Service | Conteneur | Rôle |
|---|---|---|
| `backend/` (Django + DRF) | `robot-lab-backend` | Robots, exécutions, tickets du moteur, assistant, décisions du pilote IA. Seul à parler à la base et à l'IA |
| `frontend/` (Angular) | `robot-lab-frontend` | Interface (identité Foyer) |
| `engine/` (Node + Playwright) | `robot-lab-engine` | Le navigateur piloté, vue live par WebSocket. Jamais dans l'image Django |

- Le frontend appelle l'API avec le jeton Keycloak de la personne ; il ne joint l'engine que par
  WebSocket, avec un **ticket** à usage unique créé par le backend (jamais avec le jeton).
- L'engine vérifie chaque ticket auprès du backend (`/api/internal/verify-ticket/`) et demande
  chaque décision du pilote IA à `/api/internal/ai-step/` (et le contenu d'un fichier à
  `/api/internal/write-file/`), avec la clé partagée
  `ENGINE_INTERNAL_KEY`. Il n'écrit jamais en base et ne voit ni clé d'IA ni jeton.
- L'engine ne reçoit que ses variables (`environment:` du compose), jamais le `.env` de l'app.

## Fichiers produits par un robot

Trois sources : un téléchargement sur le site, l'étape « Écrire un fichier avec l'IA » (`write_file` :
texte, Markdown, CSV ou JSON, d'après la page affichée et les données récupérées) et l'étape « Ajouter
une ligne à un tableau » (`add_row` : CSV, sans IA).

1. L'engine écrit dans le volume `downloads` (`run-files.js`, `run-outputs.js`) et annonce le fichier.
   Tableaux et textes complétés au fil des tours sont écrits à la fin, y compris après un échec ou un arrêt.
2. Le navigateur demande à l'API de le ranger (`POST /api/runs/<id>/files/`). Le backend le dépose dans
   l'**espace personnel Storage** de qui a lancé le robot, avec son jeton : `robot-lab/<robot>/<date>/`.
3. La page « Résultats » liste les exécutions et leurs fichiers. Page fermée trop tôt : le fichier y est rangé à
   la visite suivante. Storage refuse ou ne répond pas : le fichier se télécharge directement, une seule fois.

`STORAGE_API_URL` désigne Storage, dont le `KEYCLOAK_TRUSTED_CLIENTS` doit contenir `robot-lab`. Un groupe
admis ici mais pas dans Storage n'a que le téléchargement direct.

## Accès et partage

L'app est faite pour s'ouvrir à **tous les groupes du lab** (`--require-group` de
`.keycloak-client-opts`, fichier de l'hôte hors git) ; un compte sans groupe n'entre pas. La règle d'accès
aux robots est écrite une seule fois, dans `backend/api/access.py` :

| | Propriétaire | Invité par email, ou robot ouvert à tout le lab |
|---|---|---|
| Voir, lancer, récupérer ses fichiers | oui | oui |
| Dupliquer | `developers` | `developers` |
| Modifier, réenregistrer, assistant IA, partager | `developers` | non |
| Refermer un partage, supprimer | oui | non |

- Groupes éditeurs : `ROBOT_LAB_EDITOR_GROUPS` (`.env`, défaut `developers`).
- **Tout nouveau groupe LDAP** est à ajouter à `.keycloak-client-opts`, comme pour `oauth-hub` et
  `peripheriques` : sinon ses membres sont refusés à tort.
- Chaque lanceur a ses fichiers, son dernier test et paie ses tâches IA. Un invité ne reçoit ni
  l'email du propriétaire, ni la liste des invités, ni le HTML capturé à l'enregistrement ; il voit
  en revanche les valeurs saisies (hors mots de passe) et les variables, ce que la fenêtre
  « Partager » liste avant l'ouverture.
- Pendant une exécution, l'engine ignore souris et clavier : lancer ne donne pas la main sur le
  navigateur. Il ne sert qu'un robot à la fois pour tout le lab, et le dit s'il est occupé.
- Les invitations suivent l'email du compte : le changer dans l'annuaire les perd.

## Ce que l'engine peut joindre

Le navigateur piloté ne joint qu'**Internet** : tout Chromium passe par un proxy de sortie interne
(`engine/egress-proxy.js`) qui résout chaque nom, refuse toute adresse privée, de boucle locale, de
lien local, CGNAT… ou un nom sans point, puis se connecte à l'adresse vérifiée (pas de rebinding) —
redirections, sous-ressources, WebSocket et Workers compris. `context.route` applique le même filtre
en seconde couche (`engine/url-guard.js`). Côté Django, `start_url` est validée de la même façon
(`api/url_policy.py`). Le conteneur reste sur `dev-net` et `sso-net` : c'est ce filtre, pas le
réseau, qui l'empêche de joindre un service du lab.

## Demander à l'IA pendant l'enregistrement (2026-12-30)

Dans la page d'enregistrement, « Demander à l'IA » prend une consigne (« va sur la page d'accueil »,
« récupère le lien du logo ») : l'IA agit dans la page affichée, et **ses gestes deviennent des
étapes ordinaires**, rejouées ensuite sans IA.

- `engine/record-pilot.js` conduit la demande (12 gestes au plus) ; Django décide de chaque geste
  (`/api/internal/ai-step/` avec `record_id`, le ticket d'enregistrement ouvert depuis moins de 2 h),
  payé par la personne qui enregistre (`EngineTicket.owner_sub`).
- Les gestes passent par la même capture que ceux d'un humain (`engine/capture-script.js`) : mêmes
  sélecteurs, même contexte. Ce que la capture ne voit pas (touche autre qu'Entrée, zone d'édition
  riche) est ajouté au parcours par le moteur.
- Étape **`extract`** (« Récupérer une donnée ») : `selector`, `attribute` (`text`, `href`, `src`,
  `value`), `save_as`. Au lancement, la valeur s'affiche dans « Données récupérées », reste au journal du
  test, et une « tâche IA » plus loin la relit par `{{nom}}`.
- Pendant une demande, les clics de la personne sont ignorés ; « Interrompre » l'arrête et garde les
  gestes déjà faits. Une boîte de dialogue du site reste à la main de la personne. Aucun champ de mot
  de passe n'est rempli ni lu.
- Messages WebSocket : client `ai_request {text}`, `ai_cancel` ; moteur `ai_status {state: running |
  done | failed | cancelled, note?, ai_error?}`, `ai_action`, `result {name, value}`, `step`.
- Limites : la page affichée seule (ni onglet ouvert par un lien, ni contenu d'un cadre `iframe`) ;
  80 éléments interactifs et 80 images ou textes au plus sont décrits à l'IA.

## IA du lab (chantier modal-ia, 2026-12-12)

L'app n'a **aucune clé d'IA** : chaque utilisateur paie avec son propre compte. Dans oauth-hub, il
dépose sa clé (« Mes clés ») et choisit pour Robot Lab (« Mes IA ») : **Modal** (à activer), **Mistral**
ou **Albert** (`alternatives` de `lab-ai.json` ; demande un oauth-hub qui connaît ce champ). Les anciennes clés
Claude/Mistral de l'app ont été purgées le 2026-12-12 (migrations `0008`, `0009`).

- Client commun `backend/api/lab_ai.py` (copie à l'identique du gabarit du lab, sha256 vérifié par
  `api/tests/test_lab_ai_identite.py`) ; définition déclarée dans `backend/lab-ai.json` (service
  `chat`, `qwen3-4b-instruct`), publiée à oauth-hub au démarrage par `enregistrer_ia`.
- Assistant et lancement d'un robot à « tâche IA » : payés avec le jeton de la personne. Pilote IA
  (appelé par l'engine, sans utilisateur) : payé au nom du lanceur du run (`RobotRun.owner_sub`),
  par le compte de service `robot-lab-admin`.
- Toute erreur d'IA est rendue par `LabAIError.as_dict()` (`ai_not_ready`, `ai_budget`…, avec la
  phrase, le lien de gestion et son libellé) ; l'engine la relaie telle quelle. `GET
  /api/ai-status/` donne l'état pour la personne connectée ; le frontend l'affiche en tête des
  écrans qui déclenchent l'IA (`shared/lab-ai/`).

## Tests

- Backend : `python manage.py test` (commande lue par `app-test.sh`) ; hors service :
  `bash chantiers/tests/essai.sh robot-lab` depuis la racine du lab.
- Engine : `cd engine && npm test` (`node --test`). Dans l'image du moteur, `record.integration.test.js`
  joue une session entière sous un vrai Chromium : demande à l'IA, parcours obtenu, rejeu.
- Composants IA du frontend : voir l'en-tête de `frontend/src/app/shared/lab-ai/lab-ai.spec.ts`.
