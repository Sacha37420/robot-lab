"""Outillage commun des tests : vrais jetons RS256 signés par une clé locale.

Seul le TÉLÉCHARGEMENT du JWKS de Keycloak est remplacé. Tout le reste de
`KeycloakJWTAuthentication` (signature, expiration, azp, groupes, email)
s'exécute réellement — c'est le Verrou 2 de CLAUDE.md.

IA du lab (chantier « modal-ia ») : `FauxReseau` remplace `requests.post` du client
commun `api.lab_ai` — faux Keycloak (compte de service), faux oauth-hub (clé),
faux Modal. Le client lui-même s'exécute réellement.
"""
import json
import shutil
import tempfile
import time
from unittest import mock

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from django.test import TestCase, override_settings
from rest_framework.test import APIClient

from api import lab_ai
from api.authentication import KeycloakJWTAuthentication

CLIENT_ID = 'robot-lab'
GROUPE = 'developers'
CLE_MOTEUR = 'cle-moteur-de-test-0123456789abcdef'

CLE_RSA = rsa.generate_private_key(public_exponent=65537, key_size=2048)
AUTRE_CLE_RSA = rsa.generate_private_key(public_exponent=65537, key_size=2048)


class JwksLocal:
    class _Cle:
        key = CLE_RSA.public_key()

    def get_signing_key_from_jwt(self, token):
        return self._Cle()


_ABSENT = object()


def jeton(uid='alice', groups=(GROUPE,), azp=CLIENT_ID, email=_ABSENT, duree=300, cle=CLE_RSA):
    claims = {'sub': f'sub-{uid}', 'preferred_username': uid, 'azp': azp,
              'exp': int(time.time()) + duree}
    if groups is not None:
        claims['groups'] = list(groups)
    if email is _ABSENT:
        email = f'{uid}@ssolab.local'
    if email is not None:
        claims['email'] = email
    return jwt.encode(claims, cle, algorithm='RS256')


def client(uid='alice', **kw):
    """Client portant un vrai jeton : passe par la classe d'authentification réelle."""
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f'Bearer {jeton(uid, **kw)}')
    return c


def moteur(cle=CLE_MOTEUR):
    """Client du service `engine/` : secret partagé, aucun jeton."""
    c = APIClient()
    if cle is not None:
        c.credentials(HTTP_X_ENGINE_KEY=cle)
    return c


# ── IA du lab : faux Keycloak, faux oauth-hub, faux Modal ──────────────────────

HUB = 'http://faux-hub:8000'
KC_TOKEN = 'http://faux-keycloak:8080/realms/ssolab/protocol/openid-connect/token'
MODAL = 'https://faux--robot-lab-chat.modal.run'
URL_CLE = f'{HUB}/api/ai/{CLIENT_ID}/key'
MANAGE_URL = f'/oauth-hub/ai?app={CLIENT_ID}'
CLE_MODAL = 'ws-SECRET-modal-0123'
SECRET_SERVICE = 'secret-du-compte-de-service'
# Tout ce qui ne doit jamais sortir dans une réponse de l'API.
SECRETS = (CLE_MODAL, 'wk-ID-modal', SECRET_SERVICE, 'jeton-du-service', HUB, MODAL, 'modal.run')

REGLAGES_IA = dict(
    LAB_AI_APP=CLIENT_ID,
    LAB_AI_OAUTH_HUB_URL=HUB,
    LAB_AI_SERVICE_CLIENT_ID='robot-lab-admin',
    LAB_AI_SERVICE_CLIENT_SECRET=SECRET_SERVICE,
    LAB_AI_KEYCLOAK_TOKEN_URL=KC_TOKEN,
    # 0 : un 503 de Modal devient aussitôt `warming`, sans attente.
    LAB_AI_WAIT_S=0,
    LAB_AI_TIMEOUT_S=5,
)


class Rep:
    """Réponse `requests` minimale."""

    def __init__(self, status, corps=None, brut=None):
        self.status_code = status
        self._corps = corps
        self._brut = brut

    def json(self):
        if self._brut is not None:
            return json.loads(self._brut)
        if self._corps is None:
            raise ValueError('pas de JSON')
        return self._corps


def cle_ok():
    return Rep(200, {'app': CLIENT_ID, 'auth_scheme': 'modal-proxy', 'key_id': 'wk-ID-modal',
                     'key_secret': CLE_MODAL, 'endpoints': {'chat': MODAL}})


KEYS_URL = '/oauth-hub/keys'


def hub_409(code='not_ready', state=None):
    return Rep(409, {'code': code, 'detail': 'phrase du hub', 'state': state,
                     'manage_url': '/oauth-hub/ai'})


def corps_ia(code, state=None):
    """Corps attendu d'une vue (I3 v7) : celui de `LabAIError.as_dict()`, tel quel."""
    return lab_ai.LabAIError(code, state).as_dict()


def modal_json(objet, finish='stop'):
    """Réponse `chat/completions` dont le contenu est `objet` (sérialisé s'il n'est pas une chaîne)."""
    contenu = objet if isinstance(objet, str) else json.dumps(objet)
    return Rep(200, {'choices': [{'index': 0, 'finish_reason': finish,
                                  'message': {'role': 'assistant', 'content': contenu}}],
                     'usage': {'prompt_tokens': 1, 'completion_tokens': 1}})


class FauxReseau:
    """Remplace `api.lab_ai.requests.post`. Une file de réponses par cible ;
    la dernière réponse d'une file est rejouée indéfiniment."""

    def __init__(self, hub=None, modal=None):
        self.files = {'hub': list(hub or [cle_ok()]), 'modal': list(modal or []),
                      'keycloak': [Rep(200, {'access_token': 'jeton-du-service', 'expires_in': 300})]}
        self.appels = []

    def __call__(self, url, **kw):
        cible = ('keycloak' if url == KC_TOKEN else 'hub' if url.startswith(HUB)
                 else 'modal' if url.startswith(MODAL) else None)
        self.appels.append((cible, url, kw))
        if cible is None:
            raise AssertionError(f'URL inattendue : {url}')
        file = self.files[cible]
        if not file:
            raise AssertionError(f'aucune réponse prévue pour {cible}')
        item = file.pop(0) if len(file) > 1 else file[0]
        if isinstance(item, BaseException):
            raise item
        return item

    def vers(self, cible):
        return [a for a in self.appels if a[0] == cible]


@override_settings(
    KEYCLOAK_CLIENT_ID=CLIENT_ID,
    KEYCLOAK_REQUIRED_GROUPS=GROUPE,
    ENGINE_INTERNAL_KEY=CLE_MOTEUR,
    **REGLAGES_IA,
)
class CasRobot(TestCase):
    """Base : JWKS local, dossier de téléchargements jetable, réglages figés.

    Le réseau de l'IA est fermé par défaut : tout appel non prévu par un test
    échoue (`self.reseau`, à remplacer par `self.reseau_ia(...)`)."""

    def setUp(self):
        super().setUp()
        from api import lab_ai
        lab_ai._forget_service_token()
        self.addCleanup(lab_ai._forget_service_token)
        self.reseau = FauxReseau(hub=[AssertionError('appel à oauth-hub non prévu')])
        p = mock.patch('api.lab_ai.requests.post', side_effect=lambda url, **kw: self.reseau(url, **kw))
        p.start()
        self.addCleanup(p.stop)

        p = mock.patch.object(KeycloakJWTAuthentication, '_get_jwks_client',
                              classmethod(lambda cls: JwksLocal()))
        p.start()
        self.addCleanup(p.stop)

        self.downloads = tempfile.mkdtemp(prefix='robot-dl-')
        self.addCleanup(shutil.rmtree, self.downloads, True)
        s = self.settings(ROBOT_DOWNLOAD_ROOT=self.downloads)
        s.enable()
        self.addCleanup(s.disable)

        self.alice = client('alice')
        self.bob = client('bob')


PARCOURS = [
    {'action': 'goto', 'url': 'https://exemple.test/'},
    {'action': 'click', 'selector': '#entrer', 'context': ['<a id="entrer">', '<nav>…</nav>', '<body>…</body>']},
    {'action': 'fill', 'selector': '#q', 'value': 'bonjour'},
]


def reseau_ia(cas, **files):
    """Installe un faux réseau d'IA dans le test `cas` et le rend."""
    cas.reseau = FauxReseau(**files)
    return cas.reseau


def creer_robot(c, **champs):
    corps = {'name': 'Robot', 'start_url': 'https://exemple.test/', 'steps': PARCOURS, **champs}
    r = c.post('/api/robots/', corps, format='json')
    assert r.status_code == 201, r.content
    return r.json()
