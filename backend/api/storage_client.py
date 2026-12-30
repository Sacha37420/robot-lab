"""Fichiers rapportés par les robots, dans `storage` : espace personnel de la personne, avec
SON jeton (même variante que `bilan-thermique`). `storage` décide donc de ses droits ; il lui
faut seulement `robot-lab` dans sa liste `KEYCLOAK_TRUSTED_CLIENTS`.

Le jeton ne sert qu'au temps de la requête : jamais en base, jamais au journal. Les messages
sont fixes (le texte d'une exception `requests` porte l'URL demandée).
"""
import re
from urllib.parse import quote

import requests
from django.conf import settings

CONNECT_TIMEOUT_S = 5
READ_TIMEOUT_S = 60
CHUNK = 64 * 1024


class StorageError(Exception):
    """`code` : `storage_down`, `storage_refused`, `too_big` ou `gone`."""

    MESSAGES = {
        'storage_down': "Storage ne répond pas pour l'instant.",
        'storage_refused': "Storage a refusé cette opération pour votre compte.",
        'too_big': 'Ce fichier est trop gros pour Storage.',
        'gone': "Ce fichier n'est plus dans votre espace Storage.",
    }
    STATUS = {'storage_down': 502, 'storage_refused': 502, 'too_big': 413, 'gone': 404}

    def __init__(self, code):
        self.code = code
        super().__init__(self.MESSAGES[code])

    def as_dict(self):
        return {'code': self.code, 'detail': str(self)}

    @property
    def status(self):
        return self.STATUS[self.code]


def _call(method, token, path, **kwargs):
    try:
        r = requests.request(
            method, f"{settings.STORAGE_API_URL.rstrip('/')}/api/files/{path}",
            headers={'Authorization': f'Bearer {token}'},
            timeout=(CONNECT_TIMEOUT_S, READ_TIMEOUT_S), allow_redirects=False, **kwargs,
        )
    except requests.RequestException:
        raise StorageError('storage_down') from None
    if r.status_code == 404:
        raise StorageError('gone')
    if r.status_code >= 500:
        raise StorageError('storage_down')
    if r.status_code >= 300:
        raise StorageError('storage_refused')
    return r


def _content(username, path):
    return f"{quote(username, safe='')}/content/{quote(path)}"


def upload(token, username, path, source, content_type):
    """`source` : fichier ouvert en binaire. Même chemin ⇒ même fichier, remplacé."""
    # Nom de partie sans accent : le vrai nom est dans `relative_path`.
    part = re.sub(r'[^A-Za-z0-9._-]+', '_', path.rsplit('/', 1)[-1])[-100:] or 'fichier'
    try:
        _call('POST', token, f"{quote(username, safe='')}/",
              data={'relative_path': path}, files={'file': (part, source, content_type)})
    except StorageError as exc:
        # Un 404 au dépôt ne parle pas d'un fichier disparu.
        raise StorageError('storage_refused') if exc.code == 'gone' else exc


def download(token, username, path):
    """Morceaux du fichier, et sa taille annoncée (ou `None`)."""
    r = _call('GET', token, _content(username, path), stream=True)
    return r.iter_content(CHUNK), r.headers.get('Content-Length')


def delete(token, username, path):
    """Un fichier déjà absent est un fichier supprimé."""
    try:
        _call('DELETE', token, _content(username, path))
    except StorageError as exc:
        if exc.code != 'gone':
            raise
