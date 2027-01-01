import hmac
import json
import re

from django.conf import settings
from django.http import HttpResponse
from django.shortcuts import get_object_or_404
from django.utils import timezone
from django.utils.http import content_disposition_header
from rest_framework import viewsets
from rest_framework.exceptions import NotFound, PermissionDenied
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.views import APIView

from . import ai_writer, lab_ai, prompts
from .access import (
    RobotPermission, check_editor, get_editable_robot, get_owned_robot, get_visible_robot,
    is_editor, is_owner, normalise_email, visible_robots,
)
from .ai_client import complete_json
from .ai_errors import ai_error_response
from .ai_pilot import MAX_ITERATIONS, PilotError, next_action
from .downloads import list_downloads, resolve_download
from .models import RUN_STATUS_CHOICES, EngineTicket, Robot, RobotRun, RobotShare
from .serializers import RobotSerializer, RobotShareSerializer
from .url_policy import raison_refus
from .steps import (
    FILE_FORMATS, StepError, invented_selectors, last_run_summary, loop_issues, needs_ai,
    restore_context, schema_payload, steps_for_prompt, strip_context, validate_steps,
)


class RobotViewSet(viewsets.ModelViewSet):
    """CRUD des robots — chacun voit les siens et ceux qu'on lui partage, et ne
    modifie que les siens (`api/access.py`)."""

    serializer_class = RobotSerializer
    permission_classes = [RobotPermission]

    def get_queryset(self):
        return visible_robots(self.request.user).prefetch_related('shares')

    def perform_create(self, serializer):
        serializer.save(owner_email=self.request.user.email, owner_name=_owner_name(self.request.user))


def _owner_name(user) -> str:
    """Nom montré aux invités : l'identifiant du compte, jamais son email (que
    `username` rend quand le jeton n'a pas de `preferred_username`)."""
    nom = user.username
    return '' if '@' in nom else nom[:150]


class MeView(APIView):
    """GET /api/me/ — ce que la personne connectée peut faire dans l'app."""

    def get(self, request):
        return Response({'can_edit': is_editor(request.user)})


def _sharing_payload(robot):
    return {
        'visibility': robot.visibility,
        'shares': RobotShareSerializer(robot.shares.all(), many=True).data,
    }


class RobotSharingView(APIView):
    """
    Partages d'un robot, visibles et modifiables par son seul propriétaire.

    GET   /api/robots/<id>/sharing/ — {visibility, shares: [{id, email, created_at}]}
    PATCH {visibility: 'private' | 'lab'} — ouvre à tout le lab, ou referme
    POST  {email} — invite une personne (déjà invitée : sans effet, même réponse)

    Partager demande d'être éditeur ; refermer reste possible sans l'être.
    """

    def get(self, request, pk):
        return Response(_sharing_payload(get_owned_robot(request.user, pk)))

    def patch(self, request, pk):
        robot = get_owned_robot(request.user, pk)
        visibility = request.data.get('visibility')
        if visibility not in (Robot.VISIBILITY_PRIVATE, Robot.VISIBILITY_LAB):
            return Response({'detail': 'Visibilité invalide.'}, status=400)
        if visibility == Robot.VISIBILITY_LAB:
            check_editor(request.user)
        self._enregistrer(request, robot, visibility=visibility)
        return Response(_sharing_payload(robot))

    def post(self, request, pk):
        robot = get_editable_robot(request.user, pk)
        serializer = RobotShareSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        email = serializer.validated_data['email']
        if email == normalise_email(robot.owner_email):
            return Response({'email': ['Ce robot vous appartient déjà.']}, status=400)
        RobotShare.objects.get_or_create(robot=robot, email=email)
        self._enregistrer(request, robot)
        return Response(_sharing_payload(robot), status=201)

    @staticmethod
    def _enregistrer(request, robot, **champs):
        # `update()` et non `save()` : partager n'est pas modifier le parcours, la
        # date de dernière modification ne bouge pas.
        champs['owner_name'] = _owner_name(request.user)
        Robot.objects.filter(pk=robot.pk).update(**champs)
        robot.refresh_from_db()


class RobotShareView(APIView):
    """DELETE /api/robots/<id>/sharing/<share_id>/ — retire une invitation."""

    def delete(self, request, pk, share_id):
        robot = get_owned_robot(request.user, pk)
        get_object_or_404(RobotShare, pk=share_id, robot=robot).delete()
        return Response(status=204)


class DuplicateRobotView(APIView):
    """
    POST /api/robots/<id>/duplicate/ — copie indépendante d'un robot visible, à la
    personne qui la demande : privée, sans partage ni exécution. Copier le robot
    d'autrui n'emporte pas le HTML capturé pendant son enregistrement.
    """

    SUFFIXE = ' (copie)'

    def post(self, request, pk):
        robot = get_visible_robot(request.user, pk)
        check_editor(request.user)
        copie = Robot.objects.create(
            owner_email=request.user.email,
            owner_name=_owner_name(request.user),
            name=robot.name[:150 - len(self.SUFFIXE)] + self.SUFFIXE,
            description=robot.description,
            start_url=robot.start_url,
            steps=robot.steps if is_owner(request.user, robot) else strip_context(robot.steps),
            variables=robot.variables,
        )
        return Response(RobotSerializer(copie, context={'request': request}).data, status=201)


def _annuler_tickets_en_attente(robot, email):
    """Un nouveau ticket annule ceux de la même personne qui n'ont pas encore servi
    — jamais ceux d'un autre lanceur du même robot partagé. Une exécution dont le
    ticket n'a jamais servi n'a jamais démarré : elle est retirée avec lui. Sinon elle restait « en cours » pour
    toujours — sans résultat possible, et toujours éligible au pilote IA
    (`AIStepView` n'accepte qu'un run `running`)."""
    en_attente = EngineTicket.objects.filter(
        robot=robot, owner_email=email, consumed_at__isnull=True,
    )
    RobotRun.objects.filter(
        robot=robot, status='running',
        pk__in=en_attente.filter(run__isnull=False).values('run_id'),
    ).delete()
    en_attente.delete()


def _start_url_refusee(robot):
    """Un robot enregistré avant le filtre du Lot 2 peut porter une URL de départ
    désormais refusée : on ne la modifie pas, on refuse d'ouvrir une session."""
    raison = raison_refus(robot.start_url)
    if raison:
        return Response({'detail': f"URL de départ refusée : {raison}"}, status=400)
    return None


class RecordingTicketView(APIView):
    """
    POST /api/robots/<id>/recording-ticket/ — émet un ticket à usage unique
    autorisant `engine/` à ouvrir une session sur ce robot (voir EngineTicket).
    Auth Keycloak normale, comme le reste de l'API.
    """

    def post(self, request, pk):
        robot = get_editable_robot(request.user, pk)
        refus = _start_url_refusee(robot)
        if refus:
            return refus

        # Purge légère : un ticket non consommé et périmé n'a plus d'utilité.
        _annuler_tickets_en_attente(robot, request.user.email)

        ticket = EngineTicket.objects.create(
            robot=robot, owner_email=request.user.email, owner_sub=request.user.sub,
        )
        return Response({'ticket': ticket.token}, status=201)


class RunTicketView(APIView):
    """
    POST /api/robots/<id>/run-ticket/ — ouvre une exécution : crée le RobotRun
    (qui porte l'autorisation des fichiers téléchargés) et le ticket WS associé.

    Le run mémorise le `sub` du lanceur : c'est en son nom que les étapes
    « tâche IA » seront payées (`AIStepView`). Un paramètre `provider` envoyé par
    un ancien frontend est accepté et ignoré (chantier « modal-ia » : un seul
    modèle sert l'app).
    """

    def post(self, request, pk):
        robot = get_visible_robot(request.user, pk)
        if not robot.steps:
            return Response(
                {'detail': "Ce robot n'a pas encore de parcours enregistré."}, status=400,
            )
        refus = _start_url_refusee(robot)
        if refus:
            return refus

        # Une étape confiée à l'IA échouerait au milieu du parcours si l'IA de
        # l'app n'est pas activée pour cette personne : le dire au lancement.
        # `status` ne fait que demander la clé à oauth-hub, sans appeler le modèle.
        if needs_ai(robot.steps):
            try:
                etat = lab_ai.status(user_token=request.auth)
            except lab_ai.LabAIError as exc:
                return ai_error_response(exc)
            if not etat['ready']:
                # Même corps que l'erreur levée : état (construction, échec…) compris.
                return ai_error_response(lab_ai.LabAIError(etat['code'], etat.get('state')))

        _annuler_tickets_en_attente(robot, request.user.email)

        run = RobotRun.objects.create(
            robot=robot, owner_email=request.user.email, owner_sub=request.user.sub,
        )
        ticket = EngineTicket.objects.create(
            robot=robot, owner_email=request.user.email, mode='run', run=run,
        )
        return Response({'ticket': ticket.token, 'run_id': run.id}, status=201)


_RUN_STATUSES = {key for key, _ in RUN_STATUS_CHOICES}
# Nombre max de lignes de journal conservées par test — un parcours déplié
# (boucles comprises) peut compter des centaines d'étapes ; le détail complet
# n'apporte rien de plus à l'assistant qu'un résumé des échecs et un total.
MAX_RUN_LOG_LINES = 500


def _clean_run_log(raw):
    """Valide le journal envoyé par le frontend en fin d'exécution. Filtré
    silencieusement plutôt que rejeté : un client imparfait ne doit pas
    empêcher de conserver au moins le résultat global (`status`).
    """
    if not isinstance(raw, list):
        return []
    lines = []
    for entry in raw[:MAX_RUN_LOG_LINES]:
        if not isinstance(entry, dict):
            continue
        index, label, state = entry.get('index'), entry.get('label'), entry.get('state')
        if not isinstance(index, int) or not isinstance(label, str) or state not in ('done', 'failed'):
            continue
        line = {'index': index, 'label': label[:300], 'state': state}
        note = entry.get('note')
        if isinstance(note, str) and note:
            line['note'] = note[:500]
        lines.append(line)
    return lines


class RunResultView(APIView):
    """
    POST /api/robots/<id>/runs/<run_id>/result/ — consigne le résultat d'une
    exécution terminée (réussie, échouée, arrêtée par la personne, ou en erreur).

    Appelé par le frontend, jamais par `engine/` : `engine/` ne détient aucun
    droit d'écriture en base (propriété posée au Lot 2) et ne pourrait pas
    s'authentifier ici — c'est le frontend, qui porte le vrai jeton Keycloak de
    la personne, qui rapporte l'issue une fois la session WebSocket terminée.
    Sans ce point d'entrée, un test ne laissait aucune trace consultable après
    la fermeture de l'onglet, et l'assistant de modification ne pouvait jamais
    savoir si le parcours avait déjà été essayé.
    """

    def post(self, request, pk, run_id):
        run = get_object_or_404(RobotRun, pk=run_id, robot_id=pk)
        if run.owner_email != request.user.email:
            raise PermissionDenied("Cette exécution ne vous appartient pas.")

        status = request.data.get('status')
        if status not in _RUN_STATUSES or status == 'running':
            return Response({'detail': f"Statut de résultat invalide : « {status} »."}, status=400)

        # Un résultat consigné est définitif : il sert de « dernier test » à
        # l'éditeur et à l'assistant, il ne se réécrit pas après coup.
        if run.status != 'running':
            return Response(
                {'detail': 'Le résultat de cette exécution est déjà consigné.'}, status=409,
            )

        run.status = status
        run.log = _clean_run_log(request.data.get('log'))
        run.error_message = (request.data.get('message') or '').strip()[:2000]
        run.finished_at = timezone.now()
        run.save(update_fields=['status', 'log', 'error_message', 'finished_at'])
        return Response({'ok': True})


def _engine_key_ok(request) -> bool:
    """Secret partagé de `engine/` (header X-Engine-Key), comparé à temps
    constant. Une clé non configurée côté serveur ferme tout : « vide == vide »
    n'est jamais une clé valide. Comparaison en octets : `compare_digest` lève
    TypeError sur une chaîne non ASCII, ce qui ferait une erreur 500."""
    expected = settings.ENGINE_INTERNAL_KEY
    if not expected:
        return False
    key = request.headers.get('X-Engine-Key', '')
    return hmac.compare_digest(key.encode(), expected.encode())


class VerifyTicketView(APIView):
    """
    POST /api/internal/verify-ticket/ — appelé par `engine/`, jamais par un
    navigateur : authentifié par secret partagé (header X-Engine-Key), même
    famille de pattern que X-Setup-Key/CatalogSyncView de lab-admin. Consomme le
    ticket (usage unique) et renvoie ce qu'il faut à `engine/` pour démarrer.

    Body : {token: str}
    """

    authentication_classes = []
    permission_classes = [AllowAny]

    def post(self, request):
        if not _engine_key_ok(request):
            return Response({'detail': 'Clé invalide.'}, status=403)

        token = (request.data.get('token') or '').strip()
        try:
            ticket = EngineTicket.objects.select_related('robot').get(token=token)
        except EngineTicket.DoesNotExist:
            return Response({'detail': 'Ticket inconnu.'}, status=404)

        if not ticket.is_valid():
            return Response({'detail': 'Ticket expiré ou déjà utilisé.'}, status=410)

        # Consommation atomique : deux vérifications simultanées du même ticket ont pu
        # le lire toutes deux encore valide ; une seule le consomme, l'autre est refusée.
        consomme = EngineTicket.objects.filter(
            pk=ticket.pk, consumed_at__isnull=True,
        ).update(consumed_at=timezone.now())
        if not consomme:
            return Response({'detail': 'Ticket expiré ou déjà utilisé.'}, status=410)
        return Response({
            'robot_id': ticket.robot_id,
            'start_url': ticket.robot.start_url,
            'mode': ticket.mode,
            'run_id': ticket.run_id,
            # Désigne l'enregistrement dans les demandes à l'IA (`AIStepView`).
            'record_id': ticket.pk if ticket.mode == 'record' else None,
            # Le parcours n'est envoyé que pour une exécution : une session
            # d'enregistrement n'a aucune raison de le connaître.
            'steps': ticket.robot.steps if ticket.mode == 'run' else [],
            'variables': ticket.robot.variables if ticket.mode == 'run' else {},
            'max_ai_iterations': MAX_ITERATIONS,
        })


def _session_en_cours(request, recording=False):
    """Exécution (`run_id`) ou enregistrement (`record_id`) désigné par `engine/`, s'il est
    encore ouvert et si l'on sait qui paie. Rend `(session, None)` ou `(None, réponse)`."""
    champ = 'record_id' if recording else 'run_id'
    ref = request.data.get(champ)
    if isinstance(ref, bool) or not re.fullmatch(r'[0-9]{1,18}', str(ref)):
        return None, Response({'detail': f'{champ} invalide.'}, status=400)
    # Une exécution ou un enregistrement terminé ne pilote plus rien : sans ce
    # contrôle, quiconque détient la clé du moteur pouvait faire facturer l'IA
    # de n'importe quel utilisateur en citant une ancienne session.
    if recording:
        session = get_object_or_404(EngineTicket, pk=int(ref))
        if not session.recording_open():
            return None, Response({'detail': 'Cet enregistrement est terminé.'}, status=409)
    else:
        session = get_object_or_404(RobotRun, pk=int(ref))
        if session.status != 'running':
            return None, Response({'detail': 'Cette exécution est terminée.'}, status=409)
    if not session.owner_sub:
        return None, ai_error_response(lab_ai.LabAIError('not_ready'))
    return session, None


class AIStepView(APIView):
    """
    POST /api/internal/ai-step/ — appelé par `engine/` pendant une étape
    « tâche IA », ou d'une demande faite pendant un enregistrement : reçoit l'état de
    la page, renvoie l'action suivante.

    Authentifié par secret partagé (X-Engine-Key), comme verify-ticket. C'est
    Django qui appelle l'IA du lab, au nom du **propriétaire du run**
    (`on_behalf_of` = `RobotRun.owner_sub`, mémorisé au lancement) : `engine/` ne
    choisit ni l'utilisateur ni le compte qui paie, et ne voit aucune clé.

    Ordre des contrôles : clé du moteur, run existant, **run encore `running`
    (409, avant tout appel à l'IA)**, `sub` mémorisé, corps. Un run antérieur à la
    migration 0009 n'a pas de `sub` : réponse `ai_not_ready` (409), la même que
    pour une IA non activée — relancer le robot suffit.

    Pendant un enregistrement, `record_id` (ticket consommé depuis moins de
    `RECORDING_AI_SECONDS`) remplace `run_id` : mêmes contrôles, payé par la personne
    qui enregistre, avec deux outils de plus (`ai_pilot.RECORD_TOOLS`).

    Body : {run_id | record_id, objective, expected_result, page, history, earlier?}
    Erreurs de l'IA : `LabAIError.as_dict()` (I3 v7) — `{"code": "ai_<code>", "detail",
    "manage_url"?, "manage_label"?, "state"?}`, relayé tel quel par `engine/`.
    """

    authentication_classes = []
    permission_classes = [AllowAny]

    def post(self, request):
        if not _engine_key_ok(request):
            return Response({'detail': 'Clé invalide.'}, status=403)

        recording = 'record_id' in request.data
        session, refus = _session_en_cours(request, recording)
        if refus:
            return refus

        objective = (request.data.get('objective') or '').strip()
        if not objective:
            return Response({'detail': 'Objectif manquant.'}, status=400)

        page = request.data.get('page')
        if not isinstance(page, dict):
            return Response({'detail': 'État de page manquant.'}, status=400)

        try:
            action = next_action(
                objective,
                (request.data.get('expected_result') or '').strip(),
                page,
                request.data.get('history') or [],
                on_behalf_of=session.owner_sub,
                recording=recording,
                earlier=request.data.get('earlier') if recording else None,
            )
        except lab_ai.LabAIError as exc:
            return ai_error_response(exc)
        except PilotError as exc:
            # Réponse lisible mais action inexécutable : même code que du JSON
            # non conforme, avec la raison (phrase de l'app) pour le journal du run.
            return ai_error_response(lab_ai.LabAIError('bad_response'), detail=str(exc))

        return Response(action)


class WriteFileView(APIView):
    """
    POST /api/internal/write-file/ — appelé par `engine/` pour une étape `write_file` :
    rend le contenu du fichier, que `engine/` écrit. Mêmes contrôles qu'`AIStepView`
    (clé du moteur, exécution encore en cours, payé par la personne qui l'a lancée).

    Body : {run_id, instruction, format, page: {title, url, text}, data?, previous?}
    Réponse : {columns, rows} pour un CSV, {content} sinon. Erreurs de l'IA : comme
    `AIStepView`.
    """

    authentication_classes = []
    permission_classes = [AllowAny]

    def post(self, request):
        if not _engine_key_ok(request):
            return Response({'detail': 'Clé invalide.'}, status=403)
        run, refus = _session_en_cours(request)
        if refus:
            return refus

        body = request.data
        instruction, file_format = body.get('instruction'), body.get('format')
        page, data, previous = body.get('page'), body.get('data') or {}, body.get('previous') or ''
        if (not isinstance(instruction, str) or not instruction.strip()
                or not isinstance(file_format, str) or file_format not in FILE_FORMATS
                or not isinstance(page, dict) or not isinstance(data, dict)
                or not isinstance(previous, str)):
            return Response({'detail': 'Demande de fichier invalide.'}, status=400)

        try:
            return Response(ai_writer.write(
                instruction, file_format, page, data, previous, on_behalf_of=run.owner_sub))
        except lab_ai.LabAIError as exc:
            return ai_error_response(exc)
        except ai_writer.WriteError as exc:
            return ai_error_response(lab_ai.LabAIError('bad_response'), detail=str(exc))


class RunDownloadListView(APIView):
    """GET /api/runs/<run_id>/downloads/ — fichiers encore disponibles pour ce run."""

    def get(self, request, run_id):
        run = get_object_or_404(RobotRun, pk=run_id)
        if run.owner_email != request.user.email:
            raise PermissionDenied("Cette exécution ne vous appartient pas.")
        return Response(list_downloads(run.id))


class RunDownloadView(APIView):
    """
    GET /api/runs/<run_id>/downloads/<name>/ — sert un fichier téléchargé par le
    robot **puis le supprime du serveur**. C'est le comportement attendu : le
    serveur n'est qu'un relais, le fichier finit chez l'utilisateur et nulle part
    ailleurs.

    Le nom vient d'un site tiers via le robot : la résolution passe par
    `downloads.resolve_download()`, qui refuse tout chemin sortant du run.
    """

    def get(self, request, run_id, name):
        run = get_object_or_404(RobotRun, pk=run_id)
        if run.owner_email != request.user.email:
            raise PermissionDenied("Cette exécution ne vous appartient pas.")

        path = resolve_download(run.id, name)
        if path is None:
            raise NotFound('Fichier introuvable (ou déjà récupéré).')

        payload = path.read_bytes()
        response = HttpResponse(payload, content_type='application/octet-stream')
        # Le nom vient d'un site tiers : guillemets, `;` ou caractères non ASCII
        # sont échappés ou encodés (RFC 6266) au lieu d'être recopiés dans l'en-tête.
        response['Content-Disposition'] = content_disposition_header(True, path.name)
        response['Content-Length'] = str(len(payload))
        # Suppression seulement une fois la réponse prête : un échec de lecture
        # ou d'en-tête ne doit pas faire disparaître le fichier sans que
        # personne ne l'ait eu.
        path.unlink(missing_ok=True)
        return response


class StepSchemaView(APIView):
    """GET /api/step-schema/ — vocabulaire d'étapes pour l'éditeur manuel.

    Sert la même source de vérité que le validateur et les prompts (`steps.py`),
    pour que le frontend n'ait pas à tenir sa propre copie de la liste des champs.
    """

    def get(self, request):
        return Response(schema_payload())


# Bornes de l'historique de conversation renvoyé par le frontend. Il est
# reconstruit à chaque appel côté client (rien n'est stocké en base), donc il
# faut le borner ici : c'est une entrée utilisateur comme une autre, et elle
# part dans un prompt facturé à la personne.
MAX_HISTORY_TURNS = 20
MAX_HISTORY_CHARS = 4000


def _clean_history(raw):
    """Valide l'historique de conversation. Silencieusement tronqué, pas rejeté :
    un historique trop long est un détail d'affichage, pas une erreur de l'usager.
    """
    if not isinstance(raw, list):
        return []
    turns = []
    for item in raw[-MAX_HISTORY_TURNS:]:
        if not isinstance(item, dict):
            continue
        role = item.get('role')
        content = item.get('content')
        if role not in ('user', 'assistant') or not isinstance(content, str):
            continue
        content = content.strip()
        if content:
            turns.append({'role': role, 'content': content[:MAX_HISTORY_CHARS]})
    return turns


# Tours d'élargissement de contexte HTML autorisés au-delà de l'appel initial
# (cf. AssistantView._build_message / `need_more_context`). Borné : chaque tour
# est un appel LLM complet, facturé à la personne — 2 suffisent largement pour
# remonter du plus étroit (l'élément) au plus large capturé (un container
# nommé ou le corps de page), au-delà duquel il n'y a de toute façon plus rien
# à montrer.
MAX_CONTEXT_ROUNDS = 2


def _has_more_context(steps, shown_levels, index):
    """L'étape `index` (1-based) a-t-elle un niveau de contexte HTML au-delà
    de celui déjà montré ? Filtre les demandes d'élargissement de l'IA portant
    sur un index hors parcours ou déjà à son niveau maximal — sans ce filtre,
    une IA qui ignore `context_available` ferait tourner la boucle jusqu'à
    `MAX_CONTEXT_ROUNDS` pour rien.
    """
    if not (1 <= index <= len(steps or [])):
        return False
    step = steps[index - 1]
    if not isinstance(step, dict):
        return False
    context = step.get('context') or []
    return shown_levels.get(index, 0) < len(context) - 1


class AssistantView(APIView):
    """
    POST /api/robots/<id>/assistant/ — demande à l'IA une modification du parcours.

    Body : {instruction: str, history: [...]} — un `provider` envoyé par un ancien
    frontend est ignoré. Payé par la personne (`user_token` = son jeton).
    Renvoie une *proposition* ({steps, variables, explanation, warnings}) — rien
    n'est enregistré ici. L'utilisateur relit puis applique via le PATCH
    habituel : aucun contenu généré n'est appliqué sans validation humaine, et
    rien de ce que l'IA renvoie n'échappe au validateur d'étapes.
    """

    def _build_message(self, robot, instruction, shown_levels):
        # Le parcours (contexte HTML compris) est renvoyé en entier à chaque
        # tour, et fait foi : la personne peut l'avoir modifié à la main dans
        # l'éditeur entre deux messages. Ne jamais se fier à une version vue
        # plus haut dans la conversation.
        summary = last_run_summary(robot.last_run_of(robot.owner_email))
        return (
            f'Robot : {robot.name}\n'
            f'Description : {robot.description or "(aucune)"}\n'
            f'URL de départ : {robot.start_url}\n\n'
            f'Parcours actuel (état réel en base, fait foi) :\n'
            f'{json.dumps(steps_for_prompt(robot.steps, shown_levels), ensure_ascii=False, indent=1)}\n\n'
            f'Variables actuelles :\n{json.dumps(robot.variables, ensure_ascii=False, indent=1)}\n\n'
            f'{summary or "Dernier test : aucune exécution conservée pour ce robot."}\n\n'
            f'Demande de la personne :\n{instruction}'
        )

    def post(self, request, pk):
        robot = get_editable_robot(request.user, pk)

        instruction = (request.data.get('instruction') or '').strip()
        if not instruction:
            return Response({'detail': 'Instruction vide.'}, status=400)

        history = _clean_history(request.data.get('history'))
        shown_levels = {}
        message = self._build_message(robot, instruction, shown_levels)

        try:
            result = None
            for round_index in range(MAX_CONTEXT_ROUNDS + 1):
                result = complete_json(
                    prompts.SYSTEM, message, prompts.RESPONSE_SCHEMA, history=history,
                    user_token=request.auth,
                )
                requested = [
                    i for i in (result.get('need_more_context') or [])
                    if isinstance(i, int) and _has_more_context(robot.steps, shown_levels, i)
                ]
                if not requested or round_index == MAX_CONTEXT_ROUNDS:
                    break
                # Ce tour n'est qu'une étape intermédiaire, jamais montrée à la
                # personne : il entre dans l'historique pour que le tour
                # suivant garde le fil, avec un contexte élargi pour les
                # étapes demandées.
                history = history + [
                    {'role': 'user', 'content': message},
                    {'role': 'assistant', 'content': json.dumps(result, ensure_ascii=False)},
                ]
                for i in requested:
                    shown_levels[i] = shown_levels.get(i, 0) + 1
                message = self._build_message(robot, instruction, shown_levels)
        except lab_ai.LabAIError as exc:
            return ai_error_response(exc)

        try:
            steps = validate_steps(result.get('steps'))
        except StepError as exc:
            return Response(
                {'detail': f'La proposition de l\'IA est invalide : {exc}'}, status=502,
            )

        # Un sélecteur inédit ne peut pas venir d'une observation : le modèle ne
        # voit jamais la page en direct (seulement le contexte HTML capturé à
        # l'enregistrement, cf. ci-dessus). La proposition entière est refusée
        # plutôt que de laisser relire un sélecteur inventé à quelqu'un qui, par
        # hypothèse, ne sait pas lire du code — la relecture humaine ne peut pas
        # jouer son rôle de garde-fou sur ce champ-là. L'assistant garde toute
        # latitude sur ce qui ne dépend pas du DOM : boucles, variables, tâches
        # IA, navigations.
        invented = invented_selectors(robot.steps, steps)
        if invented:
            details = ' ; '.join(f'étape {i} → {sel}' for i, sel in invented)
            return Response({'detail': (
                "L'assistant a inventé des sélecteurs, ce qu'il ne peut pas faire de "
                'façon fiable : il ne connaît que les éléments déjà enregistrés dans le '
                f'parcours ({details}). Reformulez la demande en vous appuyant sur les '
                'étapes existantes, ou réenregistrez le parcours pour capturer le '
                'nouvel élément.'
            )}, status=502)

        # L'IA ne reçoit et ne renvoie jamais `context` (absent de son schéma de
        # réponse) : sans ce rattachement, accepter la proposition effacerait le
        # contexte HTML capturé sur toute étape, y compris celles non touchées.
        steps = restore_context(robot.steps, steps)

        variables = result.get('variables')
        if not isinstance(variables, dict):
            variables = {}

        return Response({
            'steps': steps,
            'variables': variables,
            'explanation': (result.get('explanation') or '').strip(),
            # Signalés avant l'acceptation : une boucle proposée sans valeur ne
            # ferait rien du tout une fois enregistrée.
            'warnings': loop_issues(steps, variables),
        })
