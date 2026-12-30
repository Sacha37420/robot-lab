from django.urls import include, path
from rest_framework.routers import DefaultRouter

from . import lab_ai
from .ai_runtime import runtime_view
from .results import RunFileContentView, RunFileView, RunKeepFileView, RunListView
from .views import (
    AIStepView, AssistantView, DuplicateRobotView, MeView, RecordingTicketView,
    RobotSharingView, RobotShareView, RobotViewSet, RunDownloadListView, RunDownloadView,
    RunResultView, RunTicketView, StepSchemaView, VerifyTicketView, WriteFileView,
)

router = DefaultRouter()
router.register('robots', RobotViewSet, basename='robot')

urlpatterns = [
    # `ai-config/<provider>/` (saisie d'une clé Claude/Mistral) retirée par le
    # chantier « modal-ia » : l'IA passe par oauth-hub, plus aucune clé ici.
    # État de l'IA de l'app pour la personne connectée (I3 v7) : bandeau du frontend.
    path('ai-status/', lab_ai.status_view),
    # Où en est le modèle (éteint, en démarrage, prêt), et le démarrer.
    path('ai-runtime/', runtime_view),
    # Vocabulaire d'étapes pour l'éditeur manuel — cf. steps.schema_payload().
    path('step-schema/', StepSchemaView.as_view()),
    path('me/', MeView.as_view()),
    path('robots/<int:pk>/sharing/', RobotSharingView.as_view()),
    path('robots/<int:pk>/sharing/<int:share_id>/', RobotShareView.as_view()),
    path('robots/<int:pk>/duplicate/', DuplicateRobotView.as_view()),
    path('robots/<int:pk>/recording-ticket/', RecordingTicketView.as_view()),
    path('robots/<int:pk>/run-ticket/', RunTicketView.as_view()),
    path('robots/<int:pk>/runs/<int:run_id>/result/', RunResultView.as_view()),
    path('robots/<int:pk>/assistant/', AssistantView.as_view()),
    path('runs/', RunListView.as_view()),
    path('runs/<int:run_id>/files/', RunKeepFileView.as_view()),
    path('run-files/<int:file_id>/', RunFileView.as_view()),
    path('run-files/<int:file_id>/content/', RunFileContentView.as_view()),
    path('runs/<int:run_id>/downloads/', RunDownloadListView.as_view()),
    # <path:> et non <str:> : un nom de fichier venu d'un site tiers peut
    # contenir n'importe quoi. Le contrôle de périmètre est fait par
    # downloads.resolve_download(), pas par le routeur.
    path('runs/<int:run_id>/downloads/<path:name>/', RunDownloadView.as_view()),
    path('internal/verify-ticket/', VerifyTicketView.as_view()),
    path('internal/ai-step/', AIStepView.as_view()),
    path('internal/write-file/', WriteFileView.as_view()),
    path('', include(router.urls)),
]
