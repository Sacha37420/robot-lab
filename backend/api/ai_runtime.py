"""`/api/ai-runtime/` — où en est le modèle d'IA de la personne connectée, et le démarrer.

GET : relais de `GET /api/ai/<app>/runtime` d'oauth-hub (lecture seule : ne réveille pas le GPU,
ne coûte rien), réduit au service `chat`. Toujours 200 : un état illisible n'est pas une erreur.

    {"provider", "state", "phase", "since", "error", "error_code", "refreshing", "now"}

`state` : `stopped`, `pending`, `starting`, `ready`, `running`, `crashed`, `unknown`, ou null (pas
encore de relevé si `refreshing`, sinon `error_code` dit pourquoi). `now` : heure du serveur, celle
du poste peut être décalée.

POST : démarre le modèle s'il est éteint, par une requête d'un seul mot. 204 sans attendre : un
démarrage dure 3 à 4 minutes, l'écran le suit par GET et répète POST tant qu'il attend. Paie le GPU
de la personne : seulement sur un geste d'elle.
"""
import logging
from datetime import timedelta

import requests
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from rest_framework.decorators import api_view
from rest_framework.response import Response

from . import lab_ai
from .ai_errors import ai_error_response

log = logging.getLogger(__name__)
SERVICE = 'chat'
_KEYS = ('state', 'phase', 'since', 'error')
_WAKE_TIMEOUT_S = 5
# oauth-hub rend le dernier relevé en en lançant un autre : après une pause, il peut dater d'hier.
_STALE = timedelta(seconds=60)


def _text(value):
    return value if isinstance(value, str) else None


def _body(error_code=None, service=None, refreshing=False, provider=None):
    service = service if isinstance(service, dict) else {}
    return {**{k: _text(service.get(k)) for k in _KEYS}, 'error_code': _text(error_code),
            'refreshing': refreshing is True, 'provider': _text(provider),
            'now': timezone.now().isoformat()}


def _is_stale(checked_at) -> bool:
    try:
        when = parse_datetime(checked_at)
        return when is None or timezone.now() - when > _STALE
    except (TypeError, ValueError):
        return True


def read(user_token) -> dict:
    try:
        resp = requests.get(f'{lab_ai._hub_url()}/api/ai/{lab_ai._app()}/runtime',
                            headers={'Authorization': f'Bearer {user_token}'},
                            timeout=lab_ai._HUB_TIMEOUT_S, allow_redirects=False)
        data = resp.json()
    except (requests.RequestException, ValueError) as exc:
        log.warning('État du modèle illisible (%s).', type(exc).__name__)
        return _body('unavailable')
    if not isinstance(data, dict):
        return _body('unavailable')
    if resp.status_code != 200:
        return _body(data.get('code') if resp.status_code == 409 else 'unavailable')
    services, refreshing = data.get('services'), data.get('refreshing')
    if refreshing is True and _is_stale(data.get('checked_at')):
        services = None
    return _body(data.get('error_code') if services is not None or refreshing is not True else None,
                 services.get(SERVICE) if isinstance(services, dict) else None,
                 refreshing, data.get('provider'))


def wake(user_token) -> None:
    """Lève `LabAIError` si l'IA n'est pas activée ou si le budget est atteint."""
    key = lab_ai._fetch_key(user_token, None)
    base = key['endpoints'].get(SERVICE)
    if not isinstance(base, str) or not base:
        raise lab_ai.LabAIError('not_ready', 'outdated')
    if base.startswith(lab_ai._hub_url()):
        return   # Mistral, Albert : relayés par oauth-hub, rien à démarrer
    try:
        requests.post(f"{base.rstrip('/')}/v1/chat/completions",
                      headers={'Modal-Key': key['key_id'], 'Modal-Secret': key['key_secret']},
                      json={'messages': [{'role': 'user', 'content': 'ok'}], 'max_tokens': 1},
                      timeout=_WAKE_TIMEOUT_S, allow_redirects=False)
    except requests.RequestException as exc:
        # Délai dépassé : attendu, le conteneur démarre. L'écran lit la suite par GET.
        log.info('Démarrage du modèle demandé (%s).', type(exc).__name__)


@api_view(['GET', 'POST'])
def runtime_view(request):
    if request.method == 'POST':
        try:
            wake(request.auth)
        except lab_ai.LabAIError as exc:
            return ai_error_response(exc)
        return Response(status=204)
    response = Response(read(request.auth))
    response['Cache-Control'] = 'no-store'
    return response
