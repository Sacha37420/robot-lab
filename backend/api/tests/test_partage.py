"""Partage de robots (Lot 9) et ouverture de l'app à tout le lab (Lot 10)."""
from unittest import mock

from django.test import override_settings

from api.models import EngineTicket, Robot, RobotRun, RobotShare
from .outils import PARCOURS, CasRobot, client, creer_robot, modal_json, moteur, reseau_ia


@override_settings(KEYCLOAK_REQUIRED_GROUPS='developers,famille,amis', ROBOT_LAB_EDITOR_GROUPS='developers')
class CasPartage(CasRobot):

    def setUp(self):
        super().setUp()
        self.robot = creer_robot(self.alice, name='Relevé', variables={'ref': ['A1']})
        self.pk = self.robot['id']
        self.url = f'/api/robots/{self.pk}/'
        self.lea = client('lea', groups=['famille'])

    def inviter(self, uid):
        r = self.alice.post(f'{self.url}sharing/', {'email': f'{uid}@ssolab.local'}, format='json')
        self.assertEqual(r.status_code, 201, r.content)
        return r.json()

    def ouvrir_au_lab(self, visibility='lab'):
        r = self.alice.patch(f'{self.url}sharing/', {'visibility': visibility}, format='json')
        self.assertEqual(r.status_code, 200, r.content)

    def lancer(self, c):
        return c.post(f'{self.url}run-ticket/', {}, format='json')


class InvitationTests(CasPartage):

    def test_un_robot_nait_prive(self):
        self.assertEqual((self.robot['visibility'], self.robot['access'], self.robot['share_count']),
                         ('private', 'owner', 0))
        self.assertEqual(self.bob.get('/api/robots/').json(), [])
        self.assertEqual(self.bob.get(self.url).status_code, 404)
        self.assertEqual(self.lancer(self.bob).status_code, 403)

    def test_l_invite_voit_et_lance_les_autres_non(self):
        self.inviter('bob')
        vu, = self.bob.get('/api/robots/').json()
        self.assertEqual((vu['id'], vu['access'], vu['owner_name'], vu['share_count']),
                         (self.pk, 'shared', 'alice', None))
        self.assertEqual(self.lancer(self.bob).status_code, 201)
        self.assertEqual(self.lea.get('/api/robots/').json(), [])
        self.assertEqual(self.lancer(self.lea).status_code, 403)

    def test_l_email_du_proprietaire_et_des_invites_n_est_pas_montre(self):
        self.inviter('bob')
        self.inviter('lea')
        for r in (self.bob.get('/api/robots/'), self.bob.get(self.url)):
            self.assertNotIn('@ssolab.local', r.content.decode())

    def test_casse_et_doublon_de_l_email(self):
        for email in ('Bob@SSOLAB.local', 'bob@ssolab.local'):
            r = self.alice.post(f'{self.url}sharing/', {'email': email}, format='json')
            self.assertEqual(r.status_code, 201)
        self.assertEqual([s['email'] for s in r.json()['shares']], ['bob@ssolab.local'])
        # Et un jeton dont l'email porte des majuscules retrouve son invitation.
        c = client('bob', email='Bob@SSOLab.local')
        self.assertEqual(len(c.get('/api/robots/').json()), 1)

    def test_email_invalide_ou_du_proprietaire_refuse(self):
        for email in ('', 'pas-un-email', None, 'ALICE@ssolab.local'):
            with self.subTest(email=email):
                r = self.alice.post(f'{self.url}sharing/', {'email': email}, format='json')
                self.assertEqual(r.status_code, 400)
                self.assertIn('email', r.json())
        self.assertFalse(RobotShare.objects.exists())

    def test_retirer_l_invitation_ferme_l_acces(self):
        part = self.inviter('bob')['shares'][0]['id']
        self.assertEqual(self.alice.delete(f'{self.url}sharing/{part}/').status_code, 204)
        self.assertEqual(self.bob.get(self.url).status_code, 404)
        self.assertEqual(self.lancer(self.bob).status_code, 403)

    def test_l_invitation_d_un_autre_robot_ne_se_retire_pas_par_le_sien(self):
        part = self.inviter('lea')['shares'][0]['id']
        a_bob = creer_robot(self.bob)['id']
        self.assertEqual(self.bob.delete(f'/api/robots/{a_bob}/sharing/{part}/').status_code, 404)
        self.assertTrue(RobotShare.objects.filter(pk=part).exists())

    def test_partager_ne_change_pas_la_date_de_modification(self):
        avant = Robot.objects.get(pk=self.pk).updated_at
        self.inviter('bob')
        self.ouvrir_au_lab()
        self.assertEqual(Robot.objects.get(pk=self.pk).updated_at, avant)


class DroitsDeLInviteTests(CasPartage):
    """Invité par email ou par « tout le lab », développeur ou non : lancer, rien d'autre."""

    def test_un_invite_ne_modifie_rien(self):
        part = self.inviter('bob')['shares'][0]['id']
        self.ouvrir_au_lab()
        avant = Robot.objects.filter(pk=self.pk).values().get()
        with mock.patch('api.views.complete_json') as ia:
            for nom, c in (('bob', self.bob), ('lea', self.lea)):
                for methode, chemin, corps in (
                    ('patch', '', {'name': 'volé'}),
                    ('put', '', {'name': 'volé', 'start_url': 'https://x.test/'}),
                    ('delete', '', None),
                    ('post', 'recording-ticket/', {}),
                    ('post', 'assistant/', {'instruction': 'supprime tout'}),
                    ('get', 'sharing/', None),
                    ('patch', 'sharing/', {'visibility': 'private'}),
                    ('post', 'sharing/', {'email': 'eve@ssolab.local'}),
                    ('delete', f'sharing/{part}/', None),
                ):
                    with self.subTest(qui=nom, methode=methode, chemin=chemin):
                        r = getattr(c, methode)(self.url + chemin, corps, format='json')
                        self.assertEqual(r.status_code, 403, r.content)
        ia.assert_not_called()
        self.assertEqual(Robot.objects.filter(pk=self.pk).values().get(), avant)
        self.assertEqual(RobotShare.objects.count(), 1)
        self.assertFalse(EngineTicket.objects.exists())

    def test_visibilite_non_modifiable_par_la_fiche(self):
        r = self.alice.patch(self.url, {'visibility': 'lab', 'owner_name': 'x'}, format='json')
        self.assertEqual((r.status_code, r.json()['visibility'], r.json()['owner_name']),
                         (200, 'private', 'alice'))
        self.assertEqual(creer_robot(self.alice, visibility='lab')['visibility'], 'private')

    def test_html_capture_reserve_au_proprietaire(self):
        self.inviter('bob')
        for r in (self.bob.get(self.url).json(), self.bob.get('/api/robots/').json()[0]):
            self.assertEqual([s['action'] for s in r['steps']], ['goto', 'click', 'fill'])
            self.assertFalse(any('context' in s for s in r['steps']))
        self.assertEqual(self.alice.get(self.url).json()['steps'], PARCOURS)

    def test_chacun_ne_voit_que_son_dernier_test(self):
        self.inviter('bob')
        run = self.lancer(self.bob).json()['run_id']
        corps = {'status': 'failed', 'message': 'secret de Bob',
                 'log': [{'index': 1, 'label': 'Remplir avec « Bob »', 'state': 'failed'}]}
        # Le résultat appartient au lanceur : pas même le propriétaire ne l'écrit.
        resultat = f'{self.url}runs/{run}/result/'
        self.assertEqual(self.alice.post(resultat, corps, format='json').status_code, 403)
        self.assertEqual(self.bob.post(resultat, corps, format='json').status_code, 200)
        self.assertEqual(self.bob.get(self.url).json()['last_run']['error_message'], 'secret de Bob')
        self.assertIsNone(self.alice.get(self.url).json()['last_run'])
        # L'assistant du propriétaire ne le lit pas non plus.
        with mock.patch('api.views.complete_json', return_value={'steps': []}) as ia:
            self.alice.post(f'{self.url}assistant/', {'instruction': 'x'}, format='json')
        self.assertNotIn('Bob', ia.call_args.args[1])

    def test_les_fichiers_restent_au_lanceur(self):
        self.inviter('bob')
        run = self.lancer(self.bob).json()['run_id']
        self.assertEqual(self.bob.get(f'/api/runs/{run}/downloads/').status_code, 200)
        self.assertEqual(self.alice.get(f'/api/runs/{run}/downloads/').status_code, 403)

    def test_resultat_consignable_apres_retrait_du_partage(self):
        part = self.inviter('bob')['shares'][0]['id']
        run = self.lancer(self.bob).json()['run_id']
        self.alice.delete(f'{self.url}sharing/{part}/')
        r = self.bob.post(f'{self.url}runs/{run}/result/', {'status': 'success'}, format='json')
        self.assertEqual(r.status_code, 200)

    def test_un_lancement_n_annule_pas_celui_d_un_autre(self):
        self.inviter('bob')
        a_alice = self.lancer(self.alice).json()
        a_bob = self.lancer(self.bob).json()
        self.assertEqual(RobotRun.objects.count(), 2)
        for t in (a_alice, a_bob):
            r = moteur().post('/api/internal/verify-ticket/', {'token': t['ticket']}, format='json')
            self.assertEqual((r.status_code, r.json()['run_id']), (200, t['run_id']))

    def test_la_tache_ia_est_payee_par_l_invite(self):
        self.alice.patch(self.url, {'steps': [{'action': 'ai_task', 'objective': 'o'}]}, format='json')
        self.inviter('bob')
        reseau = reseau_ia(self, modal=[modal_json({'tool': 'finish', 'args': {'result': 'ok'}, 'reasoning': ''})])
        run = self.lancer(self.bob).json()['run_id']
        moteur().post('/api/internal/ai-step/',
                      {'run_id': run, 'objective': 'o', 'page': {'elements': []}}, format='json')
        self.assertEqual(reseau.vers('hub')[-1][2]['json'], {'on_behalf_of': 'sub-bob'})


class DuplicationTests(CasPartage):

    def test_copie_independante(self):
        self.inviter('bob')
        r = self.bob.post(f'{self.url}duplicate/', {}, format='json')
        self.assertEqual(r.status_code, 201, r.content)
        copie = r.json()
        self.assertEqual((copie['name'], copie['access'], copie['owner_name'], copie['visibility'],
                          copie['share_count'], copie['variables']),
                         ('Relevé (copie)', 'owner', 'bob', 'private', 0, {'ref': ['A1']}))
        self.assertFalse(any('context' in s for s in Robot.objects.get(pk=copie['id']).steps))
        self.bob.patch(f"/api/robots/{copie['id']}/", {'variables': {'ref': ['B2']}}, format='json')
        self.assertEqual(self.alice.get(self.url).json()['variables'], {'ref': ['A1']})
        self.assertEqual(self.alice.get(f"/api/robots/{copie['id']}/").status_code, 404)

    def test_copier_le_sien_garde_le_html_capture(self):
        copie = self.alice.post(f'{self.url}duplicate/', {}, format='json').json()
        self.assertEqual(copie['steps'], PARCOURS)

    def test_nom_long_tronque(self):
        pk = creer_robot(self.alice, name='x' * 150)['id']
        nom = self.alice.post(f'/api/robots/{pk}/duplicate/', {}, format='json').json()['name']
        self.assertEqual((len(nom), nom[-8:]), (150, ' (copie)'))

    def test_refusee_sur_un_robot_invisible_ou_a_un_non_developpeur(self):
        self.assertEqual(self.bob.post(f'{self.url}duplicate/', {}, format='json').status_code, 403)
        self.ouvrir_au_lab()
        self.assertEqual(self.lea.post(f'{self.url}duplicate/', {}, format='json').status_code, 403)
        self.assertEqual(Robot.objects.count(), 1)


class ToutLeLabTests(CasPartage):

    def test_ouvrir_puis_refermer(self):
        self.ouvrir_au_lab()
        for c in (self.bob, self.lea):
            vu, = c.get('/api/robots/').json()
            self.assertEqual((vu['access'], vu['visibility'], vu['owner_name']), ('lab', 'lab', 'alice'))
            self.assertEqual(self.lancer(c).status_code, 201)
        self.ouvrir_au_lab('private')
        for c in (self.bob, self.lea):
            self.assertEqual(c.get('/api/robots/').json(), [])
            self.assertEqual(self.lancer(c).status_code, 403)

    def test_robot_ouvert_et_partage_n_apparait_qu_une_fois(self):
        self.inviter('bob')
        self.inviter('lea')
        self.ouvrir_au_lab()
        self.assertEqual([r['access'] for r in self.bob.get('/api/robots/').json()], ['shared'])
        self.assertEqual([r['access'] for r in self.alice.get('/api/robots/').json()], ['owner'])

    def test_un_compte_sans_groupe_n_entre_pas(self):
        self.ouvrir_au_lab()
        for groups in ([], None, ['inconnu']):
            c = client('eve', groups=groups)
            self.assertEqual(c.get('/api/robots/').status_code, 403)
            self.assertEqual(self.lancer(c).status_code, 403)

    def test_visibilite_inconnue_refusee(self):
        for valeur in ('public', None, '', ['lab'], {'a': 1}):
            r = self.alice.patch(f'{self.url}sharing/', {'visibility': valeur}, format='json')
            self.assertEqual(r.status_code, 400)

    def test_seuls_les_developpeurs_creent(self):
        corps = {'name': 'n', 'start_url': 'https://exemple.test/'}
        self.assertEqual(self.lea.post('/api/robots/', corps, format='json').status_code, 403)
        self.assertEqual(self.lea.get('/api/me/').json(), {'can_edit': False})
        self.assertEqual(self.alice.get('/api/me/').json(), {'can_edit': True})

    @override_settings(ROBOT_LAB_EDITOR_GROUPS='')
    def test_reglage_vide_ne_donne_l_edition_a_personne(self):
        self.assertEqual(self.alice.get('/api/me/').json(), {'can_edit': False})

    def test_ancien_developpeur_garde_la_main_pour_refermer(self):
        part = self.inviter('bob')['shares'][0]['id']
        self.ouvrir_au_lab()
        ancien = client('alice', groups=['famille'])
        self.assertEqual(ancien.patch(self.url, {'name': 'x'}, format='json').status_code, 403)
        self.assertEqual(ancien.post(f'{self.url}recording-ticket/').status_code, 403)
        self.assertEqual(ancien.post(f'{self.url}sharing/', {'email': 'l@x.test'}, format='json').status_code, 403)
        self.assertEqual(ancien.patch(f'{self.url}sharing/', {'visibility': 'lab'}, format='json').status_code, 403)
        self.assertEqual(ancien.patch(f'{self.url}sharing/', {'visibility': 'private'}, format='json').status_code, 200)
        self.assertEqual(ancien.delete(f'{self.url}sharing/{part}/').status_code, 204)
        self.assertEqual(ancien.delete(self.url).status_code, 204)
