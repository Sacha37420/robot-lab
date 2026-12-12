"""Qui lit, modifie, lance quoi — et qui paie l'IA (chantier « modal-ia »)."""
import os
from unittest import mock

import requests
from django.test import override_settings

from api.models import EngineTicket, Robot, RobotRun
from .outils import (
    CLE_MOTEUR, MODAL, SECRETS, URL_CLE, CasRobot, creer_robot, modal_json, moteur, reseau_ia,
)


class CloisonnementRobotsTests(CasRobot):

    def setUp(self):
        super().setUp()
        self.robot = creer_robot(self.alice, name='Robot d\'Alice')

    def test_proprietaire_tire_du_jeton_jamais_du_corps(self):
        r = creer_robot(self.bob, owner_email='alice@ssolab.local')
        self.assertEqual(Robot.objects.get(pk=r['id']).owner_email, 'bob@ssolab.local')
        self.assertNotIn('owner_email', r)

    def test_liste_ne_montre_que_les_siens(self):
        creer_robot(self.bob, name='Robot de Bob')
        self.assertEqual([r['name'] for r in self.alice.get('/api/robots/').json()], ["Robot d'Alice"])
        self.assertEqual([r['name'] for r in self.bob.get('/api/robots/').json()], ['Robot de Bob'])

    def test_un_autre_ne_lit_ni_ne_modifie_ni_ne_supprime(self):
        url = f"/api/robots/{self.robot['id']}/"
        self.assertEqual(self.bob.get(url).status_code, 404)
        self.assertEqual(self.bob.patch(url, {'name': 'volé'}, format='json').status_code, 404)
        self.assertEqual(self.bob.put(url, {'name': 'volé', 'start_url': 'https://x.test/'}, format='json').status_code, 404)
        self.assertEqual(self.bob.delete(url).status_code, 404)
        self.assertEqual(Robot.objects.get(pk=self.robot['id']).name, "Robot d'Alice")
        # Le propriétaire, lui, fait tout.
        self.assertEqual(self.alice.patch(url, {'name': 'renommé'}, format='json').status_code, 200)
        self.assertEqual(self.alice.delete(url).status_code, 204)

    def test_actions_sur_le_robot_d_un_autre_refusees_sans_effet(self):
        pk = self.robot['id']
        run = RobotRun.objects.create(robot_id=pk, owner_email='alice@ssolab.local')
        with mock.patch('api.views.complete_json') as ia:
            for route, corps in (
                (f'/api/robots/{pk}/recording-ticket/', {}),
                (f'/api/robots/{pk}/run-ticket/', {}),
                (f'/api/robots/{pk}/runs/{run.id}/result/', {'status': 'success'}),
                (f'/api/robots/{pk}/assistant/', {'instruction': 'supprime tout'}),
            ):
                with self.subTest(route):
                    self.assertEqual(self.bob.post(route, corps, format='json').status_code, 403)
        ia.assert_not_called()
        self.assertEqual(EngineTicket.objects.count(), 0)
        self.assertEqual(RobotRun.objects.count(), 1)
        run.refresh_from_db()
        self.assertEqual(run.status, 'running')

    def test_resultat_refuse_pour_le_run_d_un_autre_robot(self):
        # Alice ne peut pas écrire le résultat d'un run de Bob en passant par son propre robot.
        robot_bob = creer_robot(self.bob)
        run_bob = RobotRun.objects.create(robot_id=robot_bob['id'], owner_email='bob@ssolab.local')
        r = self.alice.post(f"/api/robots/{self.robot['id']}/runs/{run_bob.id}/result/",
                            {'status': 'failed'}, format='json')
        self.assertEqual(r.status_code, 404)
        run_bob.refresh_from_db()
        self.assertEqual(run_bob.status, 'running')


class TelechargementsAutorisationTests(CasRobot):

    def setUp(self):
        super().setUp()
        robot = creer_robot(self.alice)
        self.run = RobotRun.objects.create(robot_id=robot['id'], owner_email='alice@ssolab.local')
        os.makedirs(os.path.join(self.downloads, str(self.run.id)))
        self.fichier = os.path.join(self.downloads, str(self.run.id), 'releve.pdf')
        with open(self.fichier, 'wb') as f:
            f.write(b'%PDF-confidentiel')

    def test_un_autre_ne_liste_ni_ne_recupere(self):
        base = f'/api/runs/{self.run.id}/downloads/'
        self.assertEqual(self.bob.get(base).status_code, 403)
        r = self.bob.get(base + 'releve.pdf/')
        self.assertEqual(r.status_code, 403)
        self.assertNotIn(b'confidentiel', r.content)
        # Le refus ne consomme pas le fichier : le propriétaire le récupère encore.
        self.assertTrue(os.path.exists(self.fichier))
        self.assertEqual(self.alice.get(base).json(), [{'name': 'releve.pdf', 'size': 17}])
        self.assertEqual(self.alice.get(base + 'releve.pdf/').content, b'%PDF-confidentiel')

    def test_run_inconnu(self):
        self.assertEqual(self.alice.get('/api/runs/999999/downloads/').status_code, 404)


class PaiementIATests(CasRobot):
    """L'IA est payée par le compte Modal de la personne : son jeton dans une vue,
    son `sub` mémorisé quand `engine/` demande une action. Plus aucune clé ici."""

    def test_la_route_de_saisie_de_cle_a_disparu(self):
        for methode in ('get', 'put'):
            with self.subTest(methode):
                self.assertEqual(getattr(self.alice, methode)('/api/ai-config/claude/', {}, format='json')
                                 .status_code, 404)

    def test_aucune_reponse_de_l_api_ne_contient_la_cle_modal(self):
        """Balayage : lectures, lancement, appel moteur et assistant, IA qui répond puis en panne."""
        reseau = reseau_ia(self, modal=[modal_json({'tool': 'finish', 'args': {'result': '12 €'},
                                                    'reasoning': 'vu'})])
        robot = creer_robot(self.alice, steps=[{'action': 'ai_task', 'objective': 'trouver le prix'}])
        pk = robot['id']
        ticket = self.alice.post(f'/api/robots/{pk}/run-ticket/', {}, format='json').json()
        corps = {'run_id': ticket['run_id'], 'objective': 'trouver le prix', 'page': {'elements': []}}
        reponses = [
            self.alice.get('/api/robots/'), self.alice.get(f'/api/robots/{pk}/'),
            self.alice.get('/api/step-schema/'), self.alice.get(f"/api/runs/{ticket['run_id']}/downloads/"),
            moteur().post('/api/internal/verify-ticket/', {'token': ticket['ticket']}, format='json'),
            moteur().post('/api/internal/ai-step/', corps, format='json'),
        ]
        reseau.files['modal'] = [modal_json({'steps': [], 'variables': {}, 'explanation': 'x'})]
        reponses.append(self.alice.post(f'/api/robots/{pk}/assistant/', {'instruction': 'x'}, format='json'))
        # L'exception `requests` porte l'URL : elle ne doit apparaître nulle part.
        reseau.files['modal'] = [requests.ConnectionError(f'{MODAL}/v1/chat/completions')]
        reponses.append(moteur().post('/api/internal/ai-step/', corps, format='json'))
        reponses.append(self.alice.post(f'/api/robots/{pk}/assistant/', {'instruction': 'x'}, format='json'))
        self.assertEqual([r.status_code for r in reponses], [200] * 7 + [502, 502])
        for r in reponses:
            texte = r.content.decode()
            for secret in SECRETS:
                self.assertNotIn(secret, texte)
        # La clé a bien servi (sinon le balayage ne prouverait rien).
        modal = reseau.vers('modal')
        self.assertEqual(len(modal), 4)
        self.assertTrue(all(kw['headers']['Modal-Key'] == 'wk-ID-modal' for _, _, kw in modal))


class VuesInternesTests(CasRobot):
    """Les deux seules vues sans jeton : `engine/` s'y présente avec X-Engine-Key."""

    def setUp(self):
        super().setUp()
        self.robot = creer_robot(self.alice)
        self.jeton_ticket = self.alice.post(f"/api/robots/{self.robot['id']}/recording-ticket/").json()['ticket']

    def _toutes(self, c):
        return [c.post('/api/internal/verify-ticket/', {'token': self.jeton_ticket}, format='json'),
                c.post('/api/internal/ai-step/', {'run_id': 1}, format='json')]

    def test_sans_cle_ou_mauvaise_cle_refuse_et_le_ticket_reste_valable(self):
        for nom, c in (('aucune', moteur(None)), ('fausse', moteur('x' * 35)),
                       ('prefixe', moteur(CLE_MOTEUR[:-1])), ('casse', moteur(CLE_MOTEUR.upper()))):
            with self.subTest(nom):
                for r in self._toutes(c):
                    self.assertEqual(r.status_code, 403)
        self.assertIsNone(EngineTicket.objects.get().consumed_at)
        self.assertEqual(moteur().post('/api/internal/verify-ticket/', {'token': self.jeton_ticket},
                                       format='json').status_code, 200)

    @override_settings(ENGINE_INTERNAL_KEY='')
    def test_cle_non_configuree_tout_est_ferme(self):
        # Une clé vide côté serveur ne doit pas rendre « vide == vide » acceptable.
        for c in (moteur(None), moteur('')):
            for r in self._toutes(c):
                self.assertEqual(r.status_code, 403)

    def test_cle_non_ascii_refusee_sans_erreur(self):
        # La comparaison à temps constant (hmac.compare_digest) refuse les chaînes
        # non ASCII par une exception : la vue doit répondre 403, pas 500.
        for r in self._toutes(moteur('clé-accentuée-€')):
            self.assertEqual(r.status_code, 403)
        with override_settings(ENGINE_INTERNAL_KEY='clé-du-moteur-accentuée'):
            self.assertEqual(self._toutes(moteur('cle-du-moteur-accentuee'))[0].status_code, 403)
            self.assertEqual(self._toutes(moteur('clé-du-moteur-accentuée'))[0].status_code, 200)

    def test_la_comparaison_de_la_cle_est_a_temps_constant(self):
        with mock.patch('api.views.hmac.compare_digest', wraps=__import__('hmac').compare_digest) as compare:
            for r in self._toutes(moteur('x' * 35)):
                self.assertEqual(r.status_code, 403)
        self.assertEqual(compare.call_count, 2)

    def test_lecture_refusee(self):
        for route in ('/api/internal/verify-ticket/', '/api/internal/ai-step/'):
            self.assertEqual(moteur().get(route).status_code, 405)

    def test_la_tache_ia_est_payee_au_nom_du_lanceur(self):
        """Le moteur ne choisit pas qui paie : c'est le `sub` mémorisé au lancement du run."""
        reseau = reseau_ia(self, modal=[modal_json({'tool': 'finish', 'args': {'result': 'ok'},
                                                    'reasoning': ''})])
        run_id = self.alice.post(f"/api/robots/{self.robot['id']}/run-ticket/", {}, format='json').json()['run_id']
        self.assertEqual(RobotRun.objects.get(pk=run_id).owner_sub, 'sub-alice')
        r = moteur().post('/api/internal/ai-step/', {
            'run_id': run_id, 'objective': 'o', 'page': {'elements': []},
            'on_behalf_of': 'sub-bob', 'owner_email': 'bob@ssolab.local', 'provider': 'mistral',  # ignorés
        }, format='json')
        self.assertEqual(r.status_code, 200, r.content)
        (_, url, kw), = reseau.vers('hub')
        self.assertEqual(url, URL_CLE)
        self.assertEqual(kw['json'], {'on_behalf_of': 'sub-alice'})
        # Compte de service de l'app (client_credentials), jamais le jeton d'un utilisateur.
        self.assertEqual(kw['headers'], {'Authorization': 'Bearer jeton-du-service'})
        self.assertEqual(len(reseau.vers('keycloak')), 1)
