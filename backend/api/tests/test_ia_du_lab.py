"""IA du lab (Modal, par oauth-hub) — chantier « modal-ia », I3/I4.

Pour chaque vue qui appelle l'IA — lancement d'un run à tâche IA (`run-ticket`),
assistant, pilote (`internal/ai-step`, appelé par `engine/` sans utilisateur) :
- oauth-hub répond `not_ready` ⇒ 409 `ai_not_ready` avec `manage_url` ;
- Modal répond 503 ⇒ 503 `ai_warming` ;
- aucune réponse imprévue (corps illisible, exception réseau, JSON de travers) ne
  donne une 500, et aucune ne laisse passer une URL ou un secret ;
- qui paie : le jeton de la personne dans une vue, le `sub` mémorisé au lancement
  pour `engine/`.
Le double est au niveau de `requests.post` de `api.lab_ai` : le client commun
s'exécute réellement. Enfin, la purge des clés (migrations 0008 et 0009).
"""
import requests
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.test import TransactionTestCase

from api import lab_ai
from api.models import RobotRun

from .outils import (
    MANAGE_URL, SECRETS, URL_CLE, CasRobot, Rep, cle_ok, creer_robot, hub_409, jeton,
    modal_json, moteur, reseau_ia,
)

ACTION = {'tool': 'finish', 'args': {'result': 'ok'}, 'reasoning': 'vu'}
PROPOSITION = {'steps': [{'action': 'goto', 'url': 'https://exemple.test/'}], 'variables': {},
               'explanation': 'ok'}


class VuesIATests(CasRobot):

    def setUp(self):
        super().setUp()
        self.robot = creer_robot(self.alice, steps=[{'action': 'ai_task', 'objective': 'lire le prix'}])
        pk = self.robot['id']
        self.run = RobotRun.objects.create(robot_id=pk, owner_email='alice@ssolab.local',
                                           owner_sub='sub-alice')
        self.vues = {
            'run-ticket': lambda: self.alice.post(f'/api/robots/{pk}/run-ticket/', {}, format='json'),
            'assistant': lambda: self.alice.post(f'/api/robots/{pk}/assistant/',
                                                 {'instruction': 'simplifie'}, format='json'),
            'ai-step': lambda: moteur().post('/api/internal/ai-step/', {
                'run_id': self.run.id, 'objective': 'lire le prix', 'page': {'elements': []},
            }, format='json'),
        }
        # Ce que le modèle rend quand il répond normalement, vue par vue.
        self.bonne_reponse = {'assistant': PROPOSITION, 'ai-step': ACTION}

    def assertSansSecret(self, r):
        texte = r.content.decode()
        for secret in SECRETS:
            self.assertNotIn(secret, texte)

    def test_ia_pas_activee_409_avec_lien(self):
        for nom, vue in self.vues.items():
            with self.subTest(nom):
                reseau = reseau_ia(self, hub=[hub_409('not_ready')])
                r = vue()
                self.assertEqual(r.status_code, 409, r.content)
                self.assertEqual(r.json(), {'code': 'ai_not_ready',
                                            'detail': lab_ai._ERRORS['not_ready'][1],
                                            'manage_url': MANAGE_URL})
                self.assertEqual(reseau.vers('modal'), [])

    def test_budget_atteint_409_avec_lien(self):
        for nom, vue in self.vues.items():
            with self.subTest(nom):
                reseau_ia(self, hub=[hub_409('budget_reached')])
                r = vue()
                self.assertEqual(r.status_code, 409)
                self.assertEqual((r.json()['code'], r.json()['manage_url']), ('ai_budget', MANAGE_URL))

    def test_app_non_autorisee_403_sans_lien(self):
        for nom, vue in self.vues.items():
            with self.subTest(nom):
                reseau_ia(self, hub=[Rep(403, {'code': 'forbidden'})])
                r = vue()
                self.assertEqual(r.status_code, 403)
                self.assertEqual(r.json()['code'], 'ai_not_allowed')
                self.assertNotIn('manage_url', r.json())

    def test_modele_qui_demarre_503(self):
        for nom in ('assistant', 'ai-step'):
            with self.subTest(nom):
                reseau_ia(self, modal=[Rep(503)])
                r = self.vues[nom]()
                self.assertEqual(r.status_code, 503)
                self.assertEqual(r.json(), {'code': 'ai_warming', 'detail': lab_ai._ERRORS['warming'][1]})

    def test_aucune_500_ni_fuite_sur_reponse_imprevue(self):
        pannes_hub = {
            'hub illisible': Rep(200, brut='<html>'),
            'hub clé incomplète': Rep(200, {'key_id': 'wk-ID-modal'}),
            'hub 500': Rep(500),
            'hub 409 inconnu': Rep(409, {'code': 'autre'}),
            'hub injoignable': requests.ConnectionError(f'{URL_CLE} refusé'),
            'hub redirige': Rep(302),
        }
        pannes_modal = {
            'modal illisible': Rep(200, brut='<html>'),
            'modal sans choices': Rep(200, {'choices': []}),
            'modal objet de travers': Rep(200, {'choices': [{'message': {'content': 5}}]}),
            'modal JSON non conforme': modal_json({'rien': 'à voir'}),
            'modal tableau': modal_json([1, 2, 3]),
            'modal tronqué': modal_json(ACTION, finish='length'),
            'modal 401': Rep(401),
            'modal délai': requests.Timeout('https://faux--robot-lab-chat.modal.run lent'),
        }
        for nom, vue in self.vues.items():
            for panne, rep in pannes_hub.items():
                with self.subTest(vue=nom, panne=panne):
                    reseau_ia(self, hub=[rep])
                    r = vue()
                    self.assertIn(r.status_code, (502, 504))
                    self.assertTrue(r.json()['code'].startswith('ai_'))
                    self.assertSansSecret(r)
            if nom == 'run-ticket':
                continue   # le lancement n'appelle jamais le modèle
            for panne, rep in pannes_modal.items():
                with self.subTest(vue=nom, panne=panne):
                    reseau_ia(self, modal=[rep])
                    r = vue()
                    self.assertIn(r.status_code, (502, 504))
                    self.assertIn(r.json()['code'], ('ai_bad_response', 'ai_unavailable', 'ai_timeout'))
                    self.assertSansSecret(r)

    def test_reponse_normale(self):
        for nom, objet in self.bonne_reponse.items():
            with self.subTest(nom):
                reseau_ia(self, modal=[modal_json(objet)])
                self.assertEqual(self.vues[nom]().status_code, 200)
        reseau_ia(self)
        self.assertEqual(self.vues['run-ticket']().status_code, 201)

    def test_vue_appelee_par_la_personne_payee_avec_son_jeton(self):
        jeton_alice = jeton('alice')
        self.alice.credentials(HTTP_AUTHORIZATION=f'Bearer {jeton_alice}')
        for nom in ('run-ticket', 'assistant'):
            with self.subTest(nom):
                reseau = reseau_ia(self, modal=[modal_json(PROPOSITION)])
                self.assertIn(self.vues[nom]().status_code, (200, 201))
                (_, url, kw), = reseau.vers('hub')
                self.assertEqual(url, URL_CLE)
                self.assertEqual(kw['headers'], {'Authorization': f'Bearer {jeton_alice}'})
                self.assertNotIn('json', kw)
                self.assertEqual(reseau.vers('keycloak'), [])   # pas de compte de service

    def test_engine_paie_au_nom_du_proprietaire_du_run(self):
        """Tâche sans utilisateur connecté : `on_behalf_of` = `sub` mémorisé au lancement."""
        reseau_ia(self)
        run_id = self.vues['run-ticket']().json()['run_id']
        self.assertEqual(RobotRun.objects.get(pk=run_id).owner_sub, 'sub-alice')
        reseau = reseau_ia(self, modal=[modal_json(ACTION)])
        r = moteur().post('/api/internal/ai-step/', {
            'run_id': run_id, 'objective': 'o', 'page': {'elements': []},
            'on_behalf_of': 'sub-bob',   # ignoré : le moteur ne choisit pas qui paie
        }, format='json')
        self.assertEqual(r.status_code, 200, r.content)
        (_, _, kw), = reseau.vers('hub')
        self.assertEqual(kw['json'], {'on_behalf_of': 'sub-alice'})
        self.assertEqual(kw['headers'], {'Authorization': 'Bearer jeton-du-service'})
        (_, _, kw), = reseau.vers('keycloak')
        self.assertEqual(kw['data']['grant_type'], 'client_credentials')
        self.assertEqual(kw['data']['client_id'], 'robot-lab-admin')

    def test_garde_du_run_termine_avant_tout_appel(self):
        RobotRun.objects.filter(pk=self.run.pk).update(status='success')
        reseau = reseau_ia(self, modal=[modal_json(ACTION)])
        r = self.vues['ai-step']()
        self.assertEqual(r.status_code, 409)
        self.assertEqual(reseau.appels, [])

    def test_cle_oauth_hub_redemandee_a_chaque_tour(self):
        reseau = reseau_ia(self, hub=[cle_ok()], modal=[modal_json(ACTION)])
        for _ in range(3):
            self.assertEqual(self.vues['ai-step']().status_code, 200)
        self.assertEqual(len(reseau.vers('hub')), 3)
        self.assertEqual(len(reseau.vers('keycloak')), 1)   # jeton du compte de service gardé


class MigrationPurgeTests(TransactionTestCase):
    """0008 vide les clés, 0009 retire table et champ : aucune clé ne reste en base."""

    AVANT = [('api', '0007_rechiffrer_coffre')]

    def _migrer(self, cible):
        executor = MigrationExecutor(connection)
        executor.loader.build_graph()
        executor.migrate(cible)

    def _dernieres(self):
        return MigrationExecutor(connection).loader.graph.leaf_nodes()

    def test_purge_puis_retrait(self):
        self.addCleanup(lambda: self._migrer(self._dernieres()))
        self._migrer(self.AVANT)
        with connection.cursor() as cur:
            cur.execute(
                "INSERT INTO ai_provider_configs (owner_email, provider, api_key, model_name, updated_at)"
                " VALUES (%s, %s, %s, %s, now()), (%s, %s, %s, %s, now())",
                ['alice@ssolab.local', 'claude', 'gAAAAA-cle-chiffree-alice', '',
                 'bob@ssolab.local', 'mistral', 'cle-en-clair-bob', 'm'])

        self._migrer([('api', '0008_purger_cles_ia')])
        with connection.cursor() as cur:
            cur.execute('SELECT count(*) FROM ai_provider_configs')
            self.assertEqual(cur.fetchone()[0], 0)

        self._migrer(self._dernieres())
        tables = connection.introspection.table_names()
        self.assertNotIn('ai_provider_configs', tables)
        with connection.cursor() as cur:
            colonnes = [c.name for c in connection.introspection.get_table_description(cur, 'robot_runs')]
        self.assertNotIn('ai_provider', colonnes)
        self.assertIn('owner_sub', colonnes)
        # Aucune table de l'app ne garde une colonne de clé.
        with connection.cursor() as cur:
            for table in tables:
                noms = [c.name for c in connection.introspection.get_table_description(cur, table)]
                self.assertFalse([n for n in noms if 'api_key' in n or n == 'model_name'], table)
