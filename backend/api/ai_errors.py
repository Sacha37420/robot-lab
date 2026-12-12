"""Réponse uniforme d'une vue quand l'IA du lab échoue — chantier « modal-ia » (I3 v7).

Le corps est **toujours** `LabAIError.as_dict()` (`code` `ai_<code>`, `detail`, et
selon le cas `manage_url`, `manage_label`, `state`), avec le statut HTTP de
l'erreur. Rien n'est recalculé ici : libellé et lien viennent de `lab_ai.py`.

Seule latitude : remplacer `detail` par une phrase de l'app (jamais un texte
d'exception tiers) — cas de l'action du pilote inexécutable (`PilotError`).
"""
from rest_framework.response import Response

from .lab_ai import LabAIError


def ai_error_body(exc: LabAIError, detail: str | None = None) -> dict:
    body = exc.as_dict()
    if detail:
        body['detail'] = detail
    return body


def ai_error_response(exc: LabAIError, detail: str | None = None) -> Response:
    return Response(ai_error_body(exc, detail), status=exc.status)
