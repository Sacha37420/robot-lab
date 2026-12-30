"""L'IA pendant un enregistrement : qui paie, quand elle répond, ce qu'elle peut demander."""
import json
from datetime import timedelta

from django.utils import timezone

from api.models import EngineTicket
from api.steps import StepError, loop_issues, validate_steps

from .outils import CasRobot, creer_robot, modal_json, moteur, reseau_ia

URL = '/api/internal/ai-step/'
PAGE = {'title': 't', 'url': 'https://exemple.test/', 'text': 'bonjour', 'elements': [
    {'index': 0, 'role': 'link', 'label': 'Accueil', 'href': 'https://exemple.test/', 'new_tab': True},
    {'index': 1, 'role': 'image', 'label': 'Logo', 'src': 'https://exemple.test/logo.svg'},
]}


def geste(tool, **args):
    return modal_json({'tool': tool, 'args': args, 'reasoning': 'r'})


class IaEnregistrementTests(CasRobot):

    def setUp(self):
        super().setUp()
        robot = creer_robot(self.alice)
        token = self.alice.post(f"/api/robots/{robot['id']}/recording-ticket/").json()['ticket']
        r = moteur().post('/api/internal/verify-ticket/', {'token': token}, format='json')
        self.record_id = r.json()['record_id']
        self.ticket = EngineTicket.objects.get(pk=self.record_id)

    def demander(self, c=None, **corps):
        return (c or moteur()).post(URL, {
            'record_id': self.record_id, 'objective': 'récupère le lien du logo', 'page': PAGE,
            'history': [], **corps}, format='json')

    def test_extraction_payee_par_la_personne_qui_enregistre(self):
        reseau = reseau_ia(self, modal=[geste('extract', index=1, attribute='src', name='Lien du logo (été)')])
        r = self.demander(earlier=[{'text': 'va à l’accueil', 'note': 'fait'}, 'pas un objet'])
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(r.json()['args'], {'index': 1, 'attribute': 'src', 'name': 'lien_du_logo_ete'})
        self.assertEqual(reseau.vers('hub')[0][2]['json']['on_behalf_of'], 'sub-alice')
        envoye = json.dumps(reseau.vers('modal')[0][2]['json'], ensure_ascii=False)
        for attendu in ('src=https://exemple.test/logo.svg', 'nouvel onglet', 'va à l’accueil', 'extract'):
            self.assertIn(attendu, envoye)

    def test_arguments_inconnus_refuses(self):
        for mauvais in (geste('extract', index=1, attribute='onclick', name='x'),
                        geste('extract', index=9, attribute='src', name='x'),
                        geste('scroll', to='ailleurs')):
            reseau_ia(self, modal=[mauvais])
            r = self.demander()
            self.assertEqual((r.status_code, r.json()['code']), (502, 'ai_bad_response'))

    def test_outils_d_enregistrement_absents_d_une_execution(self):
        robot = creer_robot(self.alice)
        run = self.alice.post(f"/api/robots/{robot['id']}/run-ticket/").json()['run_id']
        reseau_ia(self, modal=[geste('extract', index=1, attribute='src', name='x')])
        r = moteur().post(URL, {'run_id': run, 'objective': 'o', 'page': PAGE}, format='json')
        self.assertEqual(r.status_code, 502)

    def test_enregistrement_clos_ou_inconnu_aucun_appel(self):
        self.assertEqual(self.demander(moteur(None)).status_code, 403)
        self.assertEqual(self.demander(self.alice).status_code, 403)
        for ref, code in ((None, 400), ('x', 400), (True, 400), ('²', 400), (999999, 404)):
            self.assertEqual(self.demander(record_id=ref).status_code, code, ref)
        # Ticket jamais ouvert, trop ancien, ou d'une exécution : l'IA ne répond pas.
        for champs in ({'consumed_at': None}, {'consumed_at': timezone.now() - timedelta(hours=3)},
                       {'consumed_at': timezone.now(), 'mode': 'run'}):
            EngineTicket.objects.filter(pk=self.record_id).update(**champs)
            self.assertEqual(self.demander().status_code, 409, champs)
        self.assertEqual(self.reseau.appels, [])

    def test_sans_sub_memorise_ia_pas_prete(self):
        EngineTicket.objects.filter(pk=self.record_id).update(owner_sub='')
        r = self.demander()
        self.assertEqual((r.status_code, r.json()['code']), (409, 'ai_not_ready'))

    def test_ticket_d_execution_sans_record_id(self):
        robot = creer_robot(self.alice)
        token = self.alice.post(f"/api/robots/{robot['id']}/run-ticket/").json()['ticket']
        r = moteur().post('/api/internal/verify-ticket/', {'token': token}, format='json')
        self.assertIsNone(r.json()['record_id'])


class EtapeExtractTests(CasRobot):
    ETAPE = {'action': 'extract', 'selector': 'img', 'attribute': 'src', 'save_as': 'logo', 'context': ['<img>']}

    def test_enregistree_et_rendue(self):
        robot = creer_robot(self.alice, steps=[self.ETAPE])
        self.assertEqual(robot['steps'], [self.ETAPE])
        self.assertEqual(robot['warnings'], [])

    def test_refus(self):
        for defaut in ({'attribute': 'innerHTML'}, {'attribute': 3}, {'save_as': 'mon logo'}, {'save_as': ''}):
            with self.assertRaises(StepError, msg=defaut):
                validate_steps([{**self.ETAPE, **defaut}])
        with self.assertRaises(StepError):
            validate_steps([{'action': 'extract', 'selector': 'img', 'attribute': 'src'}])

    def test_donnee_relisible_par_une_tache_ia(self):
        tache = {'action': 'ai_task', 'objective': 'ouvrir {{logo}}'}
        self.assertEqual(loop_issues([self.ETAPE, tache]), [])
        self.assertEqual(len(loop_issues([tache, self.ETAPE])), 1)
        boucle = [{'action': 'loop_start', 'variable': 'logo', 'values': ['a']}, self.ETAPE, {'action': 'loop_end'}]
        self.assertEqual(len(loop_issues(boucle)), 1)
