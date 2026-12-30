"""Résultats des exécutions : ce que chacun a lancé, et les fichiers que les robots en ont rapportés.

Un fichier passe par le volume de l'app (`api/downloads.py`, écrit par `engine/`) puis est rangé
dans l'espace `storage` personnel de **la personne qui a lancé le robot** — jamais du
propriétaire d'un robot partagé — sous `robot-lab/<robot>/<date>/`. C'est son navigateur qui le
demande, fichier par fichier : `engine/` n'a ni jeton ni accès à la base. Un fichier dont la page
a été fermée trop tôt attend dans le volume (`pending`), et la page « Résultats » le range.

Chaque route est bornée aux exécutions de l'appelant ; celles d'autrui répondent 404.
"""
import mimetypes
from zoneinfo import ZoneInfo

from django.conf import settings
from django.http import StreamingHttpResponse
from django.shortcuts import get_object_or_404
from django.utils import timezone
from django.utils.http import content_disposition_header
from django.utils.text import slugify
from rest_framework import serializers
from rest_framework.exceptions import NotFound
from rest_framework.response import Response
from rest_framework.views import APIView

from . import storage_client
from .downloads import list_downloads, resolve_download
from .models import RobotRun, RunFile

PAGE_SIZE = 20
PARIS = ZoneInfo('Europe/Paris')


class RunFileSerializer(serializers.ModelSerializer):
    class Meta:
        model = RunFile
        fields = ['id', 'name', 'path', 'size', 'origin', 'created_at']


class RunSerializer(serializers.ModelSerializer):
    robot_name = serializers.CharField(source='robot.name')
    status_display = serializers.CharField(source='get_status_display')
    files = RunFileSerializer(many=True)
    # Rapportés par le robot, pas encore rangés dans Storage.
    pending = serializers.SerializerMethodField()

    class Meta:
        model = RobotRun
        fields = ['id', 'robot_id', 'robot_name', 'status', 'status_display', 'error_message',
                  'created_at', 'finished_at', 'files', 'pending']

    def get_pending(self, run):
        return list_downloads(run.id)


def storage_folder(run) -> str:
    """Dossier lisible, propre à cette exécution."""
    robot = slugify(run.robot.name)[:60] or 'robot'
    lance = timezone.localtime(run.created_at, PARIS)
    return f'robot-lab/{robot}/{lance:%Y-%m-%d_%Hh%M}-{run.id}'


def _my_run(request, run_id):
    return get_object_or_404(
        RobotRun.objects.select_related('robot'), pk=run_id, owner_email=request.user.email)


def _my_file(request, file_id):
    return get_object_or_404(RunFile, pk=file_id, run__owner_email=request.user.email)


class RunListView(APIView):
    """GET /api/runs/?before=<id> — mes exécutions, les plus récentes d'abord."""

    def get(self, request):
        runs = (RobotRun.objects.filter(owner_email=request.user.email)
                .select_related('robot').prefetch_related('files').order_by('-id'))
        before = request.query_params.get('before', '')
        if before.isascii() and before.isdigit() and len(before) <= 18:
            runs = runs.filter(pk__lt=int(before))
        page = list(runs[:PAGE_SIZE + 1])
        return Response({
            'runs': RunSerializer(page[:PAGE_SIZE], many=True).data,
            'more': len(page) > PAGE_SIZE,
        })


class RunKeepFileView(APIView):
    """
    POST /api/runs/<run_id>/files/ {name, origin?} — range dans Storage un fichier que le robot
    vient de rapporter, puis le retire du volume. Rejouable : déjà rangé, il est rendu tel quel
    (`engine/` ne donne jamais deux fois le même nom dans une exécution).

    Refus de Storage : `{code, detail}` ; le fichier reste dans le volume, téléchargeable par
    `/runs/<id>/downloads/<name>/`.
    """

    def post(self, request, run_id):
        run = _my_run(request, run_id)
        name = request.data.get('name')
        if not isinstance(name, str) or not name or '\x00' in name:
            return Response({'detail': 'Nom de fichier manquant.'}, status=400)
        origin = request.data.get('origin')
        if not isinstance(origin, str) or origin not in dict(RunFile.ORIGIN_CHOICES):
            origin = ''

        source = resolve_download(run.id, name)
        kept = run.files.filter(name=source.name if source else name).first()
        if kept is None:
            if source is None:
                raise NotFound('Fichier introuvable (ou déjà récupéré).')
            try:
                kept = self._keep(request, run, source, origin)
            except storage_client.StorageError as exc:
                return Response(exc.as_dict(), status=exc.status)
        if source is not None:
            source.unlink(missing_ok=True)
        return Response(RunFileSerializer(kept).data, status=201)

    @staticmethod
    def _keep(request, run, source, origin):
        size = source.stat().st_size
        if size > settings.ROBOT_FILE_MAX_BYTES:
            raise storage_client.StorageError('too_big')
        path = f'{storage_folder(run)}/{source.name}'
        content_type = mimetypes.guess_type(source.name)[0] or 'application/octet-stream'
        with source.open('rb') as handle:
            storage_client.upload(request.auth, request.user.username, path, handle, content_type)
        kept, _ = RunFile.objects.get_or_create(
            run=run, name=source.name, defaults={'path': path, 'size': size, 'origin': origin})
        return kept


class RunFileView(APIView):
    """DELETE /api/run-files/<id>/ — supprime le fichier, dans Storage aussi."""

    def delete(self, request, file_id):
        kept = _my_file(request, file_id)
        try:
            storage_client.delete(request.auth, request.user.username, kept.path)
        except storage_client.StorageError as exc:
            return Response(exc.as_dict(), status=exc.status)
        kept.delete()
        return Response(status=204)


class RunFileContentView(APIView):
    """GET /api/run-files/<id>/content/ — le fichier, relu dans Storage."""

    def get(self, request, file_id):
        kept = _my_file(request, file_id)
        try:
            chunks, length = storage_client.download(request.auth, request.user.username, kept.path)
        except storage_client.StorageError as exc:
            return Response(exc.as_dict(), status=exc.status)
        # Contenu venu d'un site tiers : jamais affiché par le navigateur sur cette origine.
        response = StreamingHttpResponse(chunks, content_type='application/octet-stream')
        response['Content-Disposition'] = content_disposition_header(True, kept.name)
        response['X-Content-Type-Options'] = 'nosniff'
        if length:
            response['Content-Length'] = length
        return response
