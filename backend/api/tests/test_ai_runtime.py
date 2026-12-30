"""État du modèle d'IA et démarrage à la demande."""
from datetime import timedelta
from unittest import mock

import requests
from django.utils import timezone
from rest_framework.test import APIClient

from .outils import HUB, CasRobot, Rep, cle_ok, corps_ia, hub_409, modal_json, reseau_ia

URL = '/api/ai-runtime/'
PRET = {'state': 'ready', 'phase': None, 'since': '2026-12-30T10:00:00+00:00', 'error': None}


def releve(service=PRET, age_s=5, **champs):
    return Rep(200, {'app': 'robot-lab', 'provider': 'modal', 'services': {'chat': service}, 'error_code': None,
                     'checked_at': (timezone.now() - timedelta(seconds=age_s)).isoformat(),
                     'refreshing': False, **champs})


class EtatDuModeleTests(CasRobot):

    def lire(self, reponse):
        with mock.patch('api.ai_runtime.requests.get', side_effect=[reponse]) as get:
            r = self.alice.get(URL)
        self.assertEqual((r.status_code, r['Cache-Control']), (200, 'no-store'))
        self.assertTrue(get.call_args.args[0].startswith(HUB))
        self.assertFalse(get.call_args.kwargs['allow_redirects'])
        return r.json()

    def test_etat_rendu(self):
        corps = self.lire(releve())
        self.assertEqual((corps['state'], corps['provider'], corps['refreshing']), ('ready', 'modal', False))
        self.assertTrue(corps['now'])

    def test_releve_perime_en_cours_de_mise_a_jour_ignore(self):
        self.assertIsNone(self.lire(releve(age_s=3600, refreshing=True))['state'])
        self.assertEqual(self.lire(releve(age_s=20, refreshing=True))['state'], 'ready')
        corps = self.lire(releve(age_s=3600, refreshing=True, services=None, error_code='timeout'))
        self.assertEqual((corps['state'], corps['error_code'], corps['refreshing']), (None, None, True))

    def test_illisible_ou_refuse_jamais_une_erreur(self):
        cas = [(hub_409(), 'not_ready'), (hub_409('not_configured'), 'not_configured'), (Rep(500, {}), 'unavailable'),
               (Rep(200, brut='<html>'), 'unavailable'), (Rep(200, []), 'unavailable'),
               (requests.ConnectionError('http://secret'), 'unavailable')]
        for reponse, code in cas:
            with self.subTest(code=code):
                corps = self.lire(reponse)
                self.assertEqual((corps['state'], corps['error_code']), (None, code))
        self.assertIsNone(self.lire(releve(service={'state': 3, 'phase': ['x']}))['state'])

    def test_demarrer_une_requete_au_compte_de_la_personne(self):
        for modal in (Rep(503), modal_json('ok'), requests.Timeout('url'), requests.ConnectionError('url')):
            reseau = reseau_ia(self, modal=[modal])
            r = self.alice.post(URL)
            self.assertEqual(r.status_code, 204, r.content)
            self.assertNotIn('on_behalf_of', str(reseau.vers('hub')[0][2]))
            (_, _, kw), = reseau.vers('modal')
            self.assertEqual(kw['json']['max_tokens'], 1)
            self.assertLessEqual(kw['timeout'], 5)
            self.assertFalse(kw['allow_redirects'])

    def test_demarrer_sans_objet_ou_impossible(self):
        cle = cle_ok()
        cle._corps['endpoints'] = {'chat': f'{HUB}/api/ai/robot-lab/relay'}
        reseau = reseau_ia(self, hub=[cle])
        self.assertEqual(self.alice.post(URL).status_code, 204)
        self.assertEqual(len(reseau.appels), 1)             # Mistral n'est pas appelé
        reseau_ia(self, hub=[hub_409(state='building')])
        r = self.alice.post(URL)
        self.assertEqual((r.status_code, r.json()), (409, corps_ia('not_ready', 'building')))

    def test_ferme_sans_compte(self):
        for methode in ('get', 'post'):
            self.assertIn(getattr(APIClient(), methode)(URL).status_code, (401, 403))
        self.assertEqual(self.reseau.appels, [])
