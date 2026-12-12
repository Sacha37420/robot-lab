# Robot Lab

Studio de robots de navigation web du lab : on enregistre un parcours dans une vue live, on le
retouche (éditeur, assistant IA), puis on le rejoue — téléchargements compris — ou on confie une
étape à un pilote IA (« tâche IA »). Accès : groupe `developers`. Feuille de route :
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
  chaque décision du pilote IA à `/api/internal/ai-step/`, avec la clé partagée
  `ENGINE_INTERNAL_KEY`. Il n'écrit jamais en base et ne voit ni clé d'IA ni jeton.
- L'engine ne reçoit que ses variables (`environment:` du compose), jamais le `.env` de l'app.

## Ce que l'engine peut joindre

Le navigateur piloté ne joint qu'**Internet** : tout Chromium passe par un proxy de sortie interne
(`engine/egress-proxy.js`) qui résout chaque nom, refuse toute adresse privée, de boucle locale, de
lien local, CGNAT… ou un nom sans point, puis se connecte à l'adresse vérifiée (pas de rebinding) —
redirections, sous-ressources, WebSocket et Workers compris. `context.route` applique le même filtre
en seconde couche (`engine/url-guard.js`). Côté Django, `start_url` est validée de la même façon
(`api/url_policy.py`). Le conteneur reste sur `dev-net` et `sso-net` : c'est ce filtre, pas le
réseau, qui l'empêche de joindre un service du lab.

## IA par Modal (chantier modal-ia, 2026-12-12)

L'app n'a **aucune clé d'IA** : chaque utilisateur paie avec son propre compte Modal, qu'il relie
dans oauth-hub (« Mes clés ») avant d'activer l'IA de Robot Lab (« Mes IA »). Les anciennes clés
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
- Engine : `cd engine && npm test` (`node --test`).
- Composants IA du frontend : voir l'en-tête de `frontend/src/app/shared/lab-ai/lab-ai.spec.ts`.
